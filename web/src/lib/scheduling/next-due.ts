import 'server-only';
import { JobStatus, PostStatus, WorkflowRunStatus } from '@prisma/client';
import { db } from '@/lib/db';
import { SHARED_QUEUES } from '@/lib/queue/store';
import { storage } from '@/lib/storage';

/**
 * When anything next needs the clock, kept in storage so the cron endpoint
 * can answer "nothing yet" without opening the database.
 *
 * The endpoint is pinged every minute. Each ping used to query Neon, and Neon
 * only sleeps after five quiet minutes, so the database stayed awake around
 * the clock and used up its free 100 hours a month. Now a ping reads one small
 * file and the database is only opened when something is due, when a schedule
 * changed, or once an hour as a safety net.
 */
const KEY = 'system/scheduler/next-due.json';
/** A worker takes about a minute to start; see the endpoint's prewarm. */
const PREWARM_MS = 2 * 60 * 1000;
const SAFETY_MS = 60 * 60 * 1000;

export interface NextDue {
  /** Epoch ms of the next scheduled run or post, or null for none. */
  at: number | null;
  checkedAt: number;
}

/** Whether this ping has to look in the database. */
export function needsScan(now: number, record: NextDue | null): boolean {
  if (!record) return true;
  if (now - record.checkedAt >= SAFETY_MS) return true;
  return record.at !== null && now >= record.at - PREWARM_MS;
}

export async function readNextDue(): Promise<NextDue | null> {
  try {
    const value = JSON.parse((await storage().get(KEY)).toString('utf8')) as Partial<NextDue>;
    return typeof value.checkedAt === 'number' ? { at: typeof value.at === 'number' ? value.at : null, checkedAt: value.checkedAt } : null;
  } catch {
    return null;
  }
}

/**
 * The earliest moment anything is due. Work already queued or running counts
 * as due now, so pings keep checking while it moves.
 */
export async function computeNextDue(now = new Date()): Promise<number | null> {
  const [queued, running, workflow, post] = await Promise.all([
    db.job.count({ where: { ...SHARED_QUEUES, status: { in: [JobStatus.QUEUED, JobStatus.RUNNING] } } }),
    db.workflowRun.count({ where: { status: { in: [WorkflowRunStatus.QUEUED, WorkflowRunStatus.RUNNING] } } }),
    db.workflow.findFirst({
      where: { enabled: true, archivedAt: null, scheduleEnabled: true, nextRunAt: { not: null } },
      orderBy: { nextRunAt: 'asc' },
      select: { nextRunAt: true },
    }),
    db.post.findFirst({
      where: { status: PostStatus.SCHEDULED, scheduledAt: { not: null }, workspace: { queuePaused: false } },
      orderBy: { scheduledAt: 'asc' },
      select: { scheduledAt: true },
    }),
  ]);
  if (queued || running) return now.getTime();
  const times = [workflow?.nextRunAt, post?.scheduledAt].filter((at): at is Date => at instanceof Date).map((at) => at.getTime());
  return times.length ? Math.min(...times) : null;
}

export async function writeNextDue(at: number | null, now = Date.now()): Promise<void> {
  const record: NextDue = { at, checkedAt: now };
  await storage().put(KEY, Buffer.from(JSON.stringify(record)), 'application/json');
}

/** Forgets the cached time, so the next ping looks again. Never fails the caller. */
export async function scheduleChanged(): Promise<void> {
  await storage().delete(KEY).catch(() => undefined);
}
