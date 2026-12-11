import { describe, expect, it } from 'vitest';
import { hasReviewableOutput, nodeLog, nodeProgress, progressPercent, reviewableOutput } from '@/lib/workflows/node-output';

const ID = '3f2504e0-4f89-11d3-9a0c-0305e82c3301';
const OTHER = '9c858901-8a57-4791-81fe-4c455b099bc9';

describe('reviewableOutput', () => {
  /**
   * The complaint this exists for: a Save draft step offered "see what it made"
   * and showed the draft's uuid, next to an "Open the post" link that was
   * already the useful version of the same thing.
   */
  it('finds nothing to review in a step that only recorded a post reference', () => {
    expect(reviewableOutput({ post: { id: ID, status: 'DRAFT' } })).toBeNull();
    expect(hasReviewableOutput({ post: { id: ID, status: 'DRAFT' } })).toBe(false);
  });

  it('finds nothing in a step that only recorded asset ids', () => {
    expect(reviewableOutput({ images: [ID, OTHER] })).toBeNull();
    expect(reviewableOutput({ video: ID })).toBeNull();
  });

  it('keeps the text a step wrote, and drops the ids beside it', () => {
    expect(reviewableOutput({ images: [ID, OTHER], titles: ['Canopy house', 'Pine house'] }))
      .toEqual({ titles: ['Canopy house', 'Pine house'] });
  });

  it('keeps a measurement next to the asset it describes', () => {
    expect(reviewableOutput({ audio: ID, bpm: 128 })).toEqual({ bpm: 128 });
    expect(reviewableOutput({ video: ID, adjustment: 'halved-beats' }))
      .toEqual({ adjustment: 'halved-beats' });
  });

  it('keeps everything an idea step wrote', () => {
    const output = {
      theme: 'cliffside houses',
      postTitle: 'Six houses on the edge',
      caption: 'Some copy.',
      hashtags: '#architecture #design',
      prompts: ['A long prompt.'],
      titles: ['Glass ledge'],
    };
    expect(reviewableOutput(output)).toEqual(output);
  });

  it('drops empties, which read as broken rather than as absent', () => {
    expect(reviewableOutput({ caption: '', titles: [], theme: 'rooms' })).toEqual({ theme: 'rooms' });
  });

  it('keeps a zero, which is a measurement and not an absence', () => {
    expect(reviewableOutput({ audio: ID, bpm: 0 })).toEqual({ bpm: 0 });
  });

  it('is null for a step that recorded nothing at all', () => {
    expect(reviewableOutput(null)).toBeNull();
    expect(reviewableOutput({})).toBeNull();
    expect(reviewableOutput('a string')).toBeNull();
  });

  it('does not mistake ordinary text for a reference', () => {
    expect(reviewableOutput({ note: 'not-a-uuid', titles: ['a', 'b'] }))
      .toEqual({ note: 'not-a-uuid', titles: ['a', 'b'] });
  });
});

/**
 * A step that generates seven pictures sat on RUNNING with nothing to say for
 * minutes at a time, so "working" and "wedged" looked identical. It records a
 * counter after every item — the same marker that lets it resume — and reading
 * that back is the whole difference between waiting and wondering.
 */
describe('nodeProgress', () => {
  it('reads the counter a step writes as it goes', () => {
    expect(nodeProgress({ images: ['a', 'b'], _progress: { done: 2, total: 7 } }))
      .toEqual({ done: 2, total: 7 });
  });

  it('has nothing to say about a step that does not count', () => {
    expect(nodeProgress({ video: 'asset-1' })).toBeNull();
  });

  it.each([
    ['no output at all', null],
    ['a total of zero, which would render as 3 of 0', { _progress: { done: 3, total: 0 } }],
    ['counts that are not numbers', { _progress: { done: 'two', total: 'seven' } }],
    ['a marker that is not an object', { _progress: 'halfway' }],
  ])('ignores %s', (_label, output) => {
    expect(nodeProgress(output)).toBeNull();
  });
});

describe('a step\'s percentage', () => {
  const minute = 60_000;
  it('counts finished clips plus the share of the current one', () => {
    // 2 of 4 done, the third halfway through its expected 18 minutes.
    expect(progressPercent({ done: 2, total: 4, since: 0, expectedMs: 18 * minute }, 9 * minute)).toBe(62);
  });

  it('holds below 100 while a clip runs long', () => {
    expect(progressPercent({ done: 3, total: 4, since: 0, expectedMs: minute }, 60 * minute)).toBe(99);
  });

  it('says nothing without an expected time', () => {
    expect(progressPercent({ done: 1, total: 4 }, 0)).toBeNull();
  });
});

describe('nodeLog', () => {
  it('reads the live log while a step runs and the kept one after', () => {
    const entry = { at: 1, text: 'First draw: started', item: 1 };
    expect(nodeLog({ _log: [entry] })).toEqual([entry]);
    expect(nodeLog({ log: [entry], _log: [] })).toEqual([entry]);
  });

  it('drops anything that is not a log line', () => {
    expect(nodeLog({ log: [{ at: 'yesterday', text: 'x' }, null, { at: 2, text: 'kept', score: 4 }] })).toEqual([{ at: 2, text: 'kept', score: 4 }]);
    expect(nodeLog(null)).toEqual([]);
  });
});
