import { describe, expect, it } from 'vitest';
import { runSegments } from '@/lib/workflows/run-segments';

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 1) + minutes * 60_000);
const step = (from: number, to: number | null) => ({ startedAt: at(from), finishedAt: to === null ? null : at(to) });

describe('runSegments', () => {
  it('measures one pass from its first step starting to its last finishing', () => {
    expect(runSegments([step(0, 2), step(2, 10), step(10, 12)])).toEqual([12 * 60_000]);
  });

  it('stacks a replay weeks later as its own segment, without the weeks between', () => {
    const later = 30 * 24 * 60;
    expect(runSegments([step(0, 2), step(2, 10), step(later, later + 3)])).toEqual([10 * 60_000, 3 * 60_000]);
  });

  it('keeps a step that waited an hour for the Mac inside the same pass', () => {
    expect(runSegments([step(0, 5), step(65, 110)])).toEqual([110 * 60_000]);
  });

  it('counts a step still running up to now, and ignores steps that never started', () => {
    expect(runSegments([step(0, null), { startedAt: null, finishedAt: null }], at(7).getTime())).toEqual([7 * 60_000]);
  });
});
