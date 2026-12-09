import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/db', () => ({ db: {} }));
vi.mock('@/lib/storage', () => ({ storage: () => ({}) }));

import { needsScan } from '@/lib/scheduling/next-due';

const now = Date.parse('2026-12-09T12:00:00Z');
const minutes = (n: number) => n * 60 * 1000;

describe('needsScan', () => {
  it('looks when nothing has been recorded or the schedule changed', () => {
    expect(needsScan(now, null)).toBe(true);
  });

  it('stays out of the database until a slot is about to arrive', () => {
    expect(needsScan(now, { at: now + minutes(30), checkedAt: now - minutes(5) })).toBe(false);
    expect(needsScan(now, { at: now + minutes(1), checkedAt: now - minutes(5) })).toBe(true);
    expect(needsScan(now, { at: now - minutes(10), checkedAt: now - minutes(15) })).toBe(true);
  });

  it('looks once an hour even with nothing booked', () => {
    expect(needsScan(now, { at: null, checkedAt: now - minutes(30) })).toBe(false);
    expect(needsScan(now, { at: null, checkedAt: now - minutes(61) })).toBe(true);
  });
});
