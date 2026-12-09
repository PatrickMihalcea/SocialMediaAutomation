import { PrismaClient } from '@prisma/client';

/**
 * One PrismaClient per process. Next's dev server re-evaluates modules on every
 * change, so the instance is parked on globalThis to avoid exhausting the
 * connection pool.
 */
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

/** Fields whose change can move when something next has to run or post. */
const SCHEDULE_FIELDS = ['scheduledAt', 'status', 'nextRunAt', 'enabled', 'scheduleEnabled', 'archivedAt'];

function changesSchedule(operation: string, args: unknown): boolean {
  if (/^(create|upsert|delete)/.test(operation)) return true;
  if (!/^update/.test(operation)) return false;
  const data = (args as { data?: Record<string, unknown> } | undefined)?.data ?? {};
  return SCHEDULE_FIELDS.some((field) => field in data);
}

/**
 * Clears the cron endpoint's cached "next due" time whenever a post or
 * workflow schedule changes, wherever in the app that happens — there are a
 * dozen places that schedule a post. See lib/scheduling/next-due.ts.
 */
function withScheduleWatch(client: PrismaClient): PrismaClient {
  const watch = async ({ operation, args, query }: { operation: string; args: unknown; query: (args: unknown) => Promise<unknown> }) => {
    const result = await query(args);
    if (changesSchedule(operation, args)) {
      void import('@/lib/scheduling/next-due').then((module) => module.scheduleChanged()).catch(() => undefined);
    }
    return result;
  };
  // Cast back: the extension adds no API, and the extended type would ripple
  // through every Prisma.TransactionClient in the app for nothing.
  return client.$extends({ query: { post: { $allOperations: watch }, workflow: { $allOperations: watch } } }) as unknown as PrismaClient;
}

export const db =
  globalForPrisma.prisma ??
  withScheduleWatch(new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
  }));

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = db;
