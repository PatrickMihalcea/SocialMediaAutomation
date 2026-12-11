/**
 * What is worth showing a person out of a step's recorded output.
 *
 * Node outputs are wiring: they carry the ids the next step consumes. A Save
 * draft step records `{ post: { id, status } }`, and an image step records the
 * ids of the pictures it made — both already on the run row as a link to the
 * post and as the pictures themselves. Offering to "see the output" and then
 * printing a uuid is worse than offering nothing, because it costs a click to
 * find that out.
 *
 * So references are dropped and everything else is kept: the titles an image
 * step wrote, the tempo a music step detected, the reason a slideshow came out
 * short. That rule is about the shape of a value, not a list of node types, so
 * a node added later is handled without touching this.
 *
 * Client-safe: the run view uses it to render, the run's own loader uses it to
 * decide whether the control is worth showing at all.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isReference(value: unknown): boolean {
  if (typeof value === 'string') return UUID.test(value);
  if (Array.isArray(value)) return value.length > 0 && value.every((item) => isReference(item));
  // An object carrying an id is a pointer to a row shown elsewhere on the page.
  if (typeof value === 'object' && value !== null) return 'id' in value;
  return false;
}

/** The output with its references removed, or null when nothing else remains. */
export function reviewableOutput(output: unknown): Record<string, unknown> | null {
  if (typeof output !== 'object' || output === null || Array.isArray(output)) return null;

  const kept = Object.entries(output as Record<string, unknown>).filter(
    ([, value]) =>
      !isReference(value)
      && value !== null
      && value !== undefined
      && value !== ''
      && !(Array.isArray(value) && value.length === 0),
  );
  return kept.length ? Object.fromEntries(kept) : null;
}

/** Whether a step recorded anything a person would want to read. */
export function hasReviewableOutput(output: unknown): boolean {
  return reviewableOutput(output) !== null;
}

/** How far through a step that counts its own work is. */
export interface NodeProgress {
  done: number;
  total: number;
  /** What the step is doing right now, where it can say. */
  stage?: string;
  /** When the item in hand was started, so the wait can be shown. */
  since?: number;
  /**
   * How long one item is expected to take. With since, it lets the page show
   * a percentage that moves every second instead of jumping per item.
   */
  expectedMs?: number;
}

/**
 * The progress marker a step writes as it goes, if it writes one.
 *
 * Steps that produce a set one item at a time record this after each — it is
 * the same marker that makes them resumable. Reading it back is what turns a
 * step that has sat on RUNNING for four minutes from "something may be wrong"
 * into "four of seven done", which is the difference between waiting and
 * wondering.
 *
 * Client-safe, like the rest of this module.
 */
export function nodeProgress(output: unknown): NodeProgress | null {
  if (typeof output !== 'object' || output === null) return null;
  const raw = (output as { _progress?: unknown })._progress;
  if (typeof raw !== 'object' || raw === null) return null;
  const { done, total, stage, since, expectedMs } = raw as Record<string, unknown>;
  if (typeof done !== 'number' || typeof total !== 'number') return null;
  if (total <= 0) return null;
  return {
    done,
    total,
    ...(typeof stage === 'string' && stage ? { stage } : {}),
    ...(typeof since === 'number' ? { since } : {}),
    ...(typeof expectedMs === 'number' && expectedMs > 0 ? { expectedMs } : {}),
  };
}

/** One line of what a step did, in the order it happened. */
export interface StepLogEntry {
  /** Epoch ms. */
  at: number;
  text: string;
  /** Which picture in the set, from 1, when the line is about one. */
  item?: number;
  tone?: 'info' | 'pass' | 'fail' | 'error';
  /** The picture test's score out of 10. */
  score?: number;
  /** The picture test's reason, or an error's text. */
  detail?: string;
  /** How long the thing the line reports took. */
  ms?: number;
  /**
   * A small still of a draw, kept only until its picture is decided. Stored
   * as a key; the run page signs it into `previewUrl`.
   */
  previewKey?: string;
  previewUrl?: string;
}

/** Most a step keeps, so a long run's output stays small. */
export const STEP_LOG_LIMIT = 300;

/**
 * A step's log, from `_log` while it runs or `log` once it has finished.
 *
 * Client-safe, like the rest of this module.
 */
export function nodeLog(output: unknown): StepLogEntry[] {
  if (typeof output !== 'object' || output === null) return [];
  const raw = (output as { log?: unknown; _log?: unknown }).log ?? (output as { _log?: unknown })._log;
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is StepLogEntry =>
    typeof entry === 'object' && entry !== null
    && typeof (entry as StepLogEntry).at === 'number'
    && typeof (entry as StepLogEntry).text === 'string');
}

/**
 * How far through a step is, 0 to 100: the items done plus the share of the
 * current one its expected time says has passed. Held at 99 until the step
 * reports it finished, so a slow item never reads as done.
 */
export function progressPercent(progress: NodeProgress, nowMs: number): number | null {
  if (!progress.expectedMs || progress.since == null) return null;
  const current = Math.min(0.99, Math.max(0, (nowMs - progress.since) / progress.expectedMs));
  const done = Math.min(progress.done + (progress.done < progress.total ? current : 0), progress.total);
  return Math.min(99, Math.floor((done / progress.total) * 100));
}
