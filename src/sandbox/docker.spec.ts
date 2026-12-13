/**
 * ABOUTME: Tests the Docker sandbox provider against a fake `docker` on PATH that records
 * each invocation's argv, stdin and forwarded env, and replies from per-test fixtures.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DOCKER_SANDBOX_IMAGE,
  DockerSandboxProvider,
  type DockerSandboxProviderOptions,
} from './docker';

/** The per-exec mark a limited command carries. */

interface Fixture {
  /** Every one of these must appear in argv for the fixture to answer. */
  match: string[];
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  delayMs?: number;
  /** Writes to this stream without end. */
  flood?: 'stdout' | 'stderr';
  /**
   * Starts a process holding the client's output open, as Buildx does under `docker build`, in the client's process
   * group or its own; its pid goes to grandchild.pid.
   */
  grandchild?: 'group' | 'own';
}

interface Call {
  argv: string[];
  stdin: string;
  /** The value, in the client's environment, of every `--env NAME` in argv. */
  env: Record<string, string | undefined>;
}

const FAKE_DOCKER = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.FAKE_DOCKER_DIR;
const argv = process.argv.slice(2);
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const env = {};
  argv.forEach((a, i) => { if (a === '--env') env[argv[i + 1]] = process.env[argv[i + 1]]; });
  fs.appendFileSync(path.join(dir, 'calls.jsonl'),
    JSON.stringify({ argv, stdin: Buffer.concat(chunks).toString('utf8'), env }) + '\\n');
  const fixtures = JSON.parse(fs.readFileSync(path.join(dir, 'fixtures.json'), 'utf8'));
  const f = fixtures.find((x) => x.match.every((m) => argv.includes(m))) || {};
  if (f.grandchild) {
    const g = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
      { stdio: 'inherit', detached: f.grandchild === 'own' });
    fs.writeFileSync(path.join(dir, 'grandchild.pid'), String(g.pid));
  }
  if (f.flood) {
    const out = process[f.flood];
    const chunk = Buffer.alloc(1024 * 1024, 120);
    const write = () => { while (out.write(chunk)); out.once('drain', write); };
    return write();
  }
  setTimeout(() => {
    process.stdout.write(f.stdout || '');
    process.stderr.write(f.stderr || '');
    process.exitCode = f.exitCode || 0;
  }, f.delayMs || 0);
});
`;

const ID = 'c0ffee';
const NETWORK = 'sandbox-net-id';
const FREE: Fixture = {
  match: ['df'],
  stdout: '        Avail\n1826334887936\n',
};

/** A provider whose disk watchdog does not poll unless a test asks it to. */
function provider(options: DockerSandboxProviderOptions = {}) {
  return new DockerSandboxProvider({ diskPollMs: 3_600_000, ...options });
}
/** `docker info`'s architecture on an x86_64 host. */
const AMD64: Fixture = { match: ['info'], stdout: 'x86_64\n' };
const NOW_SEC = 1_800_000_000;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'fake-docker-'));
  writeFileSync(join(dir, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  writeFileSync(join(dir, 'calls.jsonl'), '');
  fixtures([]);
  vi.stubEnv('PATH', dir);
  vi.stubEnv('FAKE_DOCKER_DIR', dir);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  // A `grandchild` fixture's process outlives a failed test otherwise.
  try {
    process.kill(Number(readFileSync(join(dir, 'grandchild.pid'), 'utf8')));
  } catch {
    // None was started, or it already ended.
  }
  rmSync(dir, { recursive: true, force: true });
});

function fixtures(list: Fixture[]) {
  writeFileSync(
    join(dir, 'fixtures.json'),
    JSON.stringify([
      ...list,
      { match: ['network', 'create'], stdout: `${NETWORK}\n` },
    ]),
  );
}

function calls(): Call[] {
  return readFileSync(join(dir, 'calls.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Call);
}

/** A sandbox for the running container `ID`, reattached without a create call. */
async function sandbox(options: DockerSandboxProviderOptions = {}) {
  fixtures([
    {
      match: [
        'inspect',
        '{{.State.Status}} {{index .Config.Labels "dev.devtune.agentpicks"}} {{index .Config.Labels "dev.devtune.agentpicks.network"}}',
      ],
      stdout: 'running sandbox\n',
    },
  ]);
  const box = await provider(options).get(ID);
  if (!box) throw new Error('expected a sandbox');
  writeFileSync(join(dir, 'calls.jsonl'), '');
  return box;
}

describe('DockerSandboxProvider', () => {
  const LISTING: Fixture = {
    match: ['ps'],
    stdout: [
      `expired1 ${NOW_SEC - 60}`,
      `due ${NOW_SEC}`,
      `live ${NOW_SEC + 60}`,
      'unlabelled ',
    ].join('\n'),
  };

  function listingAndRemoval() {
    const all = calls();
    return [
      all.find((c) => c.argv[0] === 'ps')!.argv,
      all.find((c) => c.argv[0] === 'rm')?.argv,
    ];
  }

  it('creates labelled size-capped container, reaps expired sandboxes/networks, and rejects non-running get()', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW_SEC * 1000 });
    fixtures([
      { match: ['version'], stdout: '28.1.1\n' },
      AMD64,
      { match: ['run'], stdout: `${ID}\n` },
      FREE,
    ]);
    const box = await provider().create({ timeoutMin: 40 });
    expect(box.id).toBe(ID);
    const argv = calls().map((c) => c.argv);
    const create = argv.find((a) => a[0] === 'network' && a[1] === 'create')!;
    const name = create.at(-1);
    expect(create).toEqual([
      'network',
      'create',
      '--driver',
      'bridge',
      '--label',
      'dev.devtune.agentpicks=network',
      '--label',
      `dev.devtune.agentpicks.expires=${NOW_SEC + 2400}`,
      expect.stringMatching(/^agentpicks-[0-9a-f-]{36}$/),
    ]);
    const run = argv.find((a) => a[0] === 'run')!;
    expect(argv.indexOf(run)).toBeGreaterThan(argv.indexOf(create));
    expect(run).toEqual([
      'run',
      '--detach',
      '--rm',
      '--name',
      name,
      '--network',
      NETWORK,
      '--log-driver',
      'none',
      '--pull',
      'never',
      '--platform',
      'linux/amd64',
      '--label',
      'dev.devtune.agentpicks=sandbox',
      '--label',
      `dev.devtune.agentpicks.expires=${NOW_SEC + 2400}`,
      '--label',
      `dev.devtune.agentpicks.network=${NETWORK}`,
      '--cpus',
      '2',
      '--memory',
      '4g',
      '--memory-swap',
      '4g',
      '--pids-limit',
      '4096',
      DOCKER_SANDBOX_IMAGE,
      'sleep',
      '2400',
    ]);

    writeFileSync(join(dir, 'calls.jsonl'), '');
    fixtures([
      { match: ['version'], stdout: '28.1.1\n' },
      AMD64,
      LISTING,
      { match: ['run'], stdout: `${ID}\n` },
      FREE,
    ]);
    await provider().create({ timeoutMin: 1 });
    expect(listingAndRemoval()).toEqual([
      [
        'ps',
        '--all',
        '--filter',
        'label=dev.devtune.agentpicks=sandbox',
        '--format',
        '{{.ID}} {{.Label "dev.devtune.agentpicks.expires"}}',
      ],
      ['rm', '--force', 'expired1', 'due'],
    ]);

    writeFileSync(join(dir, 'calls.jsonl'), '');
    fixtures([
      LISTING,
      {
        match: ['inspect'],
        exitCode: 1,
        stderr: 'Error: No such container: due\n',
      },
    ]);
    expect(await provider().get('due')).toBeNull();
    expect(listingAndRemoval()[1]).toEqual([
      'rm',
      '--force',
      'expired1',
      'due',
    ]);

    writeFileSync(join(dir, 'calls.jsonl'), '');
    fixtures([
      LISTING,
      {
        match: ['rm'],
        exitCode: 1,
        stderr: 'Error response from daemon: No such container: due\n',
      },
      { match: ['inspect'], stdout: 'running sandbox\n' },
    ]);
    expect((await provider().get(ID))?.id).toBe(ID);

    writeFileSync(join(dir, 'calls.jsonl'), '');
    fixtures([
      {
        match: ['network', 'ls'],
        stdout: [
          `orphan ${NOW_SEC - 5}`,
          `attached ${NOW_SEC}`,
          `gone ${NOW_SEC - 30}`,
          `starting ${NOW_SEC + 60}`,
          'undated ',
        ].join('\n'),
      },
      {
        match: ['network', 'rm', 'attached'],
        exitCode: 1,
        stderr: 'network attached has active endpoints',
      },
      {
        match: ['network', 'rm', 'gone'],
        exitCode: 1,
        stderr: 'network gone not found',
      },
      { match: ['inspect'], stdout: 'running sandbox\n' },
    ]);
    expect((await provider().get(ID))?.id).toBe(ID);
    const netArgv = calls().map((c) => c.argv);
    expect(netArgv.find((a) => a[0] === 'network' && a[1] === 'ls')).toContain(
      'label=dev.devtune.agentpicks=network',
    );
    expect(netArgv.filter((a) => a[0] === 'network' && a[1] === 'rm')).toEqual([
      ['network', 'rm', 'orphan'],
      ['network', 'rm', 'attached'],
      ['network', 'rm', 'gone'],
    ]);

    for (const reply of [
      { stdout: 'exited sandbox\n' },
      { stdout: 'running <no value>\n' },
      { exitCode: 1, stderr: `Error: No such container: ${ID}\n` },
    ]) {
      fixtures([{ match: ['inspect'], ...reply }]);
      expect(await provider().get(ID)).toBeNull();
    }
  });

  it('execs with forwarded env, passes hostile commands verbatim, writes files via stdin, and destroys idempotently', async () => {
    const box = await sandbox();
    fixtures([{ match: ['exec'], stdout: 'hi\n', stderr: 'warn' }]);
    expect(await box.exec('echo hi', { env: { API_KEY: 's3cret' } })).toEqual({
      exitCode: 0,
      stdout: 'hi\n',
      stderr: 'warn',
    });
    const [execCall] = calls();
    expect(execCall!.argv).toEqual([
      'exec',
      '--user',
      'root',
      '--env',
      'API_KEY',
      ID,
      'bash',
      '-lc',
      'echo hi',
    ]);
    expect(execCall!.env).toEqual({ API_KEY: 's3cret' });
    expect(execCall!.argv.join(' ')).not.toContain('s3cret');

    writeFileSync(join(dir, 'calls.jsonl'), '');
    const hostile = `echo "it's $(id -u)" \`whoami\`; rm -rf "$HOME"\nprintf '%s\\n' $PATH`;
    fixtures([{ match: ['exec'] }]);
    await box.exec(hostile);
    await box.spawn(hostile, { timeoutSec: 5 });
    const [hExec, hSpawn] = calls();
    expect(hExec!.argv.at(-1)).toBe(hostile);
    expect(hSpawn!.argv.at(-1)).toBe(hostile);

    writeFileSync(join(dir, 'calls.jsonl'), '');
    const path = "/opt/agent-picks/a dir/$(touch pwned)'.txt";
    await box.writeFile(path, 'line one\nit\'s "quoted"\n');
    const [wCall] = calls();
    expect(wCall!.argv).toEqual([
      'exec',
      '--interactive',
      '--user',
      'root',
      ID,
      'bash',
      '-c',
      'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"',
      'bash',
      path,
    ]);
    expect(wCall!.stdin).toBe('line one\nit\'s "quoted"\n');

    writeFileSync(join(dir, 'calls.jsonl'), '');
    fixtures([{ match: ['rm'] }]);
    await box.destroy();
    expect(calls()[0]!.argv).toEqual(['rm', '--force', ID]);
    fixtures([
      {
        match: ['rm'],
        exitCode: 1,
        stderr: `Error response from daemon: No such container: ${ID}\n`,
      },
    ]);
    await box.destroy();
    await box.destroy();
  });
});
