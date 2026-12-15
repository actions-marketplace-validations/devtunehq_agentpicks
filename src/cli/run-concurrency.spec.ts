/**
 * ABOUTME: Covers `run --concurrency`, `runPool`/`uploadQueue`, Docker capacity & disk guards,
 * SIGINT cleanup, upload refusal halts, rate-limit hint detection (`hitRateLimit`), and TTY output.
 */
import { readdirSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import packageJson from '../../package.json';
import {
  DOCKER_SANDBOX_LABEL,
  DockerRequiredError,
  type DockerResult,
} from '../sandbox/docker';
import { capacityRefusal } from './docker-capacity';
import { assertDockerDiskFree } from './docker-disk';
import {
  refused,
  SETUPS,
  setupList,
  stubFetch,
  TARGET,
  UPLOADS,
} from './fake-devtune';
import { fakeRunMachine, KEY, normalisedRun, until } from './fake-run-machine';
import { AGENT_IMAGE_LABEL_VALUE, SESSION_LABEL } from './image';
import { main } from './main';
import { hitRateLimit } from './run-outcome';
import { runPool, uploadQueue } from './run-pool';
import {
  ciCopySetup,
  DEVTUNE_ENV,
  hex64,
  tempDirFixture,
} from './test-utils/cli-harness';

const REFUSAL =
  'Uploading self-runs needs an Agent Picks Local Runner, Cloud or Enterprise plan.';
const run = (runs: number, concurrency: number) => [
  'run',
  '--from',
  'error-tracking',
  '--stack',
  'nextjs',
  '--runs',
  String(runs),
  '--concurrency',
  String(concurrency),
];

const tmp = tempDirFixture('agentpicks-run-concurrency-');
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const machine = (opts: Parameters<typeof fakeRunMachine>[1] = {}) =>
  fakeRunMachine(tmp.dir(), opts);

describe('runPool, uploadQueue, Docker disk/capacity, and hitRateLimit', () => {
  it('runs pool in queue order while uploads wait, stops on refusal, and rethrows after running settle', async () => {
    const queue = uploadQueue();
    const sent: number[] = [];
    const first = Promise.withResolvers<void>();
    const started: number[] = [];
    await runPool(
      [0, 1, 2],
      2,
      async (i) => {
        started.push(i);
        if (i === 0) await first.promise;
        if (i === 2) first.resolve();
        await queue.settle(i, {
          send: async () => (sent.push(i), true),
          kept: () => {},
        });
      },
      queue.refused,
    );
    expect(started).toEqual([0, 1, 2]);
    expect(sent).toEqual([0, 1, 2]);

    const q2 = uploadQueue();
    const s2: number[] = [];
    await runPool(
      [0, 1, 2, 3],
      1,
      async (i) => {
        s2.push(i);
        await q2.settle(i, { send: async () => i !== 1, kept: () => {} });
      },
      q2.refused,
    );
    expect(s2).toEqual([0, 1]);
    expect(q2.refused()).toBe(true);

    const settled: number[] = [];
    const slow = Promise.withResolvers<void>();
    const pool = runPool(
      [0, 1, 2],
      2,
      async (i) => {
        if (i === 1) throw new Error('Docker has gone');
        await slow.promise;
        settled.push(i);
      },
      () => false,
    );
    slow.resolve();
    await expect(pool).rejects.toThrow('Docker has gone');
    expect(settled).toEqual([0]);
  });

  it('checks Docker disk free space, concurrency capacity limits, and rate-limit markers', async () => {
    const digest = `sha256:${hex64('a')}`;
    tmp.write('Dockerfile', `FROM almalinux:9.8@${digest}\n`);
    const checkDisk = async (reply: DockerResult) => {
      let ran: string[] = [];
      await assertDockerDiskFree({
        dockerfileDir: tmp.dir(),
        platform: 'linux/amd64',
        session: 'session',
        run: async (args) => ((ran = args), reply),
      });
      return ran;
    };
    await expect(
      checkDisk({ exitCode: 0, stdout: 'Avail\n3000000000\n', stderr: '' }),
    ).rejects.toThrow(/3 GB free.*needs 20 GB/);
    const ran = await checkDisk({
      exitCode: 0,
      stdout: 'Avail\n50000000000\n',
      stderr: '',
    });
    expect(ran.slice(-5)).toEqual([
      'df',
      `almalinux:9.8@${digest}`,
      '-B1',
      '--output=avail',
      '/',
    ]);
    for (const reply of [
      { exitCode: -1, stdout: '', stderr: '' },
      { exitCode: 125, stdout: '', stderr: 'Unable to find image' },
      { exitCode: 0, stdout: 'Avail\n-\n', stderr: '' },
    ])
      await expect(checkDisk(reply)).resolves.toBeDefined();

    const cap = {
      cpus: 16,
      memoryBytes: 64e9,
      freeBytes: 200e9,
      builds: 0,
    };
    expect(
      capacityRefusal(4, { ...cap, memoryBytes: 15.6e9 }, 'img'),
    ).toContain('20 GB of Docker memory');
    expect(capacityRefusal(4, { ...cap, cpus: 6 }, 'img')).toContain(
      '8 CPUs, and Docker has 6',
    );
    expect(
      capacityRefusal(3, { ...cap, freeBytes: 40e9, builds: 1 }, 'img'),
    ).toContain('50.6 GB free');
    expect(capacityRefusal(4, { ...cap, cpus: 4 }, 'img', 2)).toBeNull();
    expect(capacityRefusal(8, { ...cap, cpus: 4 }, 'img', 3)).toContain(
      'Use --concurrency 2 or less.',
    );
    expect(capacityRefusal(8, cap, 'img')).toBeNull();
    expect(capacityRefusal(1, { ...cap, cpus: null }, 'img')).toBeNull();
    expect(capacityRefusal(2, { ...cap, cpus: 3 }, 'img')).toContain(
      'Use --concurrency 1.',
    );

    for (const [text, expected] of [
      ['    HTTP 429', true],
      ['    {"status":429,"error":"busy"}', true],
      ['    429 Too Many Requests', true],
      ['    RATE LIMIT reached', true],
      ['    {"type":"rate_limit_error"}', true],
      ['    {"output_tokens":429}', false],
      ['    at main (index.js:429:13)', false],
      ['    exit 4290', false],
      ['    too many requests', false],
    ] as const)
      expect(hitRateLimit([text]), text).toBe(expected);
    expect(hitRateLimit([])).toBe(false);
  });
});

describe('agentpicks run --concurrency', () => {
  it('enforces queue order, sandbox cap, shared agent image build, and multi-stack summary', async () => {
    const m = machine({ hold: true });
    const done = main(run(4, 2), m.ctx);
    await m.started(0);
    await m.started(1);
    expect(m.created()).toBe(2);
    m.release(1);
    await m.started(2);
    expect(m.alive()).toBe(2);
    m.release(0);
    await m.started(3);
    m.release(2);
    m.release(3);
    expect(await done, m.events.join('\n')).toBe(0);
    expect(m.most()).toBe(2);
    expect(m.alive()).toBe(0);
    expect(m.events.filter((l) => / Run \d of 4$/.test(l))).toEqual([
      '[1/4] Run 1 of 4',
      '[2/4] Run 2 of 4',
      '[3/4] Run 3 of 4',
      '[4/4] Run 4 of 4',
    ]);
    expect(m.events).toContain(
      'Test: error-tracking (add request) on nextjs, 4 runs, 2 at a time',
    );

    const small = machine();
    expect(await main(run(2, 4), small.ctx)).toBe(0);
    expect(small.events).toContain(
      'Test: error-tracking (add request) on nextjs, 2 runs, 2 at a time',
    );

    const build = Promise.withResolvers<void>();
    const imgM = machine({ build: build.promise });
    const imgDone = main(run(2, 2), imgM.ctx);
    await until(() =>
      imgM.events.includes("[2/2]   Waiting for Claude Code's image…"),
    );
    build.resolve();
    expect(await imgDone).toBe(0);
    expect(
      imgM.calls.filter(
        (a) =>
          a[0] === 'build' &&
          a.includes(`${DOCKER_SANDBOX_LABEL}=${AGENT_IMAGE_LABEL_VALUE}`),
      ),
    ).toHaveLength(1);
    const from = imgM.events.length;
    expect(await main(run(2, 2), imgM.ctx)).toBe(0);
    expect(imgM.events.slice(from).join('\n')).not.toMatch(
      /Waiting for|Installing/,
    );

    tmp.write(
      'agentpicks/two.yaml',
      'from: error-tracking\nstacks: [nextjs, nextjs-noinstr]\n',
    );
    const ms = machine({ free: '100000000000' });
    expect(
      await main(
        ['run', 'two', '--runs', '2', '--no-upload', '--concurrency', '4'],
        ms.ctx,
      ),
    ).toBe(0);
    const tests = ms.events.filter((l) => l.startsWith('Test: '));
    expect(tests).toHaveLength(2);
    expect(ms.events[ms.events.indexOf(tests[1]!) + 1]).toBe(
      '4 runs in all, 4 at a time.',
    );
  });

  it('removes sandboxes/networks on SIGINT and stays silent after Stopping', async () => {
    for (const destroyEnds of [false, true]) {
      const exited = new Promise<number>((resolve) => {
        vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
          resolve(code);
        }) as typeof process.exit);
      });
      const m = machine({ hold: true, destroyEnds });
      void main([...run(4, 2), '--no-upload'], m.ctx);
      await m.started(0);
      await m.started(1);
      process.emit('SIGINT');
      expect(await exited).toBe(130);
      expect(new Set(m.destroyed)).toEqual(new Set([0, 1]));
      expect(m.alive()).toBe(0);
      const session = m.calls
        .flatMap((a) => a)
        .find((a) => a.startsWith(`${SESSION_LABEL}=`));
      expect(m.calls).toContainEqual(
        expect.arrayContaining(['ps', '--all', `label=${session}`]),
      );
      expect(m.calls).toContainEqual(
        expect.arrayContaining(['network', 'ls', `label=${session}`]),
      );
      if (destroyEnds) {
        for (let i = 0; i < 100; i++) await new Promise((r) => setImmediate(r));
        const at = m.events.findIndex((l) => l.startsWith('error: Stopping:'));
        expect(m.events.slice(at + 1)).toEqual([]);
      } else {
        expect(m.events.join('\n')).not.toContain('Run 3 of 4');
        m.release(0);
        m.release(1);
      }
      vi.restoreAllMocks();
    }
  });

  it('stops on upload refusal, isolates credential failures, halts on Docker loss, checks capacity, and gates rate-limit hints', async () => {
    stubFetch({
      [`GET ${SETUPS}`]: [
        setupList([ciCopySetup()]),
        setupList([ciCopySetup()]),
      ],
      [`POST ${UPLOADS}`]: [refused(403, 'plan_excludes_uploads', REFUSAL)],
    });
    const m = machine({ hold: true, env: DEVTUNE_ENV });
    const done = main(['run', 'ci', ...run(3, 2).slice(3)], m.ctx);
    await m.started(0);
    await m.started(1);
    m.release(0);
    await until(() => m.events.includes(`error: [1/3] ${REFUSAL}`));
    m.release(1);
    expect(await done).toBe(1);
    expect(
      readdirSync(tmp.path('agentpicks-runs')).filter(
        (n) => !n.startsWith('.'),
      ),
    ).toHaveLength(2);
    expect(m.events).toContain(
      `Uploads each bundle to DevTune project ${TARGET.projectId} in run order.`,
    );
    expect(m.events.join('\n')).not.toContain('Run 3 of 3');

    for (const [concurrency, prefix] of [
      [1, ''],
      [2, '[2/3] '],
    ] as const) {
      const cm = machine();
      let missing = false;
      Object.defineProperty(cm.ctx.io.env, 'ANTHROPIC_API_KEY', {
        get: () => (missing ? undefined : KEY),
        enumerable: true,
        configurable: true,
      });
      cm.ctx.docker = {
        ...cm.docker,
        version: async () => ((missing = true), cm.docker.version()),
      };
      const out = cm.ctx.out;
      cm.ctx.out = (l) => {
        out(l);
        if (l.includes('Failed reading')) missing = false;
      };
      expect(await main(run(3, concurrency), cm.ctx)).toBe(1);
      const failed = cm.events.filter((l) => l.includes('Failed reading'));
      expect(failed).toHaveLength(1);
      expect(failed[0]!.startsWith(`${prefix}  Failed reading`)).toBe(true);
    }

    for (const gone of [
      { createError: 'Cannot connect to the Docker daemon' },
      { setupFails: true },
    ]) {
      const dm = machine(gone);
      let versions = 0;
      dm.ctx.docker = {
        ...dm.docker,
        version: async () => {
          if (versions++ === 0) return dm.docker.version();
          throw new DockerRequiredError('private-daemon-marker');
        },
      };
      expect(await main(run(4, 2), dm.ctx)).toBe(1);
      expect(dm.events.at(-1)).toContain('docker version');
      expect(dm.events.join('\n')).not.toContain('private-daemon-marker');
      expect(dm.events.join('\n')).not.toContain('Run 3 of 4');
    }

    for (const [info, free, unread] of [
      [
        'sha256:image',
        '50000000000',
        "its CPUs (docker info's NCPU) or its memory (docker info's MemTotal)",
      ],
      ['0 34359738368', '50000000000', "its CPUs (docker info's NCPU)"],
      ['16 0', '50000000000', "its memory (docker info's MemTotal)"],
      [
        '16 34359738368',
        'unknown',
        `its free disk space (df in a container from agentpicks-sandbox:${packageJson.version})`,
      ],
    ] as const) {
      const cm = machine({ info, free });
      expect(await main(run(2, 2), cm.ctx)).toBe(1);
      expect(cm.events.at(-1)).toContain(unread);
      expect(cm.created()).toBe(0);
    }
    const lowMem = machine({ info: '16 15600000000', free: '100000000000' });
    expect(await main(run(4, 4), lowMem.ctx)).toBe(1);
    expect(lowMem.events.at(-1)).toContain('Use --concurrency 3 or less.');

    const rl = machine({ agentError: 'API Error: 429 Too Many Requests' });
    expect(await main(run(2, 2), rl.ctx)).toBe(1);
    expect(rl.events).toContain(
      'Some runs hit a rate limit. Run again with --concurrency 1.',
    );
    const seq = machine({ agentError: 'API Error: 429 Too Many Requests' });
    expect(await main(run(2, 1), seq.ctx)).toBe(1);
    expect(seq.events.join('\n')).not.toContain('rate limit');
  });

  it('reports runs in completion order and keeps non-TTY output free of ANSI escapes', async () => {
    const runTwo = async (status: boolean) => {
      const m = machine({ hold: true, status });
      const done = main([...run(2, 2), '--no-upload'], m.ctx);
      await m.started(0);
      await m.started(1);
      m.release(1);
      await until(() => m.events.some((l) => l.includes('Bundle: ')));
      m.release(0);
      expect(await done).toBe(0);
      return normalisedRun(m.events, tmp.dir());
    };

    const tty = await runTwo(true);
    expect(tty.indexOf('Run 2 of 2\n  Finished')).toBeLessThan(
      tty.indexOf('Run 1 of 2\n  Finished'),
    );

    const log = await runTwo(false);
    expect(log).not.toContain('\x1b');
    expect(log).not.toContain('\r');
    expect(log).toContain('[1/2] Run 1 of 2');
    expect(log).toContain('[2/2]   Bundle: <cwd>/agentpicks-runs/<run-id>');
  });
});
