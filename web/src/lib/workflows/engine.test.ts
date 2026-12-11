import { describe, expect, it, vi } from 'vitest';
import { WorkflowRunTrigger } from '@prisma/client';

vi.mock('server-only', () => ({}));

const mocks = vi.hoisted(() => ({
  workflowFindFirst: vi.fn(),
  workflowNodeRunUpdateMany: vi.fn(),
  workflowNodeRunUpdate: vi.fn(),
  workflowNodeRunFindUnique: vi.fn(),
  workflowNodeRunGroupBy: vi.fn(),
  workflowRunFindUnique: vi.fn(),
  workflowRunUpdateMany: vi.fn(),
  getExecutor: vi.fn(),
  workflowRunCreate: vi.fn(),
  workflowNodeRunCreateMany: vi.fn(),
  workflowUpdate: vi.fn(),
  workflowNodeRunFindMany: vi.fn(),
  enqueue: vi.fn(),
  audit: vi.fn(),
  jobUpdateMany: vi.fn(),
  workflowNodeRunFindFirst: vi.fn(),
  workflowNodeRunAssetDeleteMany: vi.fn(),
  workflowNodeFindMany: vi.fn(),
  workflowRunFindMany: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    workflow: { findFirst: mocks.workflowFindFirst, update: mocks.workflowUpdate },
    workflowNodeRun: {
      createMany: mocks.workflowNodeRunCreateMany,
      findMany: mocks.workflowNodeRunFindMany,
      updateMany: mocks.workflowNodeRunUpdateMany,
      update: mocks.workflowNodeRunUpdate,
      findUnique: mocks.workflowNodeRunFindUnique,
      findFirst: mocks.workflowNodeRunFindFirst,
      groupBy: mocks.workflowNodeRunGroupBy,
    },
    workflowNodeRunAsset: { deleteMany: mocks.workflowNodeRunAssetDeleteMany },
    workflowRun: {
      create: mocks.workflowRunCreate,
      findMany: mocks.workflowRunFindMany,
      findUnique: mocks.workflowRunFindUnique,
      updateMany: mocks.workflowRunUpdateMany,
    },
    job: { updateMany: mocks.jobUpdateMany },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        workflowRun: {
          create: mocks.workflowRunCreate,
          updateMany: mocks.workflowRunUpdateMany,
        },
        workflowNodeRun: {
          createMany: mocks.workflowNodeRunCreateMany,
          findMany: mocks.workflowNodeRunFindMany,
          updateMany: mocks.workflowNodeRunUpdateMany,
        },
        workflowNodeRunAsset: { deleteMany: mocks.workflowNodeRunAssetDeleteMany },
        workflowNode: { findMany: mocks.workflowNodeFindMany },
        workflow: { update: mocks.workflowUpdate },
        job: { updateMany: mocks.jobUpdateMany },
      }),
    ),
  },
}));
vi.mock('@/lib/queue', () => ({ enqueue: mocks.enqueue }));
vi.mock('@/lib/workflows/executors', () => ({ getExecutor: mocks.getExecutor }));
vi.mock('@/lib/audit', () => ({ audit: mocks.audit }));

import { cancelWorkflowRun, retryWorkflowNode, runWorkflowNode, startWorkflowRun, elapsedMs, stopOverdueRuns, unsweptProgress, withoutStrandedSteps } from '@/lib/workflows/engine';

describe('startWorkflowRun', () => {
  it('blocks runs when a publish step has no channels selected', async () => {
    mocks.workflowFindFirst.mockResolvedValue({
      id: 'workflow-1',
      createdById: 'user-1',
      nodes: [
        {
          id: 'node-1',
          type: 'PUBLISH',
          name: 'Send to channels',
          config: { socialAccountIds: [], caption: '', mode: 'queue', requireApproval: true },
          version: 1,
          positionX: 0,
          positionY: 0,
        },
      ],
      edges: [],
    });

    await expect(
      startWorkflowRun({
        workflowId: 'workflow-1',
        workspaceId: 'workspace-1',
        userId: 'user-1',
      }),
    ).rejects.toThrow(/needs at least one channel selected/);

    expect(mocks.workflowRunCreate).not.toHaveBeenCalled();
  });

  it.each([
    [{ enabled: false, archivedAt: new Date() }, /restore this workflow/i],
    [{ enabled: true, archivedAt: new Date() }, /restore this workflow/i],
  ])('blocks archived workflows whatever their pause state', async (state, message) => {
    vi.clearAllMocks();
    mocks.workflowFindFirst.mockResolvedValue({
      id: 'workflow-1',
      createdById: 'user-1',
      nodes: [{ id: 'node-1' }],
      edges: [],
      ...state,
    });

    await expect(startWorkflowRun({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
      userId: 'user-1',
    })).rejects.toThrow(message);
    expect(mocks.workflowRunCreate).not.toHaveBeenCalled();
  });

  // Pausing exists to stop unattended work. Someone editing a paused duplicate
  // still needs Run now to see what their edits produce.
  it('keeps a paused workflow runnable by hand but not on its schedule', async () => {
    vi.clearAllMocks();
    mocks.workflowFindFirst.mockResolvedValue({
      id: 'workflow-1',
      createdById: 'user-1',
      enabled: false,
      archivedAt: null,
      nodes: [{
        id: 'node-1',
        type: 'IDEA_GENERATOR',
        name: 'Room ideas',
        config: { mode: 'image', theme: 'treehouses', count: 5, styleSuffix: '' },
        version: 1,
        positionX: 0,
        positionY: 0,
      }],
      edges: [],
    });

    await expect(startWorkflowRun({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
      userId: 'user-1',
      trigger: WorkflowRunTrigger.SCHEDULE,
    })).rejects.toThrow(/resume this workflow before it can run on its schedule/i);
    expect(mocks.workflowRunCreate).not.toHaveBeenCalled();

    mocks.workflowRunCreate.mockResolvedValue({ id: 'run-1' });
    mocks.workflowNodeRunFindMany.mockResolvedValue([]);
    await startWorkflowRun({
      workflowId: 'workflow-1',
      workspaceId: 'workspace-1',
      userId: 'user-1',
    });
    expect(mocks.workflowRunCreate).toHaveBeenCalled();
  });
});

describe('runWorkflowNode retry dispatch', () => {
  /**
   * A step that fails retryably reschedules itself from inside the job that is
   * currently failing — so at that moment the original job is still RUNNING and
   * still holds its dedupe key.
   *
   * Keying a dispatch on the node run alone made storeJob dedupe the retry
   * against that in-flight job and return it instead of creating one. The step
   * was left QUEUED with no job behind it and the run hung indefinitely, because
   * the only recovery is a sweeper that runs in the worker.
   */
  it('gives the retry a key that cannot collide with the job it is failing inside', async () => {
    vi.clearAllMocks();

    const snapshot = {
      version: 1,
      nodes: [{ id: 'node-1', type: 'CREATE_DRAFT', name: 'Leave a draft', config: {}, version: 1, positionX: 0, positionY: 0 }],
      edges: [],
    };

    // The claim into RUNNING succeeds.
    mocks.workflowNodeRunUpdateMany.mockResolvedValue({ count: 1 });
    mocks.workflowNodeRunUpdate.mockResolvedValue({});
    mocks.workflowNodeRunFindUnique.mockResolvedValue({
      id: 'noderun-1',
      workspaceId: 'workspace-1',
      runId: 'run-1',
      nodeId: 'node-1',
      nodeType: 'CREATE_DRAFT',
      nodeName: 'Leave a draft',
      config: {},
      status: 'RUNNING',
      // First attempt of three, so this failure reschedules rather than gives up.
      attempt: 1,
      maxAttempts: 3,
      startedAt: new Date(),
      output: null,
      run: {
        id: 'run-1',
        workspaceId: 'workspace-1',
        graph: snapshot,
        triggeredById: 'user-1',
        cancelledAt: null,
        workflow: { name: 'Bedroom picker' },
      },
    });
    mocks.workflowRunFindUnique.mockResolvedValue({ id: 'run-1', graph: snapshot, cancelledAt: null });
    mocks.workflowNodeRunGroupBy.mockResolvedValue([{ status: 'QUEUED', _count: { _all: 1 } }]);

    // A transient failure, exactly like a dev-server chunk load error.
    mocks.getExecutor.mockResolvedValue(async () => {
      throw new Error('Failed to load chunk server/chunks/[root-of-the-server]__51873c56._.js');
    });

    await runWorkflowNode('noderun-1');

    expect(mocks.enqueue).toHaveBeenCalledTimes(1);
    const [type, payload, options] = mocks.enqueue.mock.calls[0];
    expect(type).toBe('run-workflow-node');
    expect(payload).toEqual({ nodeRunId: 'noderun-1' });
    // The key must name this attempt, not just the node run.
    expect(options.dedupeKey).toBe('workflow-node:noderun-1:2');
    expect(options.dedupeKey).not.toBe('workflow-node:noderun-1');
    // And it must be scheduled, not dropped.
    expect(options.runAt).toBeInstanceOf(Date);
  });
});

describe('cancelWorkflowRun', () => {
  it('cancels queued transport jobs by their stored job ids', async () => {
    vi.clearAllMocks();
    mocks.workflowRunUpdateMany.mockResolvedValue({ count: 1 });
    mocks.workflowNodeRunFindMany.mockResolvedValue([
      { id: 'node-run-1', jobId: 'job-1' },
      { id: 'node-run-2', jobId: 'job-2' },
    ]);
    mocks.workflowNodeRunUpdateMany.mockResolvedValue({ count: 2 });
    mocks.jobUpdateMany.mockResolvedValue({ count: 2 });

    await cancelWorkflowRun('run-1', 'workspace-1');

    expect(mocks.jobUpdateMany).toHaveBeenCalledWith({
      where: {
        queue: 'WORKFLOW',
        status: 'QUEUED',
        id: { in: ['job-1', 'job-2'] },
      },
      data: { status: 'CANCELLED', dedupeKey: null, completedAt: expect.any(Date) },
    });
  });
});

describe('retryWorkflowNode', () => {
  /** library -> pick -> combine, all of them finished successfully. */
  const graph = {
    nodes: [
      { id: 'library', type: 'MEDIA_LIBRARY', name: 'Media library', config: {}, version: 1, positionX: 0, positionY: 0 },
      { id: 'pick', type: 'PICK', name: 'Choose pictures', config: {}, version: 1, positionX: 1, positionY: 0 },
      { id: 'combine', type: 'COMBINE_MEDIA', name: 'Combine media', config: {}, version: 1, positionX: 2, positionY: 0 },
    ],
    edges: [
      { sourceNodeId: 'library', sourcePort: 'images', targetNodeId: 'pick', targetPort: 'items' },
      { sourceNodeId: 'pick', sourcePort: 'selection', targetNodeId: 'combine', targetPort: 'media1' },
    ],
  };

  function succeededRun(nodeId: string) {
    vi.clearAllMocks();
    mocks.workflowNodeRunFindFirst.mockResolvedValue({
      id: `${nodeId}-run`,
      runId: 'run-1',
      nodeId,
      workspaceId: 'workspace-1',
      status: 'SUCCEEDED',
      run: { id: 'run-1', workflowId: 'workflow-1', status: 'SUCCEEDED', graph },
    });
    mocks.workflowRunUpdateMany.mockResolvedValue({ count: 1 });
    // The workflow as it stands now — the labelling step has been edited since.
    mocks.workflowNodeFindMany.mockResolvedValue([
      { id: 'library', name: 'Media library', config: {} },
      { id: 'pick', name: 'Choose pictures', config: { mode: 'random', count: 5 } },
      { id: 'combine', name: 'Combine media', config: {} },
    ]);
    // Every step succeeded in the run being played again.
    mocks.workflowNodeRunFindMany.mockResolvedValue(
      graph.nodes.map((node) => ({ nodeId: node.id, id: `${node.id}-run`, workspaceId: 'workspace-1' })),
    );
  }

  /** The dependency counts written for the steps being replayed. */
  const depsWritten = () => Object.fromEntries(
    mocks.workflowNodeRunUpdateMany.mock.calls
      .filter(([args]) => typeof args?.data?.pendingDeps === 'number')
      .map(([args]) => [args.where.nodeId, args.data.pendingDeps]),
  );

  /**
   * The bug this exists for. Playing from a step that had succeeded left its
   * own descendants counting it as a finished dependency — they were queued
   * beside it rather than behind it, read the row it had just cleared, and
   * failed with "that step did not finish".
   */
  it('does not count a step being replayed as a finished dependency', async () => {
    succeededRun('library');

    await retryWorkflowNode('library-run', 'workspace-1');

    expect(depsWritten()).toEqual({ library: 0, pick: 1, combine: 1 });
  });

  it('still starts steps whose upstreams are genuinely done', async () => {
    succeededRun('pick');

    await retryWorkflowNode('pick-run', 'workspace-1');

    // The library above it keeps its output and is not replayed.
    expect(depsWritten()).toEqual({ pick: 0, combine: 1 });
  });

  /**
   * The point of the button. Someone presses it because the settings were
   * wrong; replaying with the ones frozen at run start would produce exactly
   * the same output again.
   */
  it('replays with the settings as they are now, not as they were', async () => {
    succeededRun('pick');

    await retryWorkflowNode('pick-run', 'workspace-1');

    const written = mocks.workflowNodeRunUpdateMany.mock.calls
      .map(([args]) => args)
      .find((args) => args.where.nodeId === 'pick');
    expect(written.data.config).toEqual({ mode: 'random', count: 5 });
  });

  it('leaves a step deleted since with what it ran', async () => {
    succeededRun('pick');
    mocks.workflowNodeFindMany.mockResolvedValue([]);

    await retryWorkflowNode('pick-run', 'workspace-1');

    const written = mocks.workflowNodeRunUpdateMany.mock.calls
      .map(([args]) => args)
      .find((args) => args.where.nodeId === 'pick');
    expect(written.data.config).toBeUndefined();
  });

  /**
   * A step that failed half way keeps what it made, so playing it again
   * finishes the job instead of paying for it twice. Gated on the progress
   * marker: without one, a leftover output is not something the step knows how
   * to continue from.
   */
  it('keeps a failed step\u2019s partial output so it can carry on', async () => {
    succeededRun('pick');
    mocks.workflowNodeRunFindFirst.mockResolvedValue({
      id: 'pick-run',
      runId: 'run-1',
      nodeId: 'pick',
      status: 'FAILED',
      output: { images: ['asset-1', 'asset-2'], _progress: { done: 2, total: 8 } },
      run: { id: 'run-1', workflowId: 'workflow-1', status: 'FAILED', graph },
    });

    await retryWorkflowNode('pick-run', 'workspace-1');

    const written = mocks.workflowNodeRunUpdateMany.mock.calls
      .map(([args]) => args)
      .find((args) => args.where.nodeId === 'pick');
    expect(written.data).not.toHaveProperty('output');
  });

  it('still clears the steps below it', async () => {
    succeededRun('pick');
    mocks.workflowNodeRunFindFirst.mockResolvedValue({
      id: 'pick-run',
      runId: 'run-1',
      nodeId: 'pick',
      status: 'FAILED',
      output: { images: ['asset-1'], _progress: { done: 1, total: 8 } },
      run: { id: 'run-1', workflowId: 'workflow-1', status: 'FAILED', graph },
    });

    await retryWorkflowNode('pick-run', 'workspace-1');

    const downstream = mocks.workflowNodeRunUpdateMany.mock.calls
      .map(([args]) => args)
      .find((args) => args.where.nodeId === 'combine');
    expect(downstream.data.output).toBeDefined();
  });

  it('starts clean when the step succeeded, since that replay is deliberate', async () => {
    succeededRun('pick');
    mocks.workflowNodeRunFindFirst.mockResolvedValue({
      id: 'pick-run',
      runId: 'run-1',
      nodeId: 'pick',
      status: 'SUCCEEDED',
      output: { images: ['asset-1'], _progress: { done: 1, total: 8 } },
      run: { id: 'run-1', workflowId: 'workflow-1', status: 'SUCCEEDED', graph },
    });

    await retryWorkflowNode('pick-run', 'workspace-1');

    const written = mocks.workflowNodeRunUpdateMany.mock.calls
      .map(([args]) => args)
      .find((args) => args.where.nodeId === 'pick');
    expect(written.data.output).toBeDefined();
  });

  it('starts clean when the failed step left no progress marker', async () => {
    succeededRun('pick');
    mocks.workflowNodeRunFindFirst.mockResolvedValue({
      id: 'pick-run',
      runId: 'run-1',
      nodeId: 'pick',
      status: 'FAILED',
      output: { selection: ['asset-1'] },
      run: { id: 'run-1', workflowId: 'workflow-1', status: 'FAILED', graph },
    });

    await retryWorkflowNode('pick-run', 'workspace-1');

    const written = mocks.workflowNodeRunUpdateMany.mock.calls
      .map(([args]) => args)
      .find((args) => args.where.nodeId === 'pick');
    expect(written.data.output).toBeDefined();
  });

  it('refuses while the run is still going', async () => {
    succeededRun('pick');
    mocks.workflowNodeRunFindFirst.mockResolvedValue({
      id: 'pick-run',
      runId: 'run-1',
      nodeId: 'pick',
      status: 'SUCCEEDED',
      run: { id: 'run-1', status: 'RUNNING', graph },
    });

    await expect(retryWorkflowNode('pick-run', 'workspace-1')).rejects.toThrow(/still going/i);
    expect(mocks.workflowRunUpdateMany).not.toHaveBeenCalled();
  });

  it('refuses a step that has not finished', async () => {
    succeededRun('pick');
    mocks.workflowNodeRunFindFirst.mockResolvedValue({
      id: 'pick-run',
      runId: 'run-1',
      nodeId: 'pick',
      status: 'RUNNING',
      run: { id: 'run-1', status: 'SUCCEEDED', graph },
    });

    await expect(retryWorkflowNode('pick-run', 'workspace-1')).rejects.toThrow(/has not finished/i);
  });
});

/**
 * What this rule exists to stop: a run of seven images died at six with
 * nothing wrong with it. Each worker pass ended on its time budget, mid
 * picture, and every one of those endings spent an attempt — so the attempt
 * limit, which is meant to bound *failure*, was being spent on the length of a
 * VM's life. The step was working the whole time and could never have won.
 *
 * Progress therefore buys another pass for free, and the watermark is what
 * keeps that from being unlimited: a step that is truly wedged advances
 * nothing, so it exhausts its attempts exactly as before.
 */
describe('unsweptProgress', () => {
  it('grants a pass to a step that made its first pictures', () => {
    expect(unsweptProgress({ images: ['a', 'b'], _progress: { done: 2, total: 7 } })).toBe(2);
  });

  it('grants another once it has got further still', () => {
    expect(unsweptProgress({ _progress: { done: 5, total: 7 }, _swept: { done: 2 } })).toBe(5);
  });

  it('refuses one to a step that has not moved since the last sweep', () => {
    expect(unsweptProgress({ _progress: { done: 2, total: 7 }, _swept: { done: 2 } })).toBeNull();
  });

  /** Going backwards is not progress, whatever wrote it. */
  it('refuses one when the count has gone down', () => {
    expect(unsweptProgress({ _progress: { done: 1, total: 7 }, _swept: { done: 4 } })).toBeNull();
  });

  it('refuses one to a step that reports no progress at all', () => {
    expect(unsweptProgress({ images: ['a'] })).toBeNull();
    expect(unsweptProgress({ _progress: { total: 7 } })).toBeNull();
    expect(unsweptProgress(null)).toBeNull();
    expect(unsweptProgress('done')).toBeNull();
  });

  /** A step stuck on its very first picture must still die on schedule. */
  it('refuses one to a step that has never produced anything', () => {
    expect(unsweptProgress({ _progress: { done: 0, total: 7 } })).toBe(0);
    expect(unsweptProgress({ _progress: { done: 0, total: 7 }, _swept: { done: 0 } })).toBeNull();
  });
});

/**
 * Unplugging a step but leaving it on the canvas is how a workflow gets tried
 * without it. That refused the whole run, and the reason was hidden behind a
 * generic production error, so all anyone saw was a crash.
 */
describe('withoutStrandedSteps', () => {
  const node = (id: string, type: string) => ({ id, type, name: id, config: {}, version: 1, positionX: 0, positionY: 0 });
  const edge = (source: string, sourcePort: string, target: string, targetPort: string) => ({
    id: `${source}-${target}-${targetPort}`, sourceNodeId: source, sourcePort, targetNodeId: target, targetPort,
  });
  const snapshot = (nodes: ReturnType<typeof node>[], edges: ReturnType<typeof edge>[]) =>
    ({ version: 1 as const, nodes, edges }) as unknown as Parameters<typeof withoutStrandedSteps>[0];

  it('leaves out an overlay that was unplugged and parked', () => {
    const graph = snapshot(
      [node('combine', 'COMBINE_MEDIA'), node('overlay', 'TEXT_OVERLAY'), node('publish', 'PUBLISH')],
      [edge('combine', 'media', 'publish', 'video')],
    );

    const result = withoutStrandedSteps(graph);

    expect(result.nodes.map((n) => n.id)).toEqual(['combine', 'publish']);
    expect(result.edges).toHaveLength(1);
  });

  /** Its output still feeds something, so the run cannot work without it. */
  it('keeps a step missing its input when something downstream needs it', () => {
    const graph = snapshot(
      [node('overlay', 'TEXT_OVERLAY'), node('publish', 'PUBLISH')],
      [edge('overlay', 'video', 'publish', 'video')],
    );

    expect(withoutStrandedSteps(graph).nodes.map((n) => n.id)).toEqual(['overlay', 'publish']);
  });

  /** Being last in the chain is normal; only a step that cannot run is left out. */
  it('keeps a complete step that nothing comes after', () => {
    const graph = snapshot(
      [node('combine', 'COMBINE_MEDIA'), node('publish', 'PUBLISH')],
      [edge('combine', 'media', 'publish', 'video')],
    );

    expect(withoutStrandedSteps(graph)).toBe(graph);
  });

  it('drops the parked step\'s remaining wires along with it', () => {
    const graph = snapshot(
      [node('ideas', 'IDEA_GENERATOR'), node('overlay', 'TEXT_OVERLAY')],
      [edge('ideas', 'titles', 'overlay', 'titles')],
    );

    const result = withoutStrandedSteps(graph);

    expect(result.nodes.map((n) => n.id)).toEqual(['ideas']);
    expect(result.edges).toHaveLength(0);
  });

  /** A Publish that silently vanished would let a run succeed having posted nothing. */
  it('never leaves out a step that publishes, even unplugged', () => {
    const graph = snapshot(
      [node('combine', 'COMBINE_MEDIA'), node('publish', 'PUBLISH'), node('draft', 'CREATE_DRAFT')],
      [],
    );

    const kept = withoutStrandedSteps(graph).nodes.map((n) => n.id);
    expect(kept).toContain('publish');
    expect(kept).toContain('draft');
  });
});

describe('elapsedMs', () => {
  it('caps a month-long run to what the duration column holds', () => {
    const started = new Date('2026-11-14T06:40:29Z');
    expect(elapsedMs(started, new Date('2026-12-11T21:29:28Z'))).toBe(2_147_483_647);
  });

  it('measures an ordinary run exactly', () => {
    expect(elapsedMs(new Date(0), new Date(90_000))).toBe(90_000);
    expect(elapsedMs(null, new Date())).toBeNull();
  });
});

describe('stopOverdueRuns', () => {
  it('stops a run past the time limit, with the reason on the run and its steps', async () => {
    const now = new Date('2026-12-11T22:00:00Z');
    mocks.workflowRunFindMany.mockResolvedValueOnce([{ id: 'run-1', createdAt: new Date('2026-11-14T06:40:29Z') }]);
    mocks.workflowNodeRunFindMany.mockResolvedValueOnce([{ id: 'step-1', jobId: 'job-1' }]);
    mocks.workflowRunUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.workflowNodeRunUpdateMany.mockResolvedValueOnce({ count: 1 });
    mocks.jobUpdateMany.mockResolvedValueOnce({ count: 1 });

    expect(await stopOverdueRuns(now)).toBe(1);

    const runUpdate = mocks.workflowRunUpdateMany.mock.calls.at(-1)![0];
    expect(runUpdate.data.status).toBe('CANCELLED');
    expect(runUpdate.data.error).toMatch(/still going after 12 hours/);
    expect(runUpdate.data.durationMs).toBe(2_147_483_647);
    expect(mocks.jobUpdateMany.mock.calls.at(-1)![0].where.id).toEqual({ in: ['job-1'] });
  });

  it('only looks at runs older than the limit', async () => {
    const now = new Date('2026-12-11T22:00:00Z');
    mocks.workflowRunFindMany.mockResolvedValueOnce([]);

    expect(await stopOverdueRuns(now)).toBe(0);
    expect(mocks.workflowRunFindMany.mock.calls.at(-1)![0].where.createdAt).toEqual({ lt: new Date('2026-12-11T10:00:00Z') });
  });
});
