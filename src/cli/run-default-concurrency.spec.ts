/**
 * ABOUTME: `agentpicks run` with no --concurrency, driven through the CLI against a fake machine: two runs go at once
 * when Docker has room for them, and otherwise, a value Docker didn't return included, one at a time without failing.
 * One run reads no capacity and behaves identically regardless of `--concurrency`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeRunMachine, normalisedRun, until } from './fake-run-machine';
import { main } from './main';

const RUN = [
  'run',
  '--from',
  'error-tracking',
  '--stack',
  'nextjs',
  '--no-upload',
  '--runs',
];

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'agentpicks-run-default-'));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

async function invoke(
  argv: string[],
  options: Parameters<typeof fakeRunMachine>[1] = {},
) {
  const m = fakeRunMachine(cwd, options);
  const code = await main(argv, m.ctx);
  return { code, output: normalisedRun(m.events, cwd), m };
}

describe('agentpicks run with no --concurrency', () => {
  it('goes two at a time where Docker has room and finishes in completion order', async () => {
    const m = fakeRunMachine(cwd, { hold: true });
    const done = main([...RUN, '2'], m.ctx);
    await m.started(0);
    await m.started(1);
    m.release(1);
    await until(() => m.events.some((line) => line.includes('Bundle: ')));
    m.release(0);
    expect(await done).toBe(0);
    expect(m.most()).toBe(2);
    const output = normalisedRun(m.events, cwd);
    expect(output).toContain('2 runs in all, 2 at a time.');
    expect(output).toContain('2 of 2 runs written');
  });

  it('runs multiple stacks concurrently by default when Docker has room', async () => {
    mkdirSync(join(cwd, 'agentpicks'));
    writeFileSync(
      join(cwd, 'agentpicks', 'two.yaml'),
      'from: error-tracking\nstacks: [nextjs, nextjs-noinstr]\n',
    );
    const { code, output, m } = await invoke(['run', 'two', '--no-upload'], {
      free: '100000000000',
    });
    expect(code, output).toBe(0);
    expect(m.most()).toBe(2);
    expect(output).toContain('2 runs in all, 2 at a time.');
  });

  it.each([
    ['too few CPUs', { info: '3 34359738368' }],
    ['too little memory', { info: '16 8000000000' }],
    ['too little free disk', { free: '30000000000' }],
    ['too little memory for even one', { info: '16 4000000000' }],
    ['unread memory', { info: '16 0' }],
    ['unread docker info and df', { info: '', free: 'n/a' }],
  ])(
    'falls back to one at a time without refusing when Docker has %s',
    async (_state, options) => {
      const fallback = await invoke([...RUN, '2'], options);
      expect(fallback.code, fallback.output).toBe(0);
      expect(fallback.m.most()).toBe(1);
      expect(fallback.output).not.toMatch(/\d at a time|in all/);
      expect(fallback.output).not.toContain('error: ');
    },
  );

  it('reads no capacity for one run and behaves the same with --concurrency 1 or 2', async () => {
    const single = await invoke([...RUN, '1'], { info: '1 1000000000' });
    expect(single.code, single.output).toBe(0);
    expect(single.m.calls.some((args) => args[0] === 'info')).toBe(false);
    expect(single.output).not.toContain('at a time');

    for (const extra of [
      ['--concurrency', '1'],
      ['--concurrency', '2'],
    ]) {
      const res = await invoke([...RUN, '1', ...extra], {
        info: '1 1000000000',
      });
      expect(res.code).toBe(0);
      expect(res.output).toBe(single.output);
    }
  });

  it('still refuses an explicit --concurrency 2 that Docker lacks room for', async () => {
    const { code, output, m } = await invoke(
      [...RUN, '2', '--concurrency', '2'],
      { info: '16 8000000000' },
    );
    expect(code).toBe(1);
    expect(output).toContain('Use --concurrency 1.');
    expect(m.created()).toBe(0);
  });
});
