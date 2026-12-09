import { NextResponse } from 'next/server';
import { env } from '@/lib/env';
import { db } from '@/lib/db';
import { runJob } from '@/lib/queue/runner';
import { scanDueWorkflows } from '@/lib/workflows/schedule';
import { scanDuePosts } from '@/lib/publishing/engine';
import { isWakeConfigured, wakeWorkerIfIdle } from '@/lib/queue/wake-remote-worker';
import { reclaimStaleJobs, SHARED_QUEUES } from '@/lib/queue/store';
import { sweepWorkflowRuns } from '@/lib/workflows/engine';
import { computeNextDue, needsScan, readNextDue, writeNextDue } from '@/lib/scheduling/next-due';

/**
 * Vercel Cron entry point for workflows. Long-running deployments use the
 * worker instead, which polls on a much shorter interval.
 *
 * Note the limit this implies: on a cron-only deployment a step can only run for
 * as long as the serverless function is allowed to. Video rendering needs the
 * worker (`npm run worker:prod`).
 */
export async function GET(request: Request) {
  if (!env.CRON_SECRET) {
    return NextResponse.json({ error: 'Cron is not configured.' }, { status: 503 });
  }
  if (request.headers.get('authorization') !== `Bearer ${env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
  }

  // Most pings end here, without opening the database: nothing is due yet and
  // no schedule changed. Querying on every ping kept Neon awake around the
  // clock and spent its free month. See lib/scheduling/next-due.ts.
  const cached = await readNextDue();
  if (!needsScan(Date.now(), cached)) {
    return NextResponse.json({ skipped: true, nextDueAt: cached?.at ? new Date(cached.at).toISOString() : null });
  }

  // The clock, and only the clock.
  //
  // Both are queries: they read what is due, start it, and return. Starting a
  // run enqueues its first step, and enqueueing wakes the remote worker, so
  // the work begins on a machine built for it within seconds of this call.
  const started = await scanDueWorkflows();
  // Posts scheduled for a time, as opposed to ones a workflow publishes on the
  // spot. These were only ever picked up when a worker pass happened to start,
  // or by a separate endpoint nothing was calling — so a post booked for 3pm
  // went out whenever some unrelated workflow next woke a worker.
  const posts = await scanDuePosts();
  const swept = await sweepWorkflowRuns();
  // A worker that died mid-job leaves its rows RUNNING with nobody behind
  // them. The worker reclaims these at the start of a pass — which is no help
  // at all when the reason nothing is happening is that no pass is starting.
  const reclaimed = await reclaimStaleJobs();

  // The one check nothing else makes: work is waiting and no worker is up.
  //
  // Enqueueing wakes a worker, but that is a single fire-and-forget call. Lose
  // it — a cancelled pass, a deploy mid-flight, a rejected token — and the job
  // waits for GitHub's five-minute schedule, which has in practice gone over an
  // hour between ticks. Asking here turns a permanent stall into a one-minute
  // delay, because recovery no longer depends on any single call succeeding.
  // Queued work, plus slots about to fire.
  //
  // A worker takes about a minute to come up, so starting one at the moment a
  // scheduled slot arrives means the run spends its first minute watching a VM
  // install things. Started a couple of minutes early it is already polling
  // when the slot fires. This costs nothing extra: it is the same worker, begun
  // sooner, for work that is certainly coming.
  const woke = await wakeWorkerIfIdle(await queuedJobCount() + await dueSoonCount());

  // Draining the queue here is a last resort, not the normal path.
  //
  // A step renders video or waits minutes on an image. This is a serverless
  // request measured in seconds, and whatever it starts is killed part-way —
  // leaving jobs RUNNING with nobody behind them, which is the exact state the
  // worker's reclaim exists to repair. It also held the request long past any
  // caller's patience: a one-minute cron ticking against it timed out on every
  // call, so a dashboard full of failures hid the real ones.
  //
  // So it runs only where nothing else will: a deployment with no remote
  // worker configured has no other way to make progress, and a slow request is
  // better than none. Where the worker is configured, it has already been
  // woken above and this would only take work away from it.
  const drained = env.QUEUE_DRIVER === 'in-process' && !isWakeConfigured()
    ? await drainAFew()
    : 0;

  // Recorded last, after this pass has moved every slot it started.
  const nextDueAt = await computeNextDue();
  await writeNextDue(nextDueAt).catch((error: unknown) => console.error('[cron] could not record the next due time', error));

  return NextResponse.json({ ...started, postsQueued: posts.queued, ...swept, reclaimed, woke, drained, nextDueAt: nextDueAt ? new Date(nextDueAt).toISOString() : null });
}

/**
 * How early to start a worker for a slot that has not arrived yet. Slightly
 * longer than a cold start, measured at about seventy seconds.
 */
const PREWARM_MS = 2 * 60 * 1000;

/** Scheduled runs and scheduled posts whose time is about to arrive. */
async function dueSoonCount(): Promise<number> {
  const soon = new Date(Date.now() + PREWARM_MS);
  const [workflows, posts] = await Promise.all([
    db.workflow.count({
      where: { enabled: true, archivedAt: null, scheduleEnabled: true, nextRunAt: { lte: soon } },
    }),
    db.post.count({
      where: { status: 'SCHEDULED', scheduledAt: { lte: soon }, workspace: { queuePaused: false } },
    }),
  ]);
  return workflows + posts;
}

/**
 * Work that is due and has nobody doing it, on every queue. This counted only
 * workflow jobs, so a publish job whose wake-up was lost was never recovered.
 */
async function queuedJobCount(): Promise<number> {
  return db.job.count({
    where: { ...SHARED_QUEUES, status: 'QUEUED', runAt: { lte: new Date() } },
  });
}

/**
 * A few jobs, for a deployment that has no worker of its own.
 *
 * Deliberately small. Nothing here can finish a video render inside a
 * serverless request, and the aim is only that such a deployment creeps
 * forward on each tick rather than standing still.
 */
async function drainAFew(): Promise<number> {
  const jobs = await db.job.findMany({
    where: { queue: 'WORKFLOW', status: 'QUEUED', runAt: { lte: new Date() } },
    orderBy: { runAt: 'asc' },
    take: 3,
    select: { id: true },
  });
  await Promise.all(jobs.map((job) => runJob(job.id)));
  return jobs.length;
}
