import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/env', () => ({
  env: {
    IMAGE_USE_BIN: '',
    IMAGE_USE_PYTHON: '',
    IMAGE_USE_BACKEND: 'auto',
    IMAGE_USE_FORMAT: 'png',
    IMAGE_USE_STYLE: '',
    IMAGE_USE_TIMEOUT_MS: 30_000,
    IMAGE_USE_QUEUE_WAIT_MS: 5_000,
  },
}));

import { ImageUseProvider, shrinkReference } from '@/lib/ai/providers/image-use';
import { AiCredentialError, AiError } from '@/lib/ai/types';
import { env } from '@/lib/env';

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

/**
 * A stand-in for the real CLI, run as a real child process.
 *
 * The contract being tested is entirely about that boundary — argument order,
 * the `--` that keeps a prompt out of the subcommand table, stdout carrying the
 * saved path, a non-zero exit — and a mocked `spawn` would assert the wrapper
 * against itself rather than against a process.
 */
const workspace = mkdtempSync(join(tmpdir(), 'image-use-test-'));
const cli = join(workspace, 'image-use');
const argvLog = join(workspace, 'argv.json');
const configLog = join(workspace, 'config-homes.log');

writeFileSync(
  cli,
  `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(process.env.FAKE_ARGV_LOG, JSON.stringify(process.argv.slice(2)));
if (process.env.FAKE_CONFIG_LOG) fs.appendFileSync(process.env.FAKE_CONFIG_LOG, (process.env.XDG_CONFIG_HOME || '(unset)') + '\\n');
const mode = process.env.FAKE_MODE || 'ok';
if (mode === 'hang') { setTimeout(() => {}, 60000); return; }
if (mode === 'fail') {
  process.stderr.write('[  1.2s] submitting\\n' + process.env.FAKE_STDERR + '\\n');
  process.exit(1);
}
const out = process.argv[process.argv.indexOf('--out') + 1];
fs.writeFileSync(out, Buffer.from('${PNG.toString('hex')}', 'hex'));
process.stderr.write('[ 12.3s] \\u2713 saved \\u2192 ' + out + '  (8 bytes)  size=1024x1536  model=gpt-image-2-codex  tokens=1500 (in 1200 / out 300)\\n');
process.stdout.write(out + '\\n');
`,
  { mode: 0o755 },
);
chmodSync(cli, 0o755);

afterAll(() => rmSync(workspace, { recursive: true, force: true }));

function lastArgv(): string[] {
  return JSON.parse(readFileSync(argvLog, 'utf8'));
}

function configHomes(): string[] {
  try {
    return readFileSync(configLog, 'utf8').split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

describe('ImageUseProvider', () => {
  beforeEach(() => {
    process.env.FAKE_ARGV_LOG = argvLog;
    process.env.FAKE_CONFIG_LOG = configLog;
    rmSync(configLog, { force: true });
    process.env.FAKE_MODE = 'ok';
    delete process.env.FAKE_STDERR;
    env.IMAGE_USE_BIN = cli;
    env.IMAGE_USE_PYTHON = '';
    env.IMAGE_USE_BACKEND = 'auto';
    env.IMAGE_USE_FORMAT = 'png';
    env.IMAGE_USE_STYLE = '';
    env.IMAGE_USE_TIMEOUT_MS = 30_000;
    env.IMAGE_USE_QUEUE_WAIT_MS = 5_000;
  });

  it('reports itself unconfigured, and says which variable is missing', async () => {
    env.IMAGE_USE_BIN = '';

    expect(new ImageUseProvider().isConfigured()).toBe(false);
    await expect(new ImageUseProvider().generateImage({ prompt: 'a cat' })).rejects.toThrow(
      /IMAGE_USE_BIN/,
    );
  });

  it('runs the CLI and returns the bytes it saved', async () => {
    const result = await new ImageUseProvider().generateImage({ prompt: 'a cat', size: '1024x1536' });

    expect(result.data).toEqual(PNG);
    expect(result.mimeType).toBe('image/png');
    const argv = lastArgv();
    expect(argv).toContain('--quiet');
    expect(argv.slice(argv.indexOf('--size'), argv.indexOf('--size') + 2)).toEqual([
      '--size',
      '1024x1536',
    ]);
    expect(argv.slice(argv.indexOf('--backend'), argv.indexOf('--backend') + 2)).toEqual([
      '--backend',
      'auto',
    ]);
    // Seconds, not milliseconds — the CLI reads --timeout as seconds and 30000
    // of them is eight hours.
    expect(argv[argv.indexOf('--timeout') + 1]).toBe('30');
  });

  /**
   * The CLI dispatches on its first argument, so a brief opening with one of
   * its subcommand words has to arrive as a positional or it silently runs
   * something else — `image-use doctor` prints a diagnostic and no image.
   */
  it('keeps a prompt that starts with a subcommand word out of the subcommand table', async () => {
    await new ImageUseProvider().generateImage({ prompt: 'doctor examining a cat' });

    const argv = lastArgv();
    expect(argv[0]).toBe('--quiet');
    expect(argv.at(-2)).toBe('--');
    expect(argv.at(-1)).toBe('doctor examining a cat');
  });

  it('stacks every saved style named in the environment', async () => {
    env.IMAGE_USE_STYLE = 'mascot, watercolor ,';

    await new ImageUseProvider().generateImage({ prompt: 'a cat' });

    const argv = lastArgv();
    expect(argv.filter((_, index) => argv[index - 1] === '--style')).toEqual([
      'mascot',
      'watercolor',
    ]);
  });

  it('runs through an explicit interpreter when one is configured', async () => {
    env.IMAGE_USE_PYTHON = process.execPath;

    const result = await new ImageUseProvider().generateImage({ prompt: 'a cat' });

    expect(result.data).toEqual(PNG);
  });

  /** The codex backend is the only one that reports either; both end up in the cost column. */
  it('records the model and token count the CLI reported', async () => {
    const result = await new ImageUseProvider().generateImage({ prompt: 'a cat' });

    expect(result.model).toBe('gpt-image-2-codex');
    expect(result.usage).toEqual({ totalTokens: 1500, promptTokens: 1200, completionTokens: 300 });
  });

  it('surfaces a failed run as an AiError carrying the CLI complaint', async () => {
    process.env.FAKE_MODE = 'fail';
    process.env.FAKE_STDERR = 'error: no image returned. events seen: reasoning';

    await expect(new ImageUseProvider().generateImage({ prompt: 'a cat' })).rejects.toThrow(
      /no image returned/,
    );
  });

  /**
   * The failure mode this guards against is a bill, not a crash: if a stale
   * credential quietly fell through to the paid API, the first sign would be
   * an invoice. So it stops, says nothing was charged, and says how to fix it.
   */
  it('turns a credential failure into instructions rather than a retry', async () => {
    process.env.FAKE_MODE = 'fail';
    for (const stderr of [
      'refresh_token is no longer valid — run codex login again',
      'HTTP 401: {"detail":"unauthorized"}',
      'error: ~/.codex/auth.json not found',
      'error: no ChatGPT OAuth access_token in ~/.codex/auth.json',
    ]) {
      process.env.FAKE_STDERR = stderr;
      const failure = await new ImageUseProvider()
        .generateImage({ prompt: 'a cat' })
        .catch((error: AiCredentialError) => error);

      expect(failure).toBeInstanceOf(AiCredentialError);
      expect((failure as AiCredentialError).retryable).toBe(false);
      expect((failure as AiCredentialError).message).toMatch(/nothing was charged to the OpenAI API/);
      expect((failure as AiCredentialError).message).toMatch(/CODEX_AUTH_JSON/);
      expect((failure as AiCredentialError).message).toMatch(/codex login/);
    }
  });

  /**
   * composition-ref, not ref: the sketch supplies framing and placement, and
   * passing it as a plain reference would have the CLI render the sketch's
   * subject instead of the prompt's.
   */
  it('passes a layout reference as a composition reference', async () => {
    process.env.FAKE_MODE = 'ok';
    await new ImageUseProvider().generateImage({
      prompt: 'a villa on a cliff',
      references: [{ data: Buffer.from('89504e470d0a1a0a', 'hex'), mimeType: 'image/png', role: 'composition' }],
    });

    const argv = lastArgv();
    const flag = argv.indexOf('--composition-ref');
    expect(flag).toBeGreaterThan(-1);
    expect(argv).not.toContain('--ref');
    // A real extension, because the CLI reads the format from it.
    expect(argv[flag + 1]).toMatch(/\.png$/);
    // Before the `--`, so it is a flag and not part of the prompt.
    expect(flag).toBeLessThan(argv.indexOf('--'));
  });

  it('asks for no reference when none is wired in', async () => {
    process.env.FAKE_MODE = 'ok';
    await new ImageUseProvider().generateImage({ prompt: 'a villa on a cliff' });

    expect(lastArgv()).not.toContain('--composition-ref');
  });

  const retryableFor = async (stderr: string) => {
    process.env.FAKE_MODE = 'fail';
    process.env.FAKE_STDERR = stderr;
    const error = await new ImageUseProvider()
      .generateImage({ prompt: 'a cat' })
      .catch((cause: AiError) => cause);
    return (error as AiError).retryable;
  };

  /**
   * "no image returned" was read as a misconfigured backend and refused a
   * retry. Live runs say otherwise: it lands on one picture out of eight while
   * the rest of the same batch renders, which is a stream that happened to
   * carry no image rather than a setup that cannot produce one. The same is
   * true of the CLI's own time budget — and that one was only ever missed
   * because the pattern read "timed out" while the message says "timeout".
   */
  it.each([
    ["chatgpt.com rate-limited this account ('Too many requests')"],
    ['error: no image returned. events seen: reasoning'],
    ['stream exceeded total timeout budget; aborting'],
    ['the run stalled with no output'],
  ])('asks again after %s', async (stderr) => {
    expect(await retryableFor(stderr)).toBe(true);
  });

  /** Nothing is gained by repeating a request the account cannot make. */
  it('does not ask again once the subscription quota is gone', async () => {
    expect(await retryableFor('usage_limit_reached: {"resets_at": 1790000000}')).toBe(false);
  });

  /** An unrecognised failure stays permanent: the default is not to spend. */
  it('does not ask again for a failure it cannot place', async () => {
    expect(await retryableFor('error: something nobody has seen before')).toBe(false);
  });

  /**
   * The quota and a throttle both arrive as HTTP 429, and only the body tells
   * them apart. Retrying an exhausted subscription cannot succeed — this one
   * resets in about four weeks — so treating it as a momentary rate limit
   * burned the node's whole attempt budget and delayed the real answer.
   */
  it('treats an exhausted subscription quota as permanent, and says when it resets', async () => {
    process.env.FAKE_MODE = 'fail';
    process.env.FAKE_STDERR =
      '[ 0.0s] requesting image (backend=codex size=1024x1820 format=png timeout=300s) | HTTP 429: '
      + '{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached",'
      + '"plan_type":"go","resets_at":1792116910,"resets_in_seconds":2428854}}';

    const failure = await new ImageUseProvider()
      .generateImage({ prompt: 'a cat' })
      .catch((error: AiError) => error) as AiError;

    expect(failure.retryable).toBe(false);
    expect(failure.message).toMatch(/quota is used up/);
    expect(failure.message).toMatch(/16 October 2026 UTC/);
    expect(failure.message).toMatch(/nothing was charged to the OpenAI API/);
  });

  it('still retries a plain 429 throttle, which clears on its own', async () => {
    process.env.FAKE_MODE = 'fail';
    process.env.FAKE_STDERR = 'HTTP 429: too many requests';

    const failure = await new ImageUseProvider()
      .generateImage({ prompt: 'a cat' })
      .catch((error: AiError) => error) as AiError;

    expect(failure.retryable).toBe(true);
  });

  /** A CLI that never exits would otherwise hold the job — and its Chrome — forever. */
  it('kills a run that outlives its budget and the queue wait', async () => {
    process.env.FAKE_MODE = 'hang';
    env.IMAGE_USE_TIMEOUT_MS = 300;
    env.IMAGE_USE_QUEUE_WAIT_MS = 200;

    await expect(new ImageUseProvider().generateImage({ prompt: 'a cat' })).rejects.toThrow(
      /was killed/,
    );
  });

  it('names a missing binary rather than an ENOENT', async () => {
    env.IMAGE_USE_BIN = join(workspace, 'not-installed');

    await expect(new ImageUseProvider().generateImage({ prompt: 'a cat' })).rejects.toThrow(
      /not found.*Check IMAGE_USE_BIN/s,
    );
  });

  it('keeps text generation off this provider', async () => {
    await expect(new ImageUseProvider().complete({ messages: [] })).rejects.toThrow(/images only/);
  });
});

/**
 * The one thing the fake CLI above cannot prove: that the real image-use
 * accepts the arguments this provider builds. Opt-in, because it spends
 * subscription quota and takes a minute.
 *
 *   IMAGE_USE_E2E=1 IMAGE_USE_PYTHON=/opt/homebrew/bin/python3.12 \
 *     IMAGE_USE_MODEL=gpt-5.5 npx vitest run src/lib/ai/providers/image-use.test.ts
 */
describe.runIf(process.env.IMAGE_USE_E2E === '1')('against the real CLI', () => {
  it('generates an image end to end', async () => {
    env.IMAGE_USE_BIN = join(process.cwd(), 'vendor/image-use/image-use');
    env.IMAGE_USE_PYTHON = process.env.IMAGE_USE_PYTHON || '';
    env.IMAGE_USE_BACKEND = 'codex';
    env.IMAGE_USE_TIMEOUT_MS = 240_000;
    env.IMAGE_USE_QUEUE_WAIT_MS = 60_000;

    const result = await new ImageUseProvider().generateImage({
      prompt: 'a plain grey circle centred on white, nothing else',
      size: '1024x1024',
    });

    // A PNG signature, not merely bytes: proof the file came back whole.
    expect(result.data.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(result.mimeType).toBe('image/png');
    expect(result.model).not.toBe('image-use');
  }, 300_000);
});

/**
 * The list is an allow-list and has to stay one: a retry spends a real image
 * from the subscription, so anything not known to be worth repeating must end
 * the step rather than cost four more pictures to find out.
 */
describe('what is not worth asking again', () => {
  const failing = async (stderr: string) => {
    process.env.FAKE_MODE = 'fail';
    process.env.FAKE_STDERR = stderr;
    const error = await new ImageUseProvider()
      .generateImage({ prompt: 'a cat' })
      .catch((cause: AiError) => cause);
    return (error as AiError).retryable;
  };

  it.each([
    ['a prompt the backend refused outright'],
    ['error: unsupported model requested'],
    ['aborting: the configuration is invalid'],
  ])('does not retry %s', async (stderr) => {
    expect(await failing(stderr)).toBe(false);
  });
});

/**
 * The CLI keeps a style library under XDG_CONFIG_HOME and writes it through a
 * temp file with a fixed name, creating an empty one the first time it reads a
 * machine that has none. The worker runs four generations at once on a CI
 * runner that starts fresh every time, so all four created `styles.json.tmp`,
 * the first rename took it, and the rest died on a file that had just moved:
 *
 *   FileNotFoundError: styles.json.tmp -> styles.json
 *
 * Nothing here uses that library, so the fix is to stop sharing the directory
 * it lives in.
 */
describe('config directory isolation', () => {
  // Its own setup: the suite's other blocks leave FAKE_MODE on 'fail', and
  // these tests need the CLI to actually run.
  beforeEach(() => {
    process.env.FAKE_ARGV_LOG = argvLog;
    process.env.FAKE_CONFIG_LOG = configLog;
    process.env.FAKE_MODE = 'ok';
    delete process.env.FAKE_STDERR;
    rmSync(configLog, { force: true });
  });

  it('gives the CLI a config directory of this run\u2019s own', async () => {
    await new ImageUseProvider().generateImage({ prompt: 'a villa' });

    const [home] = configHomes();
    expect(home).toBeDefined();
    expect(home).not.toBe('(unset)');
    // The per-call temp directory, which is removed once the run finishes.
    expect(home).toContain('image-use-');
  });

  it('never hands the same one to two generations at once', async () => {
    const provider = new ImageUseProvider();
    await Promise.all([
      provider.generateImage({ prompt: 'one' }),
      provider.generateImage({ prompt: 'two' }),
      provider.generateImage({ prompt: 'three' }),
      provider.generateImage({ prompt: 'four' }),
    ]);

    const homes = configHomes();
    expect(homes).toHaveLength(4);
    expect(new Set(homes).size).toBe(4);
  });
});

/**
 * The role is most of the meaning, and it used to be thrown away: every
 * reference went out as --composition-ref whatever the step said it was, so
 * "keep this cast" was prompt text contradicted by the flag beside it.
 */
describe('reference roles', () => {
  const png = (seed: string) => ({ data: Buffer.from(seed), mimeType: 'image/png' as const });

  it.each([
    ['subject', '--ref'],
    ['style', '--style-ref'],
    ['composition', '--composition-ref'],
  ] as const)('sends a %s reference as %s', async (role, flag) => {
    process.env.FAKE_MODE = 'ok';
    await new ImageUseProvider().generateImage({ prompt: 'a villa', references: [{ ...png('x'), role }] });

    const argv = lastArgv();
    expect(argv.indexOf(flag)).toBeGreaterThan(-1);
    expect(argv.indexOf(flag)).toBeLessThan(argv.indexOf('--'));
  });

  /** The reason style is its own port: both roles at once is the common ask. */
  it('sends a layout and a style together, each under its own flag', async () => {
    process.env.FAKE_MODE = 'ok';
    await new ImageUseProvider().generateImage({
      prompt: 'a villa',
      references: [{ ...png('layout'), role: 'composition' }, { ...png('style'), role: 'style' }],
    });

    const argv = lastArgv();
    const layout = argv[argv.indexOf('--composition-ref') + 1];
    const style = argv[argv.indexOf('--style-ref') + 1];
    expect(layout).toMatch(/\.png$/);
    expect(style).toMatch(/\.png$/);
    // Written to files of their own, or the second would overwrite the first.
    expect(layout).not.toBe(style);
  });

  it('passes no reference flag at all when none is attached', async () => {
    process.env.FAKE_MODE = 'ok';
    await new ImageUseProvider().generateImage({ prompt: 'a villa' });

    const argv = lastArgv();
    for (const flag of ['--ref', '--style-ref', '--composition-ref']) {
      expect(argv).not.toContain(flag);
    }
  });
});

describe('shrinkReference', () => {
  it('turns a large picture into a JPEG no wider than 1536 pixels', async () => {
    const { default: sharp } = await import('sharp');
    const big = await sharp({ create: { width: 2048, height: 3072, channels: 3, background: '#336699' } }).png().toBuffer();

    const small = await shrinkReference(big);

    const meta = await sharp(small!).metadata();
    expect(meta.format).toBe('jpeg');
    expect(Math.max(meta.width!, meta.height!)).toBe(1536);
  });

  it('leaves bytes it cannot read for the CLI to send as they are', async () => {
    expect(await shrinkReference(Buffer.from('not an image'))).toBeNull();
  });
});
