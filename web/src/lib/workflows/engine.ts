import 'server-only';
import {
  Prisma,
  WorkflowNodeRunStatus,
  WorkflowRunStatus,
  WorkflowRunTrigger,
  type QueueName,
  type WorkflowNodeRun,
} from '@prisma/client';
import { db } from '@/lib/db';
import { enqueue } from '@/lib/queue';
import { applyRideAlongs } from '@/lib/workflows/ride-alongs';
import { PermanentJobError } from '@/lib/queue/runner';
import { backoffMs, LOCAL_QUEUE } from '@/lib/queue/types';
import { stepRunsLocally } from '@/lib/workflows/local-steps';
import { conflict, invalid, notFound } from '@/lib/errors';
import { audit } from '@/lib/audit';
import { notify } from '@/lib/notifications/service';
import { assertAcyclic, descendantsOf, incomingEdges, indegrees } from '@/lib/workflows/graph';
import { buildSnapshot, readSnapshot, toGraph, type WorkflowSnapshot } from '@/lib/workflows/snapshot';
import { getDefinition, nodeRunConfigIssue, parseConfig } from '@/lib/workflows/definitions';
import { checkGraphTypes } from '@/lib/workflows/port-resolution';
import { getExecutor } from '@/lib/workflows/executors';
import { CancelledError, type NodeRunContext } from '@/lib/workflows/node-context';

/**
 * The workflow executor.
 *
 * Exactly-once execution rests on four independent layers, in the same spirit as
 * the publishing engine:
 *
 *  1. A `pendingDeps` counter decremented with UPDATE … RETURNING. Postgres takes
 *     a row lock, so when two upstream nodes finish at the same instant exactly
 *     one transaction observes the counter reach zero.
 *  2. A conditional claim moving PENDING → QUEUED; `count === 0` means we lost.
 *  3. `Job.dedupeKey`, unique per queue, collapses a duplicate enqueue.
 *  4. The handler re-claims QUEUED → RUNNING, so a redelivered job body is a
 *     no-op rather than a second execution.
 *
 * Scheduling always reads the run's frozen snapshot, never the live canvas.
 */

const STALE_NODE_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------- starting

export async function startWorkflowRun(input: {
  workflowId: string;
  workspaceId: string;
  userId?: string | null;
  trigger?: WorkflowRunTrigger;
  runInput?: Record<string, unknown>;
}): Promise<string> {
  const workflow = await db.workflow.findFirst({
    where: { id: input.workflowId, workspaceId: input.workspaceId },
    include: { nodes: true, edges: true },
  });
  if (!workflow) throw notFound('That workflow no longer exists.');
  if (workflow.archivedAt) throw invalid('Restore this workflow before running it.');
  // Pausing stops unattended work, not deliberate work. Someone editing a
  // paused copy still needs to run it to see what their edits produce.
  if (workflow.enabled === false && input.trigger === WorkflowRunTrigger.SCHEDULE) {
    throw invalid('Resume this workflow before it can run on its schedule.');
  }
  if (workflow.nodes.length === 0) {
    throw invalid('This workflow has no steps yet. Add at least one before running it.');
  }

  const snapshot = withoutStrandedSteps(buildSnapshot(workflow.nodes, workflow.edges));
  if (snapshot.nodes.length === 0) {
    throw invalid('Every step in this workflow is disconnected, so there is nothing to run.');
  }
  const graph = toGraph(snapshot);
  assertAcyclic(graph);
  assertRunnable(snapshot);

  const degrees = indegrees(graph);

  const run = await db.$transaction(async (tx) => {
    const created = await tx.workflowRun.create({
      data: {
        workspaceId: input.workspaceId,
        workflowId: workflow.id,
        // A scheduled run has nobody signed in, so it is attributed to whoever
        // set the workflow up. That keeps AI usage billed to a real person and
        // gives the completion notification somewhere to go.
        triggeredById: input.userId ?? workflow.createdById,
        trigger: input.trigger ?? WorkflowRunTrigger.MANUAL,
        status: WorkflowRunStatus.RUNNING,
        graph: snapshot as unknown as Prisma.InputJsonValue,
        input: (input.runInput ?? {}) as Prisma.InputJsonValue,
        startedAt: new Date(),
      },
    });

    await tx.workflowNodeRun.createMany({
      data: snapshot.nodes.map((node) => ({
        workspaceId: input.workspaceId,
        runId: created.id,
        nodeId: node.id,
        nodeType: node.type,
        nodeName: node.name,
        config: (node.config ?? {}) as Prisma.InputJsonValue,
        pendingDeps: degrees.get(node.id) ?? 0,
        maxAttempts: getDefinition(node.type)?.maxAttempts
          ?? (getDefinition(node.type)?.longRunning ? 2 : 3),
      })),
    });

    await tx.workflow.update({ where: { id: workflow.id }, data: { lastRunAt: new Date() } });
    return created;
  });

  await audit({
    workspaceId: input.workspaceId,
    userId: input.userId ?? null,
    action: 'workflow.run_started',
    entityType: 'workflow_run',
    entityId: run.id,
    metadata: { workflowId: workflow.id, nodes: snapshot.nodes.length },
  });

  // Roots have no dependencies, so they start immediately.
  const roots = await db.workflowNodeRun.findMany({
    where: { runId: run.id, pendingDeps: 0, status: WorkflowNodeRunStatus.PENDING },
    select: { id: true, workspaceId: true },
  });
  for (const root of roots) await claimAndEnqueue(root);

  return run.id;
}

/**
 * The workflow minus steps that cannot run and that nothing needs.
 *
 * Unplugging a step but leaving it on the canvas is how people try a workflow
 * without it — run a video once without its text overlay, keep the overlay to
 * plug back in later. That used to refuse the whole run, because the parked
 * step was missing its input. A step missing a required input with nothing
 * downstream of it cannot affect anything the run produces, so it is simply
 * not part of the run.
 *
 * Deliberately narrow. A step whose output still feeds something is left in,
 * and the check below refuses the run with its reason, because then the run
 * genuinely cannot work without it. A complete step with nothing downstream —
 * a Publish at the end of a chain — is left in too: being last is normal. And
 * a publish or draft step is never left out, however it is wired.
 */
export function withoutStrandedSteps(snapshot: WorkflowSnapshot): WorkflowSnapshot {
  const connected = new Set(snapshot.edges.map((e) => `${e.targetNodeId}:${e.targetPort}`));
  const feedsSomething = new Set(snapshot.edges.map((e) => e.sourceNodeId));

  const stranded = new Set(snapshot.nodes
    .filter((node) => {
      if (feedsSomething.has(node.id)) return false;
      const definition = getDefinition(node.type);
      if (!definition) return false;
      // Never a step that posts or saves. Its whole effect is outside the
      // graph, so leaving it out would let a run "succeed" having published
      // nothing — an accidentally unplugged Publish has to stop the run, with
      // its reason, not quietly vanish from it.
      if (definition.category === 'publish') return false;
      return definition.inputs.some((port) => port.required && !connected.has(`${node.id}:${port.id}`));
    })
    .map((node) => node.id));
  if (stranded.size === 0) return snapshot;

  return {
    ...snapshot,
    nodes: snapshot.nodes.filter((node) => !stranded.has(node.id)),
    edges: snapshot.edges.filter((e) => !stranded.has(e.sourceNodeId) && !stranded.has(e.targetNodeId)),
  };
}

/** Every required input port must be connected before a run is worth starting. */
function assertRunnable(snapshot: WorkflowSnapshot): void {
  const connected = new Set(snapshot.edges.map((e) => `${e.targetNodeId}:${e.targetPort}`));
  const problems: string[] = [];

  for (const node of snapshot.nodes) {
    const definition = getDefinition(node.type);
    if (!definition) {
      problems.push(`"${node.name}" is a step type this version no longer knows about.`);
      continue;
    }
    for (const port of definition.inputs) {
      if (port.required && !connected.has(`${node.id}:${port.id}`)) {
        problems.push(`"${node.name}" needs something connected to its ${port.label} input.`);
      }
    }
    const configIssue = nodeRunConfigIssue(node.type, node.name, node.config);
    if (configIssue) problems.push(configIssue);
  }

  // Catches a graph whose generic steps no longer resolve — e.g. a Pick one
  // that fed a publish step until its image list was rewired to a video list.
  const mistyped = checkGraphTypes(snapshot);
  if (mistyped) problems.push(mistyped.reason);

  if (problems.length) throw invalid(problems.join(' '));
}

// ---------------------------------------------------------------- claiming

async function claimAndEnqueue(nodeRun: { id: string; workspaceId: string }): Promise<void> {
  const claimed = await db.workflowNodeRun.updateMany({
    where: {
      id: nodeRun.id,
      status: WorkflowNodeRunStatus.PENDING,
      pendingDeps: { lte: 0 },
      // jobId must be null. This is the structural guarantee that one node run
      // is dispatched once: every path that legitimately re-runs a step clears
      // jobId first, so anything else — a double fan-out, a sweeper racing a
      // completion — finds a job already recorded and does nothing. The
      // dedupeKey below is a second line of defence, not the only one, because
      // runJob nulls it on every terminal transition.
      jobId: null,
      run: { status: { in: [WorkflowRunStatus.QUEUED, WorkflowRunStatus.RUNNING] }, cancelledAt: null },
    },
    data: { status: WorkflowNodeRunStatus.QUEUED, queuedAt: new Date(), error: null },
  });
  // Lost the race, already dispatched, or the run was cancelled.
  if (claimed.count === 0) return;

  const jobId = await enqueue(
    'run-workflow-node',
    { nodeRunId: nodeRun.id },
    {
      workspaceId: nodeRun.workspaceId,
      queue: await dispatchQueue(nodeRun.id),
      // Retries belong to this engine, not the queue: a node stuck RUNNING
      // across five invisible attempts is unreadable on the canvas, and the
      // queue's generic budget is wrong for a step that costs money per call.
      maxAttempts: 1,
      // Scoped to the attempt, not just the node run: a retry is enqueued from
      // inside the job that is failing, so a key naming only the node run would
      // dedupe the retry against that still-RUNNING job and drop it, leaving the
      // step QUEUED with nothing behind it.
      dedupeKey: dispatchKey(nodeRun.id, 0),
    },
  );
  await db.workflowNodeRun.updateMany({ where: { id: nodeRun.id }, data: { jobId } });
}

/**
 * The local queue for a step that renders with ComfyUI, otherwise the step's
 * usual one. Read from the node run rather than passed in, so the first
 * dispatch and every retry and sweep decide it the same way.
 */
async function dispatchQueue(nodeRunId: string): Promise<QueueName | undefined> {
  const row = await db.workflowNodeRun.findUnique({
    where: { id: nodeRunId },
    select: { nodeType: true, config: true },
  });
  return row && stepRunsLocally(row.nodeType, row.config) ? LOCAL_QUEUE : undefined;
}

/** One key per dispatch, so consecutive attempts never collapse into one. */
const dispatchKey = (nodeRunId: string, attempt: number) => `workflow-node:${nodeRunId}:${attempt}`;

/**
 * Re-dispatches a step that is allowed to run again. Clearing jobId is what
 * re-opens the claim above, so every retry path goes through here rather than
 * enqueueing directly.
 */
async function redispatch(
  nodeRun: { id: string; workspaceId: string; attempt?: number },
  runAt?: Date,
): Promise<void> {
  await db.workflowNodeRun.update({ where: { id: nodeRun.id }, data: { jobId: null } });
  const jobId = await enqueue(
    'run-workflow-node',
    { nodeRunId: nodeRun.id },
    {
      workspaceId: nodeRun.workspaceId,
      queue: await dispatchQueue(nodeRun.id),
      maxAttempts: 1,
      runAt,
      dedupeKey: dispatchKey(nodeRun.id, (nodeRun.attempt ?? 0) + 1),
    },
  );
  await db.workflowNodeRun.updateMany({ where: { id: nodeRun.id }, data: { jobId } });
}

// ---------------------------------------------------------------- running

export async function runWorkflowNode(nodeRunId: string): Promise<void> {
  const started = await db.workflowNodeRun.updateMany({
    where: { id: nodeRunId, status: WorkflowNodeRunStatus.QUEUED },
    data: {
      status: WorkflowNodeRunStatus.RUNNING,
      startedAt: new Date(),
      heartbeatAt: new Date(),
      attempt: { increment: 1 },
    },
  });
  // Already running, cancelled, or skipped by a failed ancestor.
  if (started.count === 0) return;

  const nodeRun = await db.workflowNodeRun.findUnique({
    where: { id: nodeRunId },
    include: { run: { include: { workflow: { select: { name: true } } } } },
  });
  if (!nodeRun) throw new PermanentJobError(`Workflow step ${nodeRunId} no longer exists`);

  const snapshot = readSnapshot(nodeRun.run.graph);
  const graph = toGraph(snapshot);

  try {
    const executor = await getExecutor(nodeRun.nodeType);
    if (!executor) {
      throw new PermanentJobError(`"${nodeRun.nodeName}" is a step type this version cannot run.`);
    }

    const inputs = await resolveInputs(nodeRun, graph);
    await db.workflowNodeRun.update({
      where: { id: nodeRunId },
      data: { input: inputs as Prisma.InputJsonValue },
    });

    const context = await buildContext(nodeRun, inputs);
    const output = await executor(context);

    await completeNode(nodeRun, output);
  } catch (error) {
    if (error instanceof CancelledError) {
      await db.workflowNodeRun.updateMany({
        where: { id: nodeRunId, status: WorkflowNodeRunStatus.RUNNING },
        data: { status: WorkflowNodeRunStatus.CANCELLED, finishedAt: new Date() },
      });
      await settleRun(nodeRun.runId);
      return;
    }
    await handleNodeFailure(nodeRun, snapshot, error);
    return;
  }

  await settleRun(nodeRun.runId);
}

/**
 * A node reads its inputs straight off its upstream node runs' `output`. With
 * one writer per input port, an edge's value *is* that output — a separate
 * edge-value table would be a copy that can only drift, and keeping the values
 * on the upstream rows is exactly what lets a single node be retried later
 * without re-running everything above it.
 */
async function resolveInputs(
  nodeRun: WorkflowNodeRun,
  graph: ReturnType<typeof toGraph>,
): Promise<Record<string, unknown>> {
  const edges = incomingEdges(graph, nodeRun.nodeId);
  if (edges.length === 0) return {};

  const upstream = await db.workflowNodeRun.findMany({
    where: { runId: nodeRun.runId, nodeId: { in: edges.map((e) => e.sourceNodeId) } },
    select: { nodeId: true, nodeName: true, output: true, status: true },
  });
  const byNode = new Map(upstream.map((u) => [u.nodeId, u]));

  const inputs: Record<string, unknown> = {};
  for (const edge of edges) {
    const source = byNode.get(edge.sourceNodeId);
    if (!source || source.status !== WorkflowNodeRunStatus.SUCCEEDED) {
      throw new PermanentJobError(
        `"${source?.nodeName ?? 'An earlier step'}" did not finish, so this step has nothing to work from.`,
      );
    }
    const output = (source.output ?? {}) as Record<string, unknown>;
    inputs[edge.targetPort] = output[edge.sourcePort];
  }

  applyRideAlongs(edges, byNode, inputs);
  return inputs;
}



async function buildContext(
  nodeRun: WorkflowNodeRun & {
    run: { workspaceId: string; triggeredById: string | null; workflow: { name: string } };
  },
  inputs: Record<string, unknown>,
): Promise<NodeRunContext> {
  return {
    workspaceId: nodeRun.workspaceId,
    runId: nodeRun.runId,
    nodeRunId: nodeRun.id,
    nodeId: nodeRun.nodeId,
    nodeName: nodeRun.nodeName,
    workflowName: nodeRun.run.workflow.name,
    userId: nodeRun.run.triggeredById,
    attempt: nodeRun.attempt,
    config: parseConfig(nodeRun.nodeType, nodeRun.config),
    inputs,
    // Partial output from an earlier attempt, so a batch node can skip the
    // items it already paid for instead of regenerating them.
    previousOutput: (nodeRun.output ?? null) as Record<string, unknown> | null,

    async assertNotCancelled() {
      const run = await db.workflowRun.findUnique({
        where: { id: nodeRun.runId },
        select: { cancelledAt: true },
      });
      if (run?.cancelledAt) throw new CancelledError();
    },

    async heartbeat() {
      await reclaimIfRequeued(nodeRun.id).catch(() => {});
      await db.workflowNodeRun
        .update({ where: { id: nodeRun.id }, data: { heartbeatAt: new Date() } })
        .catch(() => {});
    },

    async saveProgress(partial) {
      await db.workflowNodeRun.update({
        where: { id: nodeRun.id },
        data: { output: partial as Prisma.InputJsonValue, heartbeatAt: new Date() },
      });
    },

    async emitAssets(port, assetIds) {
      if (assetIds.length === 0) return;
      await db.workflowNodeRunAsset.createMany({
        data: assetIds.map((mediaAssetId, position) => ({
          nodeRunId: nodeRun.id,
          mediaAssetId,
          port,
          position,
        })),
        skipDuplicates: true,
      });
    },
  };
}

// ---------------------------------------------------------------- completion

async function completeNode(nodeRun: WorkflowNodeRun, output: Record<string, unknown>): Promise<void> {
  const finishedAt = new Date();
  const durationMs = elapsedMs(nodeRun.startedAt, finishedAt);

  const settled = await db.workflowNodeRun.updateMany({
    where: { id: nodeRun.id, status: WorkflowNodeRunStatus.RUNNING },
    data: {
      status: WorkflowNodeRunStatus.SUCCEEDED,
      output: output as Prisma.InputJsonValue,
      error: null,
      finishedAt,
      durationMs,
    },
  });
  if (settled.count === 0) return;

  await fanOut(nodeRun.runId, nodeRun.nodeId);
}

/**
 * Decrement each successor's dependency counter and read the result back in the
 * same statement. The row lock serialises concurrent decrements, so precisely
 * one caller sees a counter hit zero — which is the right to enqueue that node.
 *
 * `updateMany` cannot do this: it returns a count, not the rows, and re-reading
 * afterwards would reintroduce the race this closes.
 */
async function fanOut(runId: string, completedNodeId: string): Promise<void> {
  const run = await db.workflowRun.findUnique({ where: { id: runId }, select: { graph: true } });
  if (!run) return;

  const graph = toGraph(readSnapshot(run.graph));
  const successors = graph.edges
    .filter((e) => e.sourceNodeId === completedNodeId)
    .map((e) => e.targetNodeId);
  if (successors.length === 0) return;

  const ready = await db.$queryRaw<{ id: string; workspace_id: string; pending_deps: number }[]>`
    UPDATE workflow_node_runs
       SET pending_deps = pending_deps - 1,
           updated_at   = now()
     WHERE run_id  = ${runId}::uuid
       AND node_id = ANY(${[...new Set(successors)]}::uuid[])
       AND status  = 'PENDING'
    RETURNING id, workspace_id, pending_deps
  `;

  for (const row of ready) {
    if (row.pending_deps > 0) continue;
    await claimAndEnqueue({ id: row.id, workspaceId: row.workspace_id });
  }
}

async function handleNodeFailure(
  nodeRun: WorkflowNodeRun,
  snapshot: WorkflowSnapshot,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  const permanent =
    error instanceof PermanentJobError ||
    (typeof error === 'object' && error !== null && 'retryable' in error && error.retryable === false);

  // Log the technical detail server-side; the row keeps the readable sentence.
  console.error('[workflow] step failed', {
    nodeRunId: nodeRun.id,
    type: nodeRun.nodeType,
    attempt: nodeRun.attempt,
    error,
  });

  if (!permanent && nodeRun.attempt < nodeRun.maxAttempts) {
    await db.workflowNodeRun.updateMany({
      where: { id: nodeRun.id, status: WorkflowNodeRunStatus.RUNNING },
      data: { status: WorkflowNodeRunStatus.QUEUED, error: message },
    });
    await redispatch(nodeRun, new Date(Date.now() + backoffMs(nodeRun.attempt)));
    return;
  }

  const finishedAt = new Date();
  const doomed = descendantsOf(toGraph(snapshot), nodeRun.nodeId);

  await db.$transaction(async (tx) => {
    const failed = await tx.workflowNodeRun.updateMany({
      where: { id: nodeRun.id, status: WorkflowNodeRunStatus.RUNNING },
      data: {
        status: WorkflowNodeRunStatus.FAILED,
        error: message,
        finishedAt,
        durationMs: elapsedMs(nodeRun.startedAt, finishedAt),
      },
    });
    if (failed.count === 0) return;

    // Everything downstream can never run now. Marking it SKIPPED is what stops
    // the run hanging forever waiting on work that will never be queued.
    if (doomed.length) {
      await tx.workflowNodeRun.updateMany({
        where: {
          runId: nodeRun.runId,
          nodeId: { in: doomed },
          status: { in: [WorkflowNodeRunStatus.PENDING, WorkflowNodeRunStatus.QUEUED] },
        },
        data: { status: WorkflowNodeRunStatus.SKIPPED, finishedAt },
      });
    }
  });

  await settleRun(nodeRun.runId);
}

/**
 * Ends a step that cannot be tried again, the same way a failed one ends.
 *
 * The sweeper's job is to put work back when a worker dies holding it, and on
 * its own that is a loop with no floor: a step too slow to finish inside one
 * pass is abandoned, put back, started from the beginning, and abandoned
 * again, for ever. Nothing noticed, because being abandoned is not failing —
 * it never reaches handleNodeFailure, so the attempt budget that bounds every
 * other kind of retry was never consulted.
 *
 * So the budget is consulted here too. A step that has used its attempts stops
 * being resurrected and is failed with a sentence saying why, which also
 * releases the run: everything downstream is skipped and the run settles,
 * rather than sitting in RUNNING for ever waiting on a step nobody will finish.
 */
async function giveUpOnNodeRun(
  nodeRun: {
    id: string;
    runId: string;
    nodeId: string;
    nodeName: string;
    startedAt: Date | null;
  },
  message: string,
): Promise<void> {
  const run = await db.workflowRun.findUnique({
    where: { id: nodeRun.runId },
    select: { graph: true },
  });
  const doomed = run ? descendantsOf(toGraph(readSnapshot(run.graph)), nodeRun.nodeId) : [];
  const finishedAt = new Date();

  await db.$transaction(async (tx) => {
    const failed = await tx.workflowNodeRun.updateMany({
      where: {
        id: nodeRun.id,
        status: { in: [WorkflowNodeRunStatus.RUNNING, WorkflowNodeRunStatus.QUEUED] },
      },
      data: {
        status: WorkflowNodeRunStatus.FAILED,
        error: message,
        finishedAt,
        durationMs: elapsedMs(nodeRun.startedAt, finishedAt),
      },
    });
    if (failed.count === 0) return;
    if (doomed.length) {
      await tx.workflowNodeRun.updateMany({
        where: {
          runId: nodeRun.runId,
          nodeId: { in: doomed },
          status: { in: [WorkflowNodeRunStatus.PENDING, WorkflowNodeRunStatus.QUEUED] },
        },
        data: { status: WorkflowNodeRunStatus.SKIPPED, finishedAt },
      });
    }
  });

  await settleRun(nodeRun.runId);
}

// ---------------------------------------------------------------- settling

/**
 * A run's status is derived from its steps, never accumulated. Called after
 * every terminal transition and from the sweeper, so a crash between "last step
 * finished" and "run marked finished" is self-healing.
 */
export async function settleRun(runId: string): Promise<void> {
  const counts = await db.workflowNodeRun.groupBy({
    by: ['status'],
    where: { runId },
    _count: { _all: true },
  });
  const by = Object.fromEntries(counts.map((c) => [c.status, c._count._all])) as Record<string, number>;

  const outstanding =
    (by.PENDING ?? 0) + (by.QUEUED ?? 0) + (by.RUNNING ?? 0);
  if (outstanding > 0) return;

  const status = by.CANCELLED
    ? WorkflowRunStatus.CANCELLED
    : by.FAILED
      ? WorkflowRunStatus.FAILED
      : WorkflowRunStatus.SUCCEEDED;

  const run = await db.workflowRun.findUnique({ where: { id: runId } });
  if (!run) return;

  const finishedAt = new Date();
  const settled = await db.workflowRun.updateMany({
    // Two final steps finishing together both land here; one wins.
    where: { id: runId, status: { in: [WorkflowRunStatus.QUEUED, WorkflowRunStatus.RUNNING] } },
    data: {
      status,
      finishedAt,
      durationMs: elapsedMs(run.startedAt, finishedAt),
    },
  });
  if (settled.count === 0) return;

  const workflow = await db.workflow.findUnique({
    where: { id: run.workflowId },
    select: {
      name: true, workspace: { select: { slug: true } },
      retryFailedRuns: true, retryLimit: true, enabled: true, archivedAt: true,
    },
  });

  // A failed run starts over from its first step when the workflow says to,
  // counting its restarts so it stops at the limit. A cancelled run is
  // somebody's decision and is never restarted.
  const retrying = shouldRetryRun(status, workflow, run);
  if (retrying) {
    await restartRunFromScratch(run.id)
      .catch((error) => console.error(`[workflow] could not restart run ${run.id}`, error));
  }

  if (run.triggeredById) {
    await notify({
      workspaceId: run.workspaceId,
      userIds: [run.triggeredById],
      type: status === WorkflowRunStatus.SUCCEEDED ? 'MEDIA_PROCESSING_COMPLETE' : 'POST_FAILED',
      title:
        status === WorkflowRunStatus.SUCCEEDED
          ? `"${workflow?.name ?? 'Workflow'}" finished`
          : `"${workflow?.name ?? 'Workflow'}" did not finish`,
      body:
        status === WorkflowRunStatus.SUCCEEDED
          ? undefined
          : retrying
            ? `Starting it over from the beginning (restart ${run.retryNumber + 1} of ${workflow?.retryLimit}). Open the run to see which step stopped and why.`
            : 'Open the run to see which step stopped and why.',
      href: `/w/${workflow?.workspace.slug ?? run.workspaceId}/workflows/${run.workflowId}/runs/${run.id}`,
    });
  }

  await audit({
    workspaceId: run.workspaceId,
    action: `workflow.run_${status.toLowerCase()}`,
    entityType: 'workflow_run',
    entityId: run.id,
    metadata: { workflowId: run.workflowId },
  });
}

/**
 * Whether a run that just ended starts a new one: only a failure, only when
 * the workflow asks for it, and only while the chain is under its limit.
 */
export function shouldRetryRun(
  status: WorkflowRunStatus,
  workflow: { retryFailedRuns: boolean; retryLimit: number; archivedAt: Date | null } | null,
  run: { retryNumber: number },
): boolean {
  return status === WorkflowRunStatus.FAILED
    && Boolean(workflow?.retryFailedRuns)
    && !workflow?.archivedAt
    && run.retryNumber < (workflow?.retryLimit ?? 0);
}

// ---------------------------------------------------------------- control

export async function cancelWorkflowRun(runId: string, workspaceId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const cancelled = await tx.workflowRun.updateMany({
      where: {
        id: runId,
        workspaceId,
        status: { in: [WorkflowRunStatus.QUEUED, WorkflowRunStatus.RUNNING] },
      },
      data: { status: WorkflowRunStatus.CANCELLED, cancelledAt: new Date(), finishedAt: new Date() },
    });
    if (cancelled.count === 0) {
      throw conflict('That run has already finished. Refresh to see how it went.');
    }

    const stopped = await tx.workflowNodeRun.findMany({
      where: {
        runId,
        status: { in: [WorkflowNodeRunStatus.PENDING, WorkflowNodeRunStatus.QUEUED] },
      },
      select: { id: true, jobId: true },
    });
    await tx.workflowNodeRun.updateMany({
      where: {
        runId,
        status: { in: [WorkflowNodeRunStatus.PENDING, WorkflowNodeRunStatus.QUEUED] },
      },
      data: { status: WorkflowNodeRunStatus.CANCELLED, finishedAt: new Date() },
    });

    // Defuse the transport rows too. runJob only claims QUEUED jobs, so a row
    // moved to CANCELLED is never executed even if BullMQ still delivers it.
    if (stopped.length) {
      await tx.job.updateMany({
        where: {
          queue: 'WORKFLOW',
          status: 'QUEUED',
          id: { in: stopped.flatMap((node) => node.jobId ? [node.jobId] : []) },
        },
        data: { status: 'CANCELLED', dedupeKey: null, completedAt: new Date() },
      });
    }
  });

  // Steps already RUNNING stop cooperatively at their next assertNotCancelled.
}

const TERMINAL_NODE_STATUSES: WorkflowNodeRunStatus[] = [
  WorkflowNodeRunStatus.SUCCEEDED,
  WorkflowNodeRunStatus.FAILED,
  WorkflowNodeRunStatus.SKIPPED,
  WorkflowNodeRunStatus.CANCELLED,
];

const TERMINAL_RUN_STATUSES: WorkflowRunStatus[] = [
  WorkflowRunStatus.SUCCEEDED,
  WorkflowRunStatus.FAILED,
  WorkflowRunStatus.CANCELLED,
];

/**
 * Play a finished run again from one step, without re-running the steps above.
 * Their outputs are still on their SUCCEEDED rows, which is the whole reason
 * inputs are resolved from upstream rows rather than copied onto edges.
 *
 * Any finished step, not only a failed one. Repairing a broken run was the
 * first need, but the same machinery answers the more common one: the images
 * are right and the labels are wrong, so change that step's settings and play
 * from there rather than paying to generate eight pictures again.
 */
export async function retryWorkflowNode(nodeRunId: string, workspaceId: string): Promise<void> {
  const nodeRun = await db.workflowNodeRun.findFirst({
    where: { id: nodeRunId, workspaceId },
    include: { run: true },
  });
  if (!nodeRun) throw notFound('That step is no longer part of a run.');
  if (!TERMINAL_NODE_STATUSES.includes(nodeRun.status)) {
    throw invalid('This step has not finished yet, so there is nothing to play again.');
  }
  // The run itself has to be over. Mid-run the claim below would refuse anyway,
  // and "that run is already going again" is a poor account of the reason.
  if (!TERMINAL_RUN_STATUSES.includes(nodeRun.run.status)) {
    throw invalid('This run is still going. Wait for it to finish, or cancel it first.');
  }

  const snapshot = readSnapshot(nodeRun.run.graph);
  const graph = toGraph(snapshot);
  const affected = [nodeRun.nodeId, ...descendantsOf(graph, nodeRun.nodeId)];

  await db.$transaction(async (tx) => {
    const claimed = await tx.workflowRun.updateMany({
      where: {
        id: nodeRun.runId,
        status: { in: [WorkflowRunStatus.FAILED, WorkflowRunStatus.CANCELLED, WorkflowRunStatus.SUCCEEDED] },
      },
      data: {
        status: WorkflowRunStatus.RUNNING,
        finishedAt: null,
        durationMs: null,
        error: null,
        cancelledAt: null,
      },
    });
    // A double click finds the run already RUNNING and does nothing.
    if (claimed.count === 0) throw conflict('That run is already going again.');

    const succeeded = await tx.workflowNodeRun.findMany({
      where: { runId: nodeRun.runId, status: WorkflowNodeRunStatus.SUCCEEDED },
      select: { nodeId: true },
    });
    const done = new Set(succeeded.map((s) => s.nodeId));

    // The settings as they are now, not as they were when the run started.
    //
    // A node run freezes its config so a mid-run edit cannot change what a run
    // is doing underneath itself. Playing from a step is the other case: the
    // reason to press it is usually that the settings were wrong, and applying
    // the old ones again would just produce the same output. Only the steps
    // being replayed are refreshed; the rows above keep what they ran with.
    //
    // Wiring is deliberately not re-read. The run's graph is the shape it
    // started with, and re-deriving it here would let a rewired workflow
    // disagree with the node rows this run actually has.
    const live = await tx.workflowNode.findMany({
      where: { workflowId: nodeRun.run.workflowId, id: { in: affected } },
      select: { id: true, name: true, config: true },
    });
    const current = new Map(live.map((node) => [node.id, node]));
    // A step being replayed is not a finished dependency, whatever its row says
    // a moment before this resets it. Playing from a step that had succeeded
    // otherwise left its own descendants counting it as done: they were queued
    // beside it instead of behind it, read a row that had just been cleared,
    // and failed with "that step did not finish".
    for (const nodeId of affected) done.delete(nodeId);

    // What a failed step already produced, kept so playing it again finishes
    // the job rather than starting it over.
    //
    // Only the step being replayed, only when it failed, and only when it left
    // a progress marker — the flag a step sets to say its output is a partial
    // result it knows how to continue from. A step that succeeded is being
    // replayed on purpose, usually because its settings changed, and that has
    // to start clean; a partial output from a step with no notion of resuming
    // would just be read as a finished one.
    const resuming = nodeRun.status === WorkflowNodeRunStatus.FAILED
      && hasProgressMarker(nodeRun.output);

    for (const nodeId of affected) {
      // Dependencies still outstanding are upstreams that have not succeeded —
      // which for a resumed branch is usually none, so it starts immediately.
      // Distinct upstream nodes, matching how indegrees() seeds the counter —
      // a pair joined by two edges is still one dependency.
      const pending = new Set(
        graph.edges
          .filter((e) => e.targetNodeId === nodeId && !done.has(e.sourceNodeId))
          .map((e) => e.sourceNodeId),
      ).size;
      // A step deleted from the workflow since keeps what it ran with: there
      // are no current settings to take, and the run's own graph still has it.
      const latest = current.get(nodeId);
      await tx.workflowNodeRun.updateMany({
        where: { runId: nodeRun.runId, nodeId },
        data: {
          ...(latest
            ? { config: (latest.config ?? {}) as Prisma.InputJsonValue, nodeName: latest.name }
            : {}),
          status: WorkflowNodeRunStatus.PENDING,
          pendingDeps: pending,
          ...(resuming && nodeId === nodeRun.nodeId ? {} : { output: Prisma.DbNull }),
          error: null,
          attempt: 0,
          startedAt: null,
          finishedAt: null,
          heartbeatAt: null,
          durationMs: null,
          jobId: null,
        },
      });
    }

    // Provenance for the discarded attempt goes; the MediaAssets themselves stay
    // in the library, since they may already be attached to a post. A step
    // being resumed keeps its links, because it keeps the work they point at
    // and will only emit what it makes from here.
    await tx.workflowNodeRunAsset.deleteMany({
      where: {
        nodeRun: {
          runId: nodeRun.runId,
          nodeId: { in: resuming ? affected.filter((id) => id !== nodeRun.nodeId) : affected },
        },
      },
    });
  });

  const ready = await db.workflowNodeRun.findMany({
    where: {
      runId: nodeRun.runId,
      nodeId: { in: affected },
      status: WorkflowNodeRunStatus.PENDING,
      pendingDeps: { lte: 0 },
    },
    select: { id: true, workspaceId: true },
  });
  for (const row of ready) await claimAndEnqueue(row);
}

/**
 * Starts a failed run over from its first step, as the same run.
 *
 * Every step is reset and the run counts one more restart, which is what
 * stops a run that always fails from restarting forever. Each step takes the
 * workflow's current settings, as playing from a step does, so a fix made
 * after the failure is picked up. Nothing produced by the failed attempt is
 * reused: it is a run from scratch.
 */
export async function restartRunFromScratch(runId: string): Promise<void> {
  const run = await db.workflowRun.findUnique({ where: { id: runId } });
  if (!run) return;
  const snapshot = readSnapshot(run.graph);
  const graph = toGraph(snapshot);

  await db.$transaction(async (tx) => {
    const claimed = await tx.workflowRun.updateMany({
      where: { id: runId, status: WorkflowRunStatus.FAILED },
      data: {
        status: WorkflowRunStatus.RUNNING,
        retryNumber: { increment: 1 },
        startedAt: new Date(),
        finishedAt: null,
        durationMs: null,
        error: null,
        cancelledAt: null,
      },
    });
    if (claimed.count === 0) return;

    const rows = await tx.workflowNodeRun.findMany({ where: { runId }, select: { nodeId: true } });
    const live = await tx.workflowNode.findMany({
      where: { workflowId: run.workflowId, id: { in: rows.map((row) => row.nodeId) } },
      select: { id: true, name: true, config: true },
    });
    const current = new Map(live.map((node) => [node.id, node]));
    for (const { nodeId } of rows) {
      // Distinct upstream steps, as indegrees() counts them.
      const pending = new Set(graph.edges.filter((e) => e.targetNodeId === nodeId).map((e) => e.sourceNodeId)).size;
      const latest = current.get(nodeId);
      await tx.workflowNodeRun.updateMany({
        where: { runId, nodeId },
        data: {
          ...(latest ? { config: (latest.config ?? {}) as Prisma.InputJsonValue, nodeName: latest.name } : {}),
          status: WorkflowNodeRunStatus.PENDING,
          pendingDeps: pending,
          output: Prisma.DbNull,
          error: null,
          attempt: 0,
          startedAt: null,
          finishedAt: null,
          heartbeatAt: null,
          durationMs: null,
          jobId: null,
        },
      });
    }
    // The failed attempt's provenance goes; its media stays in the library.
    await tx.workflowNodeRunAsset.deleteMany({ where: { nodeRun: { runId } } });
  });

  const ready = await db.workflowNodeRun.findMany({
    where: { runId, status: WorkflowNodeRunStatus.PENDING, pendingDeps: { lte: 0 } },
    select: { id: true, workspaceId: true },
  });
  for (const row of ready) await claimAndEnqueue(row);
}

/**
 * Takes a step back when it was queued again while this worker was still on it.
 *
 * A laptop that sleeps mid-render stops sending heartbeats, so the sweeper
 * reads the step as dead and queues it again; on waking, the render is still
 * going. Without this, the render finished into a step no longer marked as
 * running and its work was thrown away, and the queued copy then started the
 * whole step from scratch. The copy is retired only while it has not started.
 */
async function reclaimIfRequeued(nodeRunId: string): Promise<void> {
  const row = await db.workflowNodeRun.findUnique({ where: { id: nodeRunId }, select: { status: true, jobId: true } });
  if (row?.status !== WorkflowNodeRunStatus.QUEUED) return;
  if (row.jobId) {
    const retired = await db.job.updateMany({
      where: { id: row.jobId, status: 'QUEUED' },
      data: { status: 'CANCELLED', error: 'Queued while the step was still running on a worker that had paused; that worker carried on.' },
    });
    // The copy already started elsewhere: leave the step to it.
    if (retired.count === 0) return;
  }
  await db.workflowNodeRun.updateMany({
    where: { id: nodeRunId, status: WorkflowNodeRunStatus.QUEUED },
    data: { status: WorkflowNodeRunStatus.RUNNING, attempt: { increment: 1 }, jobId: null },
  });
  console.log(`[workflow] step ${nodeRunId} was queued again while still running here; took it back`);
}

// ---------------------------------------------------------------- sweeping

/**
 * Repairs runs a dying worker left behind: steps claimed but never enqueued,
 * steps running with a stale heartbeat, and runs whose last step finished
 * between the status write and the settle.
 */
/**
 * How long a run may go on before it is stopped.
 *
 * The longest real run — several long clips rendered on the Mac — takes a
 * few hours. A run past this is waiting on something that is not coming: a
 * DreamScapes run sat "running" for a month on a step nothing would ever
 * pick up, and settling it at last crashed the worker.
 */
export const RUN_TIME_LIMIT_MS = 12 * 60 * 60 * 1000;

/**
 * Stops runs that have gone past the time limit.
 *
 * Stopped as cancelled rather than failed, so a workflow set to restart failed
 * runs does not start the same stuck run over again. The reason is written on
 * the run and on every step it stopped.
 */
export async function stopOverdueRuns(now = new Date()): Promise<number> {
  const overdue = await db.workflowRun.findMany({
    where: {
      status: { in: [WorkflowRunStatus.QUEUED, WorkflowRunStatus.RUNNING] },
      createdAt: { lt: new Date(now.getTime() - RUN_TIME_LIMIT_MS) },
    },
    select: { id: true, createdAt: true },
    take: 50,
  });
  const reason = `Stopped automatically: this run was still going after ${RUN_TIME_LIMIT_MS / 3_600_000} hours, so something it was waiting on was never going to finish.`;
  let stopped = 0;
  for (const run of overdue) {
    const steps = await db.workflowNodeRun.findMany({
      where: {
        runId: run.id,
        status: { in: [WorkflowNodeRunStatus.PENDING, WorkflowNodeRunStatus.QUEUED, WorkflowNodeRunStatus.RUNNING] },
      },
      select: { id: true, jobId: true },
    });
    const ended = await db.$transaction(async (tx) => {
      const settled = await tx.workflowRun.updateMany({
        where: { id: run.id, status: { in: [WorkflowRunStatus.QUEUED, WorkflowRunStatus.RUNNING] } },
        data: {
          status: WorkflowRunStatus.CANCELLED,
          cancelledAt: now,
          finishedAt: now,
          durationMs: elapsedMs(run.createdAt, now),
          error: reason,
        },
      });
      if (settled.count === 0) return false;
      await tx.workflowNodeRun.updateMany({
        where: { id: { in: steps.map((step) => step.id) } },
        data: { status: WorkflowNodeRunStatus.CANCELLED, finishedAt: now, error: reason },
      });
      await tx.job.updateMany({
        where: {
          status: { in: ['QUEUED', 'RUNNING'] },
          id: { in: steps.flatMap((step) => (step.jobId ? [step.jobId] : [])) },
        },
        data: { status: 'CANCELLED', dedupeKey: null, completedAt: now },
      });
      return true;
    });
    if (!ended) continue;
    console.log(`[workflow] stopped run ${run.id}: past the ${RUN_TIME_LIMIT_MS / 3_600_000} hour limit`);
    stopped += 1;
  }
  return stopped;
}

export async function sweepWorkflowRuns(): Promise<{ requeued: number; settled: number }> {
  let requeued = 0;
  // First, so nothing below spends effort requeueing a run that is over.
  await stopOverdueRuns().catch((error: unknown) => console.error('[workflow] could not stop overdue runs', error));

  const stale = await db.workflowNodeRun.findMany({
    where: {
      status: WorkflowNodeRunStatus.RUNNING,
      OR: [
        { heartbeatAt: { lt: new Date(Date.now() - STALE_NODE_MS) } },
        { heartbeatAt: null, startedAt: { lt: new Date(Date.now() - STALE_NODE_MS) } },
      ],
    },
    select: {
      id: true, workspaceId: true, attempt: true, maxAttempts: true,
      runId: true, nodeId: true, nodeName: true, startedAt: true, output: true,
    },
    take: 50,
  });
  for (const row of stale) {
    // A step that produced something before the worker died is working, not
    // failing, and must not be charged for the worker's lifespan.
    //
    // `attempt` is the budget for things going wrong. A pass ends when its
    // time is up, mid-picture, through no fault of the step — and that used to
    // spend an attempt exactly like a crash. Seven images at three minutes
    // each against an eight-minute pass therefore could not finish at any
    // attempt limit: the budget ran out before the work did, every time, and
    // the run died at six of seven with nothing actually wrong.
    //
    // So progress buys another pass for free. A step that is genuinely wedged
    // produces nothing, advances no watermark, and still exhausts its attempts
    // on schedule — this widens the door for work that is moving, not for work
    // that is stuck.
    const advanced = await grantFreePass(row);
    if (!advanced && row.attempt >= row.maxAttempts) {
      await giveUpOnNodeRun(row, exhaustedMessage(row.nodeName, row.attempt));
      continue;
    }
    const reclaimed = await db.workflowNodeRun.updateMany({
      where: { id: row.id, status: WorkflowNodeRunStatus.RUNNING },
      // Decremented so the increment in runWorkflowNode lands back on the
      // number it started at. Cheaper than threading "do not count this one"
      // through the dispatch and the claim.
      data: advanced
        ? { status: WorkflowNodeRunStatus.QUEUED, attempt: { decrement: 1 } }
        : { status: WorkflowNodeRunStatus.QUEUED },
    });
    if (reclaimed.count === 0) continue;
    await redispatch(advanced ? { ...row, attempt: row.attempt - 1 } : row);
    requeued += 1;
  }

  // Claimed but never delivered: QUEUED for a while with no live job row.
  const orphaned = await db.workflowNodeRun.findMany({
    where: {
      status: WorkflowNodeRunStatus.QUEUED,
      queuedAt: { lt: new Date(Date.now() - 60_000) },
    },
    select: {
      id: true, workspaceId: true, jobId: true, attempt: true, maxAttempts: true,
      runId: true, nodeId: true, nodeName: true, startedAt: true,
    },
    take: 50,
  });
  for (const row of orphaned) {
    // Look the job up by the id recorded on the node run, not by dedupeKey:
    // runJob nulls dedupeKey on every terminal transition, so a dedupeKey
    // lookup finds nothing for a job that ran seconds ago and the sweeper would
    // dispatch the step a second time.
    const live = row.jobId
      ? await db.job.findFirst({
          where: { id: row.jobId, status: { in: ['QUEUED', 'RUNNING'] } },
          select: { id: true },
        })
      : null;
    if (live) continue;
    if (row.attempt >= row.maxAttempts) {
      await giveUpOnNodeRun(row, exhaustedMessage(row.nodeName, row.attempt));
      continue;
    }
    // No live job behind a QUEUED step: the dispatch was lost. This is the path
    // that recovers a retry dropped by any future dedupe mistake, so it must
    // stay reachable — it only runs where the sweeper runs.
    // A job that exists but has finished, while the node run is still QUEUED,
    // means the dispatch was lost. Anything else is left alone.
    await redispatch(row);
    requeued += 1;
  }

  const unsettled = await db.workflowRun.findMany({
    where: {
      status: { in: [WorkflowRunStatus.QUEUED, WorkflowRunStatus.RUNNING] },
      nodeRuns: {
        none: {
          status: {
            in: [
              WorkflowNodeRunStatus.PENDING,
              WorkflowNodeRunStatus.QUEUED,
              WorkflowNodeRunStatus.RUNNING,
            ],
          },
        },
      },
    },
    select: { id: true },
    take: 50,
  });
  // One run that cannot be settled must not stop the sweep, or the worker
  // pass that called it, and with it every other run.
  for (const run of unsettled) {
    await settleRun(run.id).catch((error: unknown) => console.error('[workflow] could not settle run', run.id, error));
  }

  return { requeued, settled: unsettled.length };
}

/**
 * Milliseconds between two times, capped to fit the 32-bit duration columns.
 *
 * A run left stuck for a month came to 2.6 billion milliseconds, past what
 * the column holds, and the failed write crashed every worker pass that tried
 * to settle it. Anything that long is "about 24 days" for every purpose.
 */
const MAX_DURATION_MS = 2_147_483_647;
export function elapsedMs(startedAt: Date | null, finishedAt: Date): number | null {
  if (!startedAt) return null;
  return Math.min(MAX_DURATION_MS, Math.max(0, finishedAt.getTime() - startedAt.getTime()));
}

/**
 * Whether a step's output says it is a partial result it knows how to continue.
 *
 * Set by steps that save as they go — the image step writes one after every
 * picture. Its absence is what keeps this from guessing that any leftover
 * output is safely resumable.
 */
function hasProgressMarker(output: unknown): boolean {
  return typeof output === 'object'
    && output !== null
    && '_progress' in (output as Record<string, unknown>);
}

/**
 * Whether this step has produced anything since the sweeper last looked, and
 * the recording of that fact so the next sweep can tell.
 *
 * The watermark lives in the step's own output beside the progress marker,
 * which costs no column and travels with the thing it describes. Writing the
 * whole output back is safe here precisely because this row is stale: the
 * handler that owned it is gone, which is why the sweeper has it at all.
 *
 * `false` whenever the question cannot be answered — a step with no progress
 * marker, a marker with no count — so a step that cannot report progress is
 * treated exactly as it was before.
 */
async function grantFreePass(row: { id: string; output: unknown }): Promise<boolean> {
  const done = unsweptProgress(row.output);
  if (done === null) return false;

  await db.workflowNodeRun.update({
    where: { id: row.id },
    data: {
      output: { ...(row.output as Record<string, unknown>), _swept: { done } } as Prisma.InputJsonValue,
    },
  });
  return true;
}

/**
 * How far a step had got, if that is further than the last sweep recorded.
 *
 * `null` means "do not grant a free pass": no progress marker, no count in it,
 * or a count that has not moved since last time. Separated from the write so
 * the rule itself can be read and tested without a database — it is the whole
 * of the decision, and the write is bookkeeping.
 */
export function unsweptProgress(output: unknown): number | null {
  if (typeof output !== 'object' || output === null) return null;

  const record = output as Record<string, unknown>;
  const progress = record._progress as { done?: unknown } | undefined;
  const done = typeof progress?.done === 'number' ? progress.done : null;
  if (done === null) return null;

  const seen = (record._swept as { done?: unknown } | undefined)?.done;
  if (typeof seen === 'number' && done <= seen) return null;
  return done;
}

/** Said plainly, because this one is almost always "the step is too slow". */
const exhaustedMessage = (nodeName: string, attempts: number) =>
  `"${nodeName}" was started ${attempts} times and never finished — each attempt was cut short before it completed. `
  + 'A step that cannot finish inside one worker pass has to be made smaller or given a longer budget.';
