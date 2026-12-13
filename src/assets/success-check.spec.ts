/**
 * ABOUTME: Runs real check.sh and runner.py on scratch apps: baseline copy isolation, credential stripping,
 * timeout/process-group reaping, failure boundaries, manifest hashing, default checks, proxy refusals,
 * custom check commands, proxy fetch routing, listed files, and agent-tampered phase nonces.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ENVIRONMENTS } from '../catalogue/environments';
import {
  type DefaultSuccessCheck,
  defaultSuccessCheck,
} from '../catalogue/success-checks';
import {
  type SuccessCheckDefinition,
  definitionLimits,
  successCheckDefinition,
  successCheckOutcome,
  successCheckParts,
} from '../run/success-check';
import type { Sandbox } from '../sandbox/provider';
import { lockedStarter } from './locked-starter';
import { runCheckPhase } from './self-run-check';
import {
  AGENT_CREDENTIAL_PATHS,
  CHECK_REFUSED_CAP,
  CHECK_ROOT,
  CHECK_RUNNER_PY,
  CHECK_SH,
  type CustomSuccessCheck,
  checkLoggerPy,
  checkSpecJson,
} from './success-check';

const hasTools = (() => {
  try {
    execFileSync('sh', [
      '-c',
      'command -v python3 && command -v bash && command -v node',
    ]);
    return process.platform === 'linux';
  } catch {
    return false;
  }
})();

const NON_REAPING_INIT_PY = `import ctypes, os, sys
if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:
    sys.exit("PR_SET_CHILD_SUBREAPER failed")
pid = os.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
`;
const TOKEN = 'apm1.c2VjcmV0LXRva2Vu.c2lnbmF0dXJlLXZhbHVl';

function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'agent-picks-check-'));
  const checkRoot = join(root, 'check');
  const app = join(root, 'app');
  const home = join(root, 'home');
  for (const dir of [checkRoot, app, home]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(checkRoot, 'check.sh'), CHECK_SH);
  writeFileSync(join(checkRoot, 'runner.py'), CHECK_RUNNER_PY);
  writeFileSync(
    join(app, 'package.json'),
    JSON.stringify({ scripts: { build: 'echo built' }, dependencies: {} }),
  );
  return { root, checkRoot, app, home };
}

const baseEnv = (
  t: ReturnType<typeof scratch>,
  extra: Record<string, string> = {},
) => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: t.home,
  AGENT_PICKS_CHECK_ROOT: t.checkRoot,
  AGENT_PICKS_APP: t.app,
  AGENT_PICKS_CHECK_PYTHON: 'python3',
  AGENT_PICKS_CHECK_NO_PROXY: '1',
  ...extra,
});

function runPhase(
  t: ReturnType<typeof scratch>,
  phase: 'baseline' | 'after',
  check: DefaultSuccessCheck,
  options: {
    limitSec?: number;
    env?: Record<string, string>;
    custom?: CustomSuccessCheck;
    launcher?: string[];
  } = {},
) {
  const dir = join(t.checkRoot, phase);
  mkdirSync(dir, { recursive: true });
  const spec = JSON.parse(checkSpecJson(check, undefined, options.custom));
  if (options.limitSec) spec.limitSec = options.limitSec;
  writeFileSync(join(dir, 'check.json'), JSON.stringify(spec));
  const [command, ...args] = [
    ...(options.launcher ?? []),
    'bash',
    join(t.checkRoot, 'check.sh'),
    phase,
  ];
  const run = spawnSync(command!, args, {
    encoding: 'utf8',
    env: baseEnv(t, options.env),
  });
  expect(run.status).toBe(0);
  const read = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : null;
  const raw = read('result.json');
  return {
    result: raw ? JSON.parse(raw) : null,
    output: read('output.log') ?? '',
    customOutput: read('custom.log'),
    dir,
  };
}

const tree = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .map((e) => `${e.parentPath.slice(dir.length)}/${e.name}`)
    .sort();

describe.skipIf(!hasTools)('check.sh and runner.py', () => {
  it('isolates baseline copy, strips agent credentials, exposes test keys only to after, records offsets, and hashes selectively', () => {
    const t = scratch();
    execFileSync('git', ['init', '-q'], { cwd: t.app });
    execFileSync('git', ['add', '-A'], { cwd: t.app });
    const before = tree(t.app);
    const gitStatus = () =>
      execFileSync('git', ['status', '--porcelain', '--ignored'], {
        cwd: t.app,
        encoding: 'utf8',
      });
    const statusBefore = gitStatus();
    const baseRun = runPhase(t, 'baseline', {
      steps: [
        {
          kind: 'build',
          command:
            'mkdir -p .next dist && touch .next/out dist/a.js && echo changed >> package.json',
        },
      ],
      dependsOn: [{ path: 'package.json', key: 'scripts.build' }],
    });
    expect(baseRun.result).toMatchObject({ status: 'passed', exitCode: 0 });
    expect(tree(t.app)).toEqual(before);
    expect(gitStatus()).toBe(statusBefore);
    expect(existsSync(join(baseRun.dir, 'app'))).toBe(false);

    // Strip credentials from env and $HOME
    const tc = scratch();
    for (const [rel, body] of [
      ['.claude/settings.json', TOKEN],
      ['.claude.json', JSON.stringify({ primaryApiKey: TOKEN })],
      ['.codex/auth.json', JSON.stringify({ OPENAI_API_KEY: TOKEN })],
      ['notes.txt', 'nothing secret'],
    ] as const) {
      mkdirSync(join(tc.home, rel, '..'), { recursive: true });
      writeFileSync(join(tc.home, rel), body);
    }
    const stripped = runPhase(
      tc,
      'after',
      {
        steps: [
          {
            kind: 'other',
            command: `env; grep -rl -F "apm1"'.c2VjcmV0' "$HOME" && echo FOUND"-"IN-HOME; true`,
          },
        ],
        dependsOn: [],
      },
      {
        env: {
          ANTHROPIC_AUTH_TOKEN: TOKEN,
          AGENT_PICKS_MODEL_TOKEN: TOKEN,
          OPENAI_API_KEY: TOKEN,
          ANTHROPIC_API_KEY: TOKEN,
        },
      },
    );
    expect(stripped.output).toContain(`HOME=${tc.home}`);
    expect(stripped.output).not.toContain(TOKEN.slice(0, 12));
    expect(stripped.output).not.toContain('FOUND-IN-HOME');
    expect(stripped.output).not.toMatch(/API_KEY|AUTH_TOKEN|MODEL_TOKEN/);
    expect(existsSync(join(tc.home, 'notes.txt'))).toBe(true);

    const keys = {
      ACME_API_KEY: 'sk_test_placeholder0001',
      AGENT_PICKS_CHECK_KEYS: 'ACME_API_KEY not-a-name',
    };
    const envCheck: DefaultSuccessCheck = {
      steps: [{ kind: 'other', command: 'env' }],
      dependsOn: [],
    };
    expect(
      runPhase(scratch(), 'after', envCheck, { env: keys }).output,
    ).toContain('ACME_API_KEY=sk_test_placeholder0001');
    expect(
      runPhase(scratch(), 'baseline', envCheck, { env: keys }).output,
    ).not.toContain('ACME_API_KEY');
    expect(AGENT_CREDENTIAL_PATHS).toEqual(
      expect.arrayContaining([
        '"$HOME/.claude"',
        '"$HOME/.codex"',
        '/opt/agent-picks/pi-home',
        '/opt/agent-picks/opencode-home',
      ]),
    );

    // Failing step offset, selective script hashing, and single-run phase idempotency
    const failRun = runPhase(scratch(), 'after', {
      steps: [
        { kind: 'build', command: 'echo compiled' },
        { kind: 'other', command: 'echo "KeyError: x" >&2; exit 3' },
        { kind: 'other', command: 'echo never' },
      ],
      dependsOn: [],
    });
    expect(failRun.result).toMatchObject({
      status: 'failed',
      exitCode: 3,
      failedStep: 'other',
    });
    expect(
      Buffer.from(failRun.output)
        .subarray(failRun.result.failedOutputStart)
        .toString(),
    ).toBe('KeyError: x\n');

    const hashCheck: DefaultSuccessCheck = {
      steps: [{ kind: 'build', command: 'true' }],
      dependsOn: [
        { path: 'package.json', key: 'scripts.build' },
        { path: 'tsconfig.json' },
      ],
    };
    const h1 = runPhase(scratch(), 'baseline', hashCheck).result.hashes;
    expect(h1['tsconfig.json']).toBeNull();
    const u = scratch();
    writeFileSync(
      join(u.app, 'package.json'),
      JSON.stringify({
        dependencies: { '@clerk/nextjs': '7.0.0' },
        scripts: { build: 'echo built' },
      }),
    );
    expect(
      runPhase(u, 'baseline', hashCheck).result.hashes[
        'package.json#scripts.build'
      ],
    ).toBe(h1['package.json#scripts.build']);
    writeFileSync(
      join(u.app, 'package.json'),
      JSON.stringify({ scripts: { build: 'true' } }),
    );
    expect(
      runPhase(u, 'after', hashCheck).result.hashes[
        'package.json#scripts.build'
      ],
    ).not.toBe(h1['package.json#scripts.build']);

    const once = scratch();
    const tsCheck: DefaultSuccessCheck = {
      steps: [{ kind: 'build', command: 'date +%s%N' }],
      dependsOn: [],
    };
    const r1 = runPhase(once, 'after', tsCheck).result;
    expect(runPhase(once, 'after', tsCheck).result).toEqual(r1);
  });

  it('kills timed-out steps and their process groups/orphans promptly', () => {
    const t = scratch();
    const marker = join(t.root, 'still-running');
    const { result } = runPhase(
      t,
      'after',
      {
        steps: [
          { kind: 'build', command: `(sleep 3; touch ${marker}) & sleep 30` },
          { kind: 'other', command: 'true' },
        ],
        dependsOn: [],
      },
      { limitSec: 1 },
    );
    expect(result).toMatchObject({
      status: 'timed_out',
      exitCode: null,
      failedStep: 'build',
    });
    expect(result.steps).toHaveLength(1);
    spawnSync('sleep', ['4']);
    expect(existsSync(marker)).toBe(false);

    const sub = scratch();
    const init = join(sub.root, 'init.py');
    writeFileSync(init, NON_REAPING_INIT_PY);
    const orphan = runPhase(
      sub,
      'after',
      {
        steps: [{ kind: 'build', command: '(sleep 30 &); sleep 30' }],
        dependsOn: [],
      },
      { limitSec: 1, launcher: ['python3', '-I', init] },
    ).result;
    expect(orphan).toMatchObject({ status: 'timed_out', exitCode: null });
    expect(orphan.steps[0].durationMs).toBeLessThan(2_500);
  }, 25_000);

  it('runs default Express/FastAPI checks, hashes framework configs, and parses proxy refusals + custom commands', () => {
    const express = defaultSuccessCheck('express')!;
    const fastapi = defaultSuccessCheck('fastapi')!;
    const fastapiAws = defaultSuccessCheck('fastapi-aws')!;
    const app = (files: Record<string, string>, python = false) => {
      const t = scratch();
      for (const [name, text] of Object.entries(files))
        writeFileSync(join(t.app, name), text);
      if (python) {
        mkdirSync(join(t.app, '.venv/bin'), { recursive: true });
        symlinkSync(
          execFileSync('sh', ['-c', 'command -v python3'], {
            encoding: 'utf8',
          }).trim(),
          join(t.app, '.venv/bin/python'),
        );
      }
      return t;
    };
    const pyThread =
      'import threading, time\nthreading.Thread(target=time.sleep, args=(3600,)).start()\n';
    for (const [check, files, py] of [
      [express, { 'app.js': 'setInterval(() => {}, 1000);\n' }, false],
      [fastapi, { 'main.py': pyThread }, true],
      [fastapiAws, { 'main.py': pyThread }, true],
    ] as const) {
      const { result } = runPhase(app(files, py), 'after', check);
      expect(result).toMatchObject({ status: 'passed', exitCode: 0 });
      expect(result.totalMs).toBeLessThan(5_000);
    }
    for (const [check, files, py] of [
      [express, { 'app.js': "throw new Error('boom');\n" }, false],
      [fastapi, { 'main.py': "raise RuntimeError('boom')\n" }, true],
    ] as const) {
      const { result, output } = runPhase(app(files, py), 'after', check);
      expect(result).toMatchObject({ status: 'failed', failedStep: 'other' });
      expect(output).toContain('boom');
    }

    // Script & Rails/Vite config hashing
    for (const slug of ['nextjs', 'tanstack', 'sveltekit']) {
      const check = {
        ...defaultSuccessCheck(slug)!,
        steps: [{ kind: 'build' as const, command: 'true' }],
      };
      const t = scratch();
      const before = runPhase(t, 'baseline', check).result.hashes;
      writeFileSync(
        join(t.app, 'package.json'),
        JSON.stringify({
          scripts: { prebuild: 'node x.js', build: 'echo built' },
        }),
      );
      const after = runPhase(t, 'after', check).result.hashes;
      expect(before['package.json#scripts.prebuild']).toBeNull();
      expect(after['package.json#scripts.prebuild']).toMatch(/^[0-9a-f]{64}$/);
    }
    const railsCheck = {
      ...defaultSuccessCheck('rails')!,
      steps: [{ kind: 'other' as const, command: 'true' }],
    };
    const tr = scratch();
    mkdirSync(join(tr.app, 'config/environments'), { recursive: true });
    writeFileSync(join(tr.app, 'config/boot.rb'), '# boot\n');
    const rb1 = runPhase(tr, 'baseline', railsCheck).result.hashes;
    writeFileSync(join(tr.app, 'config/boot.rb'), '# edited\n');
    expect(
      runPhase(tr, 'after', railsCheck).result.hashes['config/boot.rb'],
    ).not.toBe(rb1['config/boot.rb']);

    // Proxy refusals (>200KB traffic, query stripping, cap)
    const logging = (t: ReturnType<typeof scratch>, lines: object[]) => {
      const log = join(t.root, 'requests.src.jsonl');
      writeFileSync(log, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
      return `cp ${log} ${join(t.checkRoot, 'after', 'requests.jsonl')}`;
    };
    const t1 = scratch();
    const traffic = Array.from({ length: 3000 }, (_, i) => ({
      t: i,
      id: `r${i}`,
      method: 'GET',
      host: 'registry.npmjs.org',
      path: `/package-${i}/-/package-${i}-1.0.0.tgz`,
      status: 200,
    }));
    const rRef = runPhase(t1, 'after', {
      steps: [
        {
          kind: 'build',
          command: logging(t1, [
            ...traffic,
            {
              t: 9999,
              id: 'z',
              method: 'GET',
              host: 'API.Clerk.com',
              path: `/v1/me?token=${TOKEN}`,
              status: 401,
            },
          ]),
        },
      ],
      dependsOn: [],
    });
    expect(rRef.result.refused).toEqual([
      { host: 'api.clerk.com', status: 401 },
    ]);
    expect(readFileSync(join(rRef.dir, 'result.json'), 'utf8')).not.toContain(
      'token',
    );
    const tCap = scratch();
    expect(
      runPhase(tCap, 'after', {
        steps: [
          {
            kind: 'build',
            command: logging(
              tCap,
              Array.from({ length: CHECK_REFUSED_CAP + 10 }, (_, i) => ({
                host: `h${i}.example.com`,
                status: 401,
              })),
            ),
          },
        ],
        dependsOn: [],
      }).result.refused,
    ).toHaveLength(CHECK_REFUSED_CAP);

    // Custom check command isolation, exit 127, timeout, env strip, and refusal split
    const failBuild: DefaultSuccessCheck = {
      steps: [{ kind: 'build', command: 'echo broken; exit 2' }],
      dependsOn: [],
    };
    const rc = runPhase(scratch(), 'after', failBuild, {
      custom: { command: 'echo mine-ran', limitSec: 30 },
    });
    expect(rc.result).toMatchObject({
      status: 'failed',
      exitCode: 2,
      custom: {
        status: 'passed',
        exitCode: 0,
        outputStart: '$ echo mine-ran\n'.length,
      },
    });
    expect(rc.customOutput).toBe('$ echo mine-ran\nmine-ran\n');
    expect(
      runPhase(
        scratch(),
        'after',
        { steps: [], dependsOn: [] },
        { custom: { command: 'no-such-check-program --run', limitSec: 30 } },
      ).result.custom,
    ).toMatchObject({ status: 'failed', exitCode: 127 });
    expect(
      runPhase(scratch(), 'after', failBuild, {
        custom: { command: 'sleep 30', limitSec: 1 },
      }).result.custom,
    ).toMatchObject({ status: 'timed_out', exitCode: null });

    const tSplit = scratch();
    const reqLog = join(tSplit.checkRoot, 'after', 'requests.jsonl');
    const appendRef = (host: string) =>
      `printf '%s\n' '${JSON.stringify({ host, status: 401 })}' >> ${reqLog}`;
    const split = runPhase(
      tSplit,
      'after',
      {
        steps: [{ kind: 'build', command: appendRef('api.default.example') }],
        dependsOn: [],
      },
      { custom: { command: appendRef('api.custom.example'), limitSec: 30 } },
    ).result;
    expect(split.refused).toEqual([
      { host: 'api.default.example', status: 401 },
    ]);
    expect(split.customRefused).toEqual([
      { host: 'api.custom.example', status: 401 },
    ]);
  }, 30_000);

  it('routes step fetch through check proxy, tracks listed files, and rejects agent-forged results', async () => {
    const seen: string[] = [];
    const proxy = createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      seen.push(`${req.method} ${url.host}${url.pathname}`);
      res.writeHead(401).end();
    });
    proxy.on('connect', (_req, socket: Socket, head: Buffer) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) socket.unshift(head);
      proxy.emit('connection', socket);
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const addr = proxy.address();
    if (!addr || typeof addr === 'string') throw new Error('expected port');
    try {
      const t = scratch();
      const dir = join(t.checkRoot, 'after');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, 'check.json'),
        checkSpecJson({
          steps: [
            {
              kind: 'build',
              command: `${process.execPath} -e "fetch('http://api.brand.invalid/v1/me').then((r) => process.exit(r.status === 401 ? 0 : 1))"`,
            },
          ],
          dependsOn: [],
        }),
      );
      const exit = await new Promise<number | null>((r) =>
        spawn('bash', [join(t.checkRoot, 'check.sh'), 'after'], {
          env: baseEnv(t, { AGENT_PICKS_CHECK_PROXY_PORT: String(addr.port) }),
        }).on('exit', r),
      );
      expect(exit).toBe(0);
      expect(seen).toEqual(['GET api.brand.invalid/v1/me']);
    } finally {
      proxy.close();
    }

    // Listed files
    const statusAfter = (
      files: string[],
      agent: (a: string) => void,
      command = 'node -e "process.exit(0)"',
      starter = (_a: string) => {},
    ) => {
      const t = scratch();
      starter(t.app);
      const def = successCheckDefinition('express', {
        default: false,
        command,
        timeout: null,
        files,
      });
      if (!def) throw new Error('expected success check definition');
      const [, custom] = definitionLimits(def);
      const rd = (ph: 'baseline' | 'after') => ({
        result: runPhase(t, ph, def, { custom }).result,
        outputTail: '',
        missingNames: [],
      });
      const base = rd('baseline');
      agent(t.app);
      return successCheckOutcome({
        configured: true,
        ran: successCheckParts(def),
        baseline: base,
        after: rd('after'),
        change: { patch: '', whole: true },
        brandDomains: [],
      }).status;
    };
    const editPkg = (a: string) =>
      writeFileSync(
        join(a, 'package.json'),
        JSON.stringify({ dependencies: { '@acme/sdk': '1.0.0' } }),
      );
    expect(statusAfter(['package.json'], editPkg)).toBe('check_edited');
    expect(statusAfter([], editPkg)).toBe('passed');
    expect(
      statusAfter(
        ['smoke.sh'],
        (a) => rmSync(join(a, 'smoke.sh')),
        'bash smoke.sh',
        (a) => writeFileSync(join(a, 'smoke.sh'), 'exit 0\n'),
      ),
    ).toBe('check_edited');
    expect(
      statusAfter(
        [],
        (a) => rmSync(join(a, 'smoke.sh')),
        'bash smoke.sh',
        (a) => writeFileSync(join(a, 'smoke.sh'), 'exit 0\n'),
      ),
    ).toBe('not_configured');

    // Forged result.json / runner.json
    const def: SuccessCheckDefinition = {
      steps: [{ kind: 'build', command: 'exit 1' }],
      dependsOn: [],
      commandDigest: 'digest',
      version: 'default-2',
      timeLimitSec: 30,
    };
    const forged = JSON.stringify({
      status: 'passed',
      exitCode: 0,
      durationMs: 1,
      failedStep: null,
      hashes: {},
    });
    const localBox = (
      files: Record<string, string>,
      python = 'python3',
    ): Sandbox => {
      const t = scratch();
      const dir = join(t.checkRoot, 'after');
      mkdirSync(dir, { recursive: true });
      for (const [k, v] of Object.entries(files))
        if (k === '.started') mkdirSync(join(dir, k));
        else writeFileSync(join(dir, k), v);
      const local = (s: string) => s.replaceAll(CHECK_ROOT, t.checkRoot);
      return {
        id: 'local',
        async exec(c) {
          const r = spawnSync('bash', ['-c', local(c)], {
            encoding: 'utf8',
            env: baseEnv(t, { AGENT_PICKS_CHECK_PYTHON: python }),
          });
          return {
            exitCode: r.status ?? 1,
            stdout: r.stdout,
            stderr: r.stderr,
          };
        },
        spawn: async () => {
          throw new Error('sync');
        },
        writeFile: async (p, c) => {
          mkdirSync(join(local(p), '..'), { recursive: true });
          writeFileSync(local(p), c);
        },
        readFile: async (p) =>
          existsSync(local(p)) ? readFileSync(local(p), 'utf8') : null,
        destroy: async () => {},
      };
    };
    expect(
      await runCheckPhase(
        localBox({ '.started': '', 'result.json': forged }),
        def,
        'after',
      ),
    ).toBeNull();
    expect(
      await runCheckPhase(
        localBox({ 'runner.json': forged }, 'false'),
        def,
        'after',
      ),
    ).toBeNull();
    expect(
      (await runCheckPhase(localBox({ 'runner.json': forged }), def, 'after'))
        ?.result,
    ).toMatchObject({ status: 'failed', exitCode: 1, failedStep: 'build' });
  }, 20_000);
});

describe('check proxy logger & default check metadata', () => {
  it('isolates check proxy logs and pins covered test apps and Rails eager boot', () => {
    const logger = checkLoggerPy('after');
    for (const p of [
      '"/opt/agent-picks/check/after/requests.jsonl"',
      '"/opt/agent-picks/check/after/requests-started.jsonl"',
      '"/opt/agent-picks/check/after/llm-usage.jsonl"',
    ])
      expect(logger).toContain(p);
    expect(logger).not.toContain('/opt/agent-picks/out/');
    expect(CHECK_SH).toContain('CP="${AGENT_PICKS_CHECK_PROXY_PORT:-18081}"');
    expect(CHECK_SH).toMatch(/ CI=1 /);

    expect(
      ENVIRONMENTS.filter((e) => defaultSuccessCheck(e.slug)).map(
        (e) => e.slug,
      ),
    ).toEqual([
      'nextjs',
      'nextjs-noinstr',
      'nextjs-github-actions',
      'tanstack',
      'sveltekit',
      'express',
      'fastapi',
      'rails',
      'fastapi-aws',
      'rails-own-servers-eu',
    ]);
    const testRb = lockedStarter('rails').files.find(
      (f) => f.path === 'config/environments/test.rb',
    );
    expect(testRb && 'text' in testRb ? testRb.text : '').toContain(
      'config.eager_load = ENV["CI"].present?',
    );
  });
});
