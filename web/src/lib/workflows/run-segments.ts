/**
 * How long a run actually spent working, as one segment per pass.
 *
 * A run's own duration is first start to last finish. Play a step again a
 * month later and that becomes a month, and one bar dwarfs every other run
 * on the chart. Measured from the steps instead, the original pass and each
 * later rerun are separate, and the weeks between them count for nothing.
 *
 * Steps whose times sit within `gapMs` of each other belong to the same pass,
 * which keeps a step that waited an hour for the Mac inside its own run.
 *
 * Client-safe: plain dates and numbers.
 */
export const RERUN_GAP_MS = 2 * 60 * 60 * 1000;

export function runSegments(
  steps: Array<{ startedAt: Date | null; finishedAt: Date | null }>,
  now = Date.now(),
  gapMs = RERUN_GAP_MS,
): number[] {
  const spans = steps
    .filter((step): step is { startedAt: Date; finishedAt: Date | null } => step.startedAt !== null)
    .map((step) => ({ start: step.startedAt.getTime(), end: Math.max(step.startedAt.getTime(), step.finishedAt?.getTime() ?? now) }))
    .sort((a, b) => a.start - b.start);

  const passes: Array<{ start: number; end: number }> = [];
  for (const span of spans) {
    const last = passes[passes.length - 1];
    if (last && span.start <= last.end + gapMs) last.end = Math.max(last.end, span.end);
    else passes.push({ ...span });
  }
  return passes.map((pass) => pass.end - pass.start);
}
