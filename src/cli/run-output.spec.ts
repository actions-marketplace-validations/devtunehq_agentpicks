/**
 * ABOUTME: Verifies `agentpicks run` and `upload` terminal/non-TTY/CI/`--verbose`/`--json` output,
 * `.gitignore`, EPIPE safety, live step redaction, GitHub Actions workflow-command neutralisation,
 * image build diagnostics, Docker free-space probing, and custom endpoint reachability.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { afterEach, expect, it, vi } from 'vitest';

import { sandboxImageContext } from '../sandbox-image/context';
import type {
  Sandbox,
  SandboxExecOptions,
  SandboxExecResult,
} from '../sandbox/provider';
import { closableOutput } from './closed-output';
import { completed, created, stubFetch, UPLOADS } from './fake-devtune';
import {
  FAKE_HOME,
  fakeHost,
  fakeImageDocker,
  SHIPPED_DOCKERFILE,
} from './fake-host';
import { detectRepository } from './init-detect';
import { main, type CliContext } from './main';
import { SECRET_FILES_COMMAND } from './run-activity';
import { RECIPE_LABEL, SANDBOX_IMAGE_FORMAT } from './sandbox-image';
import { expectNamesRun } from './suggested-command';
import {
  DEVTUNE_ENV,
  hex64,
  testPackageJson,
  tempDirFixture,
} from './test-utils/cli-harness';

const DOCKERFILE_DIR = fileURLToPath(new URL('../../docker', import.meta.url));
const BASE_IMAGE = /^FROM\s+(\S+)/m.exec(
  readFileSync(join(DOCKERFILE_DIR, 'Dockerfile'), 'utf8'),
)![1]!;
const PICKED = {
  'meta.json': '{"exitCode":143}',
  'package-json.txt': testPackageJson(',\n    "@sentry/nextjs": "10.0.0"'),
  'manifests.txt': '',
  'baseline-manifests.txt': testPackageJson('').replace('./', ''),
  'diff.patch': '+Sentry.init()\n',
  'earlystop.json':
    '{"reason":"install","triggerSec":55,"graceSec":60,"killed":true,"agentFound":true}',
};
const RUN = [
  'run',
  '--from',
  'error-tracking',
  '--stack',
  'nextjs',
  '--no-upload',
];
interface Live {
  transcript: string;
  earlyStop: string;
  earlyStopAt?: number;
  secretFiles?: string;
  keyFiles?: string;
}

const tmp = tempDirFixture('agentpicks-run-output-');
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const claudeLine = (block: Record<string, unknown>) =>
  `${JSON.stringify({ type: 'assistant', message: { content: [block] } })}\n`;
const STEPS = [
  claudeLine({ type: 'text', text: 'I will add Sentry.\nFirst, the SDK.' }),
  claudeLine({
    type: 'tool_use',
    name: 'Bash',
    input: { command: 'npm install @sentry/nextjs' },
  }),
  claudeLine({
    type: 'tool_use',
    name: 'Write',
    input: { file_path: '/work/app/sentry.server.config.ts', content: 'x' },
  }),
];

function context({
  agent = () => {},
  status = false,
  docker = fakeImageDocker('linux/amd64'),
  artifacts = PICKED,
  env = {},
  files = {},
  live = { transcript: '', earlyStop: '' },
  onProbe,
}: {
  env?: Record<string, string>;
  files?: Record<string, string>;
  agent?: () => unknown;
  status?: boolean;
  artifacts?: Record<string, string>;
  docker?: Pick<NonNullable<CliContext['docker']>, 'run' | 'build'>;
  live?: Live;
  onProbe?: (cmd: string, opts?: SandboxExecOptions) => SandboxExecResult;
} = {}) {
  const events: string[] = [];
  const commands: string[] = [];
  const destroy = vi.fn(async () => {});
  const box: Sandbox & { imageDigest(): Promise<string> } = {
    id: 'output-test',
    imageDigest: async () => `sha256:${hex64('c')}`,
    async exec(command, options) {
      commands.push(command);
      if (onProbe && command.includes('--noproxy'))
        return onProbe(command, options);
      if (command.includes('run-agent.sh')) await agent();
      const from = /^tail -c \+(\d+) /.exec(command);
      if (from)
        return {
          exitCode: 0,
          stdout: `${Buffer.from(live.transcript)
            .subarray(Number(from[1]) - 1)
            .toString()}\0${live.earlyStopAt ?? ''} ${Math.floor(Date.now() / 1000)}\n${live.earlyStop}`,
          stderr: '',
        };
      if (command === SECRET_FILES_COMMAND)
        return {
          exitCode: 0,
          stdout: `${live.secretFiles ?? ''}\0${live.keyFiles ?? ''}`,
          stderr: '',
        };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    spawn: async () => {},
    writeFile: async () => {},
    readFile: async (p) => artifacts[p.split('/').at(-1)!] ?? null,
    destroy,
  };
  const create = vi.fn(async () => box);
  const io = fakeHost({
    commands: { claude: '2.1.335 (Claude Code)' },
    env: { ANTHROPIC_API_KEY: 'sk-ant-test-secret-value', ...env },
    files: {
      [join(DOCKERFILE_DIR, 'Dockerfile')]: SHIPPED_DOCKERFILE,
      ...files,
    },
  });
  const ctx: CliContext = {
    io,
    cwd: tmp.dir(),
    dockerfileDir: DOCKERFILE_DIR,
    stdinIsTerminal: false,
    out: (l) => events.push(l),
    err: (l) => events.push(`error: ${l}`),
    ...(status
      ? {
          status: {
            write: (t: string) => void events.push(`status: ${t}`),
            columns: () => undefined,
          },
        }
      : {}),
    docker: {
      version: async () => '29.9.2',
      platform: async () => 'linux/amd64',
      ...docker,
      provider: () => ({ name: 'fake', create, get: async () => box }),
    },
  };
  return { ctx, events, commands, create, destroy, io };
}

const fromFirstRun = (events: string[]) =>
  events.slice(events.indexOf('Run 1 of 1'));
const emptyDocker = (
  freeBytes: number,
  { stored = false, onProbe = () => {} } = {},
) => {
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (args[0] === 'image')
      return { exitCode: args[1] === 'ls' ? 0 : 1, stdout: '', stderr: '' };
    if (args[0] === 'run' && !stored)
      return { exitCode: 125, stdout: '', stderr: 'No such image: almalinux' };
    if (args[0] === 'run') {
      onProbe();
      return { exitCode: 0, stdout: `Avail\n${freeBytes}\n`, stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  return {
    calls,
    docker: {
      run,
      build: async () => (calls.push(['build']), { exitCode: 0, output: '' }),
    },
  };
};
const probeSteps = (calls: string[][]) =>
  calls.flatMap((a) =>
    a[0] === 'run' ? [`df ${a[3]}`] : a[0] === 'build' ? ['build'] : [],
  );

it.each([
  { mode: 'terminal', flags: [], status: true, exitCode: 17 },
  { mode: 'verbose', flags: ['--verbose'], status: true, exitCode: 0 },
  { mode: 'CI', flags: ['--verbose'], ci: 'CI', exitCode: -1 },
  { mode: 'JSON', flags: ['--json', '--verbose'], exitCode: 17 },
  {
    mode: 'Actions',
    flags: ['--json', '--verbose'],
    ci: 'GITHUB_ACTIONS',
    exitCode: 17,
  },
])(
  'keeps agent build diagnostics out of $mode output',
  async ({ flags, status, ci, exitCode }) => {
    const image = fakeImageDocker('linux/amd64');
    const stdout = 'private-stdout-marker';
    const stderr = '::warning::private-stderr-marker';
    const { ctx, events, create } = context({
      status,
      env: ci ? { [ci]: 'true' } : {},
      docker: {
        build: image.build,
        run: async (args) => {
          if (args[0] !== 'build') return image.run(args);
          if (exitCode === 0) await image.run(args);
          return { exitCode, stdout, stderr };
        },
      },
    });
    const code = await main([...RUN, ...flags], ctx);
    const output = events.join('\n');
    expect(output).not.toMatch(/private-(stdout|stderr)-marker/);
    expect(code).toBe(exitCode === 0 ? 0 : 1);
    expect(output).toContain('Installing Claude Code 2.1.335');
    if (exitCode !== 0) {
      expect(create).not.toHaveBeenCalled();
      expect(output).toContain('Failed at installing Claude Code 2.1.335');
      expect(output).toContain(
        exitCode === -1 ? '600 s' : 'docker build exit 17',
      );
    }
    if (flags.includes('--json')) {
      const lines = events.filter((line) => !line.startsWith('error: '));
      expect(lines.map((line) => JSON.parse(line))).toMatchObject([
        { total: 1, written: 0, runs: [] },
      ]);
    }
  },
);

it('prints summary, strips control chars, survives EPIPE, manages default .gitignore, and streams TTY/non-TTY/--verbose', async () => {
  const { ctx, events } = context();
  expect(await main(RUN, ctx)).toBe(0);
  expect(fromFirstRun(events)).toEqual(
    expect.arrayContaining([
      'Run 1 of 1',
      '  Pick: sentry (@sentry/nextjs)',
      `1 of 1 run written to ${tmp.path('agentpicks-runs')}`,
    ]),
  );

  const git = (...args: string[]) =>
    spawnSync('git', ['-C', tmp.dir(), ...args], { encoding: 'utf8' });
  expect(git('init', '-q').status).toBe(0);
  const out = tmp.path('agentpicks-runs');
  expect(readFileSync(join(out, '.gitignore'), 'utf8')).toBe('*\n');
  expect(git('status', '--porcelain', '--untracked-files=all').stdout).toBe('');
  rmSync(join(out, '.gitignore'));
  expect(await main(RUN, context().ctx)).toBe(0);
  expect(readFileSync(join(out, '.gitignore'), 'utf8')).toBe('*\n');
  writeFileSync(join(out, '.gitignore'), '*.log\n');
  expect(await main(RUN, context().ctx)).toBe(0);
  expect(readFileSync(join(out, '.gitignore'), 'utf8')).toBe('*.log\n');
  expect(await main([...RUN, '--out', 'my runs'], context().ctx)).toBe(0);
  expect(existsSync(tmp.path('my runs', '.gitignore'))).toBe(false);

  const name = '.github/workflows/ci\u001b[2J\u202e.yml';
  const ci = context({
    artifacts: {
      'meta.json': '{"exitCode":0}',
      'package-json.txt': testPackageJson(''),
      'manifests.txt': '',
      'baseline-manifests.txt': testPackageJson('').replace('./', ''),
      'diff.patch': `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+on: push\n`,
    },
  });
  expect(
    await main(
      RUN.map((a) => (a === 'error-tracking' ? 'ci' : a)),
      ci.ctx,
    ),
  ).toBe(0);
  expect(ci.events).toContain('  Pick: config: .github/workflows/ci[2J.yml');

  let written = 0;
  const stdout = new Writable({
    write(_c, _e, done) {
      done(
        written++ === 0
          ? undefined
          : Object.assign(new Error('EPIPE'), { code: 'EPIPE' }),
      );
    },
  });
  const exit = vi.fn();
  const write = closableOutput(stdout, 'run', exit);
  const epipe = context();
  epipe.ctx.out = (l) => write(`${l}\n`);
  expect(await main([...RUN, '--out', 'epipe-runs'], epipe.ctx)).toBe(0);
  expect(exit).not.toHaveBeenCalled();
  expect(
    readdirSync(tmp.path('epipe-runs')).filter((n) => !n.startsWith('.')),
  ).toHaveLength(1);

  const live: Live = { transcript: '', earlyStop: '' };
  const verbose = context({
    live,
    agent: () => {
      live.transcript = `${STEPS[0]}${STEPS[1]}${STEPS[2]!.slice(0, 30)}`;
    },
  });
  expect(
    await main(
      [...RUN, '--runs', '2', '--out', 'my runs', '--verbose'],
      verbose.ctx,
    ),
  ).toBe(0);
  expect(verbose.events).toContain('    $ npm install @sentry/nextjs');
  expect(verbose.events.join('\n')).not.toContain('sentry.server.config');
  expect(
    verbose.events.find((l) => l.startsWith('Run agentpicks results')),
  ).toContain("'my runs'");

  const plainJoined = events.join('\n');
  expect(plainJoined).not.toContain('\r');
  expect(plainJoined).not.toContain('\u001b');
});

it('redacts secrets, neutralises GitHub Actions commands, handles image build/disk/SIGINT/upload, emits --json, and probes endpoints', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const dotenvSecret = 'b7Qx9LmZ2vRt8KpW4nYs';
  const splitKey = 'Zq7Lm2pXv9Rt4KwB8nY0';
  const live: Live = {
    transcript: '',
    earlyStop: '',
    secretFiles: `+++ b/.env\n+AUTH_SECRET=${dotenvSecret}\n`,
  };
  const leak = [
    claudeLine({
      type: 'tool_use',
      name: 'Bash',
      input: {
        command: `curl -H "x-api-key: ${splitKey}" https://example.com`,
      },
    }),
    claudeLine({
      type: 'tool_use',
      name: 'Bash',
      input: {
        command: `echo ${dotenvSecret} ${splitKey.slice(0, 8)}\u0001${splitKey.slice(8)}`,
      },
    }),
    claudeLine({
      type: 'text',
      text: 'postgres://app:Hunter2Hunter2@db:5432/app',
    }),
  ].join('');
  const local = context({
    status: true,
    live,
    env: { ANTHROPIC_API_KEY: splitKey },
    agent: async () => {
      live.transcript += leak;
      await vi.advanceTimersByTimeAsync(2000);
    },
  });
  expect(await main([...RUN, '--verbose'], local.ctx)).toBe(0);
  for (const s of [splitKey, dotenvSecret, 'Hunter2Hunter2'])
    expect(local.events.join('\n')).not.toContain(s);

  const ciTx = [
    claudeLine({ type: 'text', text: 'Done.\n::error file=app.js::Injected' }),
    claudeLine({
      type: 'tool_use',
      name: 'Bash',
      input: { command: 'echo ##[add-path]/tmp/evil sk-ant-test-secret-value' },
    }),
  ].join('');
  for (const [env, neutralised] of [
    [{ GITHUB_ACTIONS: 'true' }, true],
    [{ CI: 'true' }, false],
  ] as const) {
    const ci = context({
      live: {
        transcript: claudeLine({
          type: 'tool_use',
          name: 'Bash',
          input: { command: 'echo live' },
        }),
        earlyStop: '',
      },
      artifacts: { ...PICKED, 'transcript.jsonl': ciTx },
      env,
    });
    expect(await main([...RUN, '--verbose'], ci.ctx)).toBe(0);
    expect(ci.events.join('\n')).not.toContain('echo live');
    expect(ci.events.join('\n')).not.toContain('sk-ant-test-secret-value');
    expect(ci.events.join('\n').includes(': :error')).toBe(neutralised);
  }
  const actionsErr = context({
    env: { GITHUB_ACTIONS: 'true' },
    docker: {
      ...fakeImageDocker('linux/amd64'),
      build: async () => ({
        exitCode: 1,
        output: '##[error]injected\n::warning::too',
      }),
    },
  });
  expect(await main(RUN, actionsErr.ctx)).not.toBe(0);
  expect(
    actionsErr.events.some((l) => /^\s*::/m.test(l) || l.includes('##[')),
  ).toBe(false);
  vi.useRealTimers();

  const failed = context({
    docker: {
      ...fakeImageDocker('linux/amd64'),
      build: async () => ({ exitCode: 1, output: 'private builder output' }),
    },
  });
  expect(await main([...RUN, '--json', '--verbose'], failed.ctx)).toBe(1);
  const stdout = failed.events.filter((line) => !line.startsWith('error: '));
  expect(stdout.map((line) => JSON.parse(line))).toMatchObject([
    { written: 0, runs: [] },
  ]);
  expect(failed.events.join()).not.toContain('private builder output');
  expect(failed.events.at(-1)).toContain('docker build');
  expect(failed.create).not.toHaveBeenCalled();

  const full = emptyDocker(12.34e9, { stored: true });
  const preflight = context({
    docker: full.docker,
    env: { npm_command: 'exec' },
    files: {
      [join(DOCKERFILE_DIR, 'images.json')]: JSON.stringify({
        sandbox: `ghcr.io/devtunehq/agentpicks-sandbox@sha256:${hex64('a')}`,
      }),
    },
  });
  expect(await main(RUN, preflight.ctx)).toBe(1);
  expect(preflight.events.at(-1)).toMatch(
    /12\.3 GB free.*20 GB.*npx @devtune\/agentpicks cleanup/,
  );
  expect(probeSteps(full.calls)).toEqual(['df never']);
  expect(full.calls.at(-1)).toContain(BASE_IMAGE);
  const roomy = emptyDocker(50e9, { stored: true });
  await main(RUN, context({ docker: roomy.docker }).ctx);
  expect(probeSteps(roomy.calls)).toEqual(['df never', 'build']);
  const pLabels = JSON.stringify({
    [RECIPE_LABEL]: sandboxImageContext(SHIPPED_DOCKERFILE, 'x86_64').recipe,
  });
  const pCalls: string[][] = [];
  expect(
    await main(
      RUN,
      context({
        docker: {
          run: async (a) => (
            pCalls.push(a),
            {
              exitCode: 0,
              stdout:
                a[3] === SANDBOX_IMAGE_FORMAT
                  ? `linux/amd64 1000 [] [] ${pLabels}\n`
                  : 'linux/amd64\n',
              stderr: '',
            }
          ),
          build: fakeImageDocker('linux/amd64').build,
        },
      }).ctx,
    ),
  ).toBe(0);
  expect(pCalls.some((a) => a[0] === 'run')).toBe(false);

  const exited = new Promise<number>((resolve) => {
    vi.spyOn(process, 'exit').mockImplementation(((code: number) =>
      resolve(code)) as typeof process.exit);
  });
  const sig = emptyDocker(50e9, {
    stored: true,
    onProbe: () => void process.emit('SIGINT'),
  });
  void main(RUN, context({ docker: sig.docker }).ctx);
  expect(await exited).toBe(130);
  expect(probeSteps(sig.calls)).toEqual(['df never']);

  const out = tmp.path('up-runs');
  expect(await main([...RUN, '--out', out], context().ctx)).toBe(0);
  const [runId] = readdirSync(out).filter((n) => !n.startsWith('.'));
  const renamed = join(out, 'kept-run');
  renameSync(join(out, runId!), renamed);
  stubFetch({
    [`POST ${UPLOADS}`]: [created(runId!, Object.keys(PICKED), {})],
    [`POST ${UPLOADS}/${runId}/complete`]: [completed(runId!)],
  });
  const up = context({ env: DEVTUNE_ENV });
  expect(await main(['upload', renamed], up.ctx)).toBe(0);
  expectNamesRun(up.events[0], renamed, runId);

  const jCtx = context({ status: true });
  expect(await main([...RUN, '--json'], jCtx.ctx)).toBe(0);
  const jOut = jCtx.events.filter((l) => !l.startsWith('error: '));
  expect(JSON.parse(jOut[0]!)).toMatchObject({
    total: 1,
    written: 1,
    runs: [expect.objectContaining({ pick: 'sentry' })],
  });
  expect(await main([...RUN, '--json', '--runs', '0'], context().ctx)).toBe(1);

  // Endpoint refusal & sandbox reachability probing (self-run)
  const settingsPath = `${FAKE_HOME}/.claude/settings.json`;
  for (const url of [
    'http://localhost:8317',
    'http://[::ffff:7f10:1234]:8317',
    'not-a-url',
  ]) {
    const f = context({
      files: {
        [settingsPath]: JSON.stringify({ env: { ANTHROPIC_BASE_URL: url } }),
      },
    });
    expect(await main([...RUN, '--agent', 'claude-code'], f.ctx)).toBe(1);
    expect(f.create).not.toHaveBeenCalled();
    if (url !== 'not-a-url')
      expect((await detectRepository(tmp.dir(), f.io)).agents).toEqual([]);
  }
  const probeCalls: string[] = [];
  const okEp = context({
    files: {
      [settingsPath]: JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://192.168.1.2:8317/v1' },
      }),
    },
    onProbe: (cmd) => (
      probeCalls.push(cmd),
      { exitCode: 0, stdout: '', stderr: '' }
    ),
  });
  expect(await main([...RUN, '--agent', 'claude-code'], okEp.ctx)).toBe(0);
  expect(probeCalls[0]).toContain("--url 'http://192.168.1.2:8317'");

  for (const [exitCode, stderr, reason] of [
    [6, 'curl: (6) Could not resolve host', 'could not resolve'],
    [7, 'curl: (7) Connection refused', 'could not connect'],
    [28, 'curl: (28) Operation timed out', 'no answer in 10 s'],
    [
      60,
      'curl: (60) SSL certificate problem',
      'TLS certificate verification failed',
    ],
  ] as const) {
    const f = context({
      files: {
        [settingsPath]: JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL:
              'http://user:pw-secret@no-such-host.invalid:8317/v1',
          },
        }),
      },
      onProbe: () => ({ exitCode, stdout: '', stderr }),
    });
    expect(await main([...RUN, '--agent', 'claude-code'], f.ctx)).toBe(1);
    expect(f.events.join('\n')).toContain(reason);
    expect(f.events.join('\n')).not.toContain('pw-secret');
    expect(f.commands.some((c) => c.includes('run-agent.sh'))).toBe(false);
    expect(f.destroy).toHaveBeenCalledOnce();
  }
});
