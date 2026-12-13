/**
 * ABOUTME: Covers live activity watching (`watchActivity`), TTY/plain status rendering (`runProgress`),
 * secret-file learning & redaction, install-pick naming, and shell benign-exit classification (`benignExit`).
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ENVIRONMENTS } from '../catalogue/environments';
import {
  AGENT_WATCH_MS,
  runInSandbox,
  type SandboxRunHooks,
} from '../run/sandbox-run';
import type { Sandbox } from '../sandbox/provider';
import { benignExit } from './benign-exit';
import { transcriptLines } from './inspect-command';
import { readTranscript } from './inspect-read';
import {
  PICK_MANIFESTS_COMMAND,
  printedRedactor,
  type RunActivity,
  SECRET_FILES_COMMAND,
  watchActivity,
} from './run-activity';
import { runProgress, STATUS_TICK_MS } from './run-progress';
import { tempDirFixture } from './test-utils/cli-harness';

const tmp = tempDirFixture('agentpicks-activity-');
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => vi.useRealTimers());

const JOB = {
  id: 'run-1',
  environment: ENVIRONMENTS[0]!,
  signals: { earlyStop: { installPattern: 'x', codePattern: 'x' } },
  agent: 'claude_code' as const,
  model: 'default',
  prompt: 'Add error tracking.',
};
const line = (v: unknown) => `${JSON.stringify(v)}\n`;
const assistant = (block: Record<string, unknown>) =>
  line({ type: 'assistant', message: { content: [block] } });

const TRANSCRIPT = [
  line({ type: 'system', subtype: 'init' }),
  assistant({ type: 'text', text: 'Je vais ajouter Sentry — 好的 ✅' }),
  assistant({
    type: 'tool_use',
    name: 'Bash',
    input: { command: 'npm install @sentry/nextjs' },
  }),
  line({ type: 'user', message: { content: [{ type: 'tool_result' }] } }),
  assistant({
    type: 'tool_use',
    name: 'Bash',
    input: { command: "cat <<'EOF' > a.ts\nexport const é = 1;\nEOF" },
  }),
  assistant({
    type: 'tool_use',
    name: 'Write',
    input: { file_path: '/work/app/sentry.client.config.ts' },
  }),
].join('');

function stubSandbox(exec: Sandbox['exec']): Sandbox {
  return {
    id: 'watch-test',
    exec,
    spawn: async () => {},
    writeFile: async () => {},
    readFile: async (p) => (p.endsWith('/meta.json') ? '{"exitCode":0}' : null),
    destroy: async () => {},
  };
}

function runWatched(
  exec: Sandbox['exec'],
  hooks: Partial<SandboxRunHooks> = {},
) {
  const shown: string[] = [];
  const started: string[] = [];
  const picks: number[] = [];
  const box = stubSandbox(exec);
  const watch = watchActivity(
    {
      step: (ls) => shown.push(...ls),
      started: (t) => started.push(t),
      pickSeen: (left) => picks.push(left),
    },
    [],
  );
  return runInSandbox(
    JOB,
    { name: 'fake', create: async () => box, get: async () => box },
    {
      configure: () => ({}),
      redact: (t) => t,
      watchAgent: watch,
      beforeAgent: watch.learn,
      ...hooks,
    },
  ).then((run) => ({ run, shown, started, picks }));
}

function chunkedBox({
  bytes,
  step,
  trailing = '',
  earlyStopAt = Infinity,
  failing = 0,
}: {
  bytes: Buffer;
  step: number;
  trailing?: string;
  earlyStopAt?: number;
  failing?: number;
}) {
  let written: Buffer = Buffer.alloc(0);
  let earlyStop = '';
  let writtenAt = '';
  let failures = failing;
  const commands: string[] = [];
  const exec: Sandbox['exec'] = async (command) => {
    commands.push(command);
    if (command.includes('run-agent.sh')) {
      for (let end = step; end < bytes.length + step; end += step) {
        written = bytes.subarray(0, Math.min(end, bytes.length));
        if (end >= earlyStopAt && !earlyStop) {
          earlyStop = '{"reason":"install","triggerSec":3,"graceSec":60}';
          writtenAt = String(Math.floor(Date.now() / 1000));
        }
        await vi.advanceTimersByTimeAsync(AGENT_WATCH_MS);
      }
      written = Buffer.concat([written, Buffer.from(trailing)]);
      return { exitCode: 0, stdout: 'done 0\n', stderr: '' };
    }
    if (command.includes('earlystop.json')) {
      if (failures-- > 0) throw new Error('sandbox gone');
      const from = /^tail -c \+(\d+) /.exec(command);
      const tx = from
        ? written.subarray(Number(from[1]) - 1).toString('utf8')
        : '';
      return {
        exitCode: 0,
        stdout: `${tx}\0${writtenAt} ${Math.floor(Date.now() / 1000)}\n${earlyStop}`,
        stderr: '',
      };
    }
    return {
      exitCode: 0,
      stdout: command === SECRET_FILES_COMMAND ? '\0' : '',
      stderr: '',
    };
  };
  return { exec, commands };
}

describe('watchActivity', () => {
  it('streams chunked UTF-8 transcripts, drops partial lines, recovers from failures, handles countdowns and Codex items', async () => {
    const bytes = Buffer.from(TRANSCRIPT);
    const whole = transcriptLines(readTranscript(TRANSCRIPT));
    for (const step of [1, 7, 50, bytes.length]) {
      const box = chunkedBox({ bytes, step });
      const { run, shown } = await runWatched(box.exec);
      expect(run.status, String(step)).toBe('ok');
      expect(shown, String(step)).toEqual(whole);
      expect(shown.join('\n')).not.toContain('\uFFFD');
    }

    const box2 = chunkedBox({
      bytes,
      step: 30,
      earlyStopAt: 90,
      failing: 2,
      trailing: assistant({
        type: 'tool_use',
        name: 'Bash',
        input: { command: 'npm run build' },
      }).slice(0, 60),
    });
    const res2 = await runWatched(box2.exec);
    expect(res2.picks).toEqual([59]);
    expect(res2.shown).toEqual(whole);

    const scripted =
      (agent: () => Promise<void>, answer: () => string): Sandbox['exec'] =>
      async (cmd) =>
        cmd.includes('run-agent.sh')
          ? (await agent(), { exitCode: 0, stdout: 'done 0\n', stderr: '' })
          : cmd.startsWith('tail -c')
            ? { exitCode: 0, stdout: answer(), stderr: '' }
            : {
                exitCode: 0,
                stdout: cmd === SECRET_FILES_COMMAND ? '\0' : '',
                stderr: '',
              };
    const tick = () =>
      vi.advanceTimersByTimeAsync(AGENT_WATCH_MS).then(() => {});

    expect(
      (
        await runWatched(
          scripted(
            tick,
            () =>
              '\u00001000 1020\n{"reason":"install","triggerSec":3,"graceSec":60}',
          ),
        )
      ).picks,
    ).toEqual([40]);
    for (const [agentFn, reply] of [
      [
        tick,
        '\u00001000 1070\n{"reason":"install","triggerSec":3,"graceSec":60,"stopping":true}',
      ],
      [
        tick,
        '\u00001000 1070\n{"reason":"install","triggerSec":3,"graceSec":60,"agentFound":true,"killed":true}',
      ],
      [
        async () => {},
        '\u00001000 1001\n{"reason":"install","triggerSec":3,"graceSec":60}',
      ],
    ] as const)
      expect((await runWatched(scripted(agentFn, () => reply))).picks).toEqual(
        [],
      );

    const cmdItem = {
      type: 'command_execution',
      command: "/bin/bash -lc 'npm install @sentry/node'",
    };
    let tx = `${JSON.stringify({ type: 'item.started', item: cmdItem })}\n`;
    const codex = await runWatched(
      scripted(
        async () => {
          await tick();
          tx = `${JSON.stringify({ type: 'item.completed', item: { ...cmdItem, exit_code: 0 } })}\n`;
          await tick();
        },
        () => {
          const out = tx;
          tx = '';
          return `${out}\u0000 1000\n`;
        },
      ),
    );
    expect(codex.started).toEqual(['$ npm install @sentry/node']);
    expect(codex.shown).toEqual(['$ npm install @sentry/node']);
  });

  it('masks secret-file & control/whitespace secrets, runs bash secret read, and names install picks', async () => {
    const key = 'f3a9c1e07b2d4e6a8c0b1d2e3f4a5b6c';
    const update = {
      transcript: assistant({
        type: 'tool_use',
        name: 'Bash',
        input: { command: `echo ${key}` },
      }),
      pickSeen: null,
    };
    const mkWatch = (
      reads: string[],
      picks: number[] = [],
      extra: Partial<RunActivity> = {},
    ) =>
      watchActivity(
        {
          step: (ls) => reads.push(...ls),
          pickSeen: (l) => picks.push(l),
          ...extra,
        },
        [],
      );

    const shown: string[] = [];
    const w = mkWatch(shown);
    w.onUpdate(update);
    expect(shown).toEqual([]);
    await w.learn(
      stubSandbox(async (cmd) => {
        expect(cmd).toBe(SECRET_FILES_COMMAND);
        return { exitCode: 0, stdout: `\0${key}\n`, stderr: '' };
      }),
    );
    w.onUpdate(update);
    expect(shown).toEqual(['$ echo [redacted]']);

    for (const exec of [
      async () => {
        throw new Error('gone');
      },
      async () => ({ exitCode: -1, stdout: '', stderr: '' }),
      async () => ({ exitCode: 0, stdout: '+++ b/.env\n', stderr: '' }),
    ]) {
      const none: string[] = [];
      const picks: number[] = [];
      const wf = mkWatch(none, picks);
      await wf.learn(stubSandbox(exec));
      wf.onUpdate({
        ...update,
        pickSeen: { graceLeftSec: 30, reason: 'install' },
      });
      expect(none).toEqual([]);
      expect(picks).toEqual([30]);
    }

    const stripped = 'sk-live-\u0007a1b2c3d4e5f6a7b8';
    const folded = 'pass phrase-9f8e7d6c5b4a3210';
    const lines: string[] = [];
    const statuses: string[] = [];
    const rw = watchActivity(
      {
        step: (s, st) => {
          lines.push(...s);
          statuses.push(st);
        },
        started: (st) => statuses.push(st),
        pickSeen: () => {},
      },
      [stripped, folded],
    );
    await rw.learn(
      stubSandbox(async () => ({ exitCode: 0, stdout: '\0', stderr: '' })),
    );
    rw.onUpdate({
      transcript: assistant({
        type: 'tool_use',
        name: 'Bash',
        input: { command: `echo ${stripped} pass\t\tphrase-9f8e7d6c5b4a3210` },
      }),
      pickSeen: null,
    });
    expect(lines.join('\n')).not.toContain('a1b2c3d4e5f6a7b8');
    expect(statuses).toEqual(['$ echo [redacted] [redacted]']);
    expect(
      printedRedactor(
        [stripped],
        [folded],
      )('  Pick: pass phrase-9f8e7d6c5b4a3210'),
    ).toBe('  Pick: [redacted]');

    tmp.write('.env', 'AUTH_SECRET=one\n');
    tmp.write('sub/.env.local', 'TOKEN=two\n');
    tmp.write('config/master.key', 'f3a9c1e07b2d4e6a\n');
    const cmd = SECRET_FILES_COMMAND.replace('/work/app', tmp.dir());
    const runBash = (path = process.env.PATH) =>
      spawnSync('bash', ['-c', cmd], { encoding: 'utf8', env: { PATH: path } });
    const whole = runBash();
    expect(whole.status).toBe(0);
    const [dotenv, keys] = whole.stdout.split('\0');
    expect(dotenv).toContain('+++ b/.env\n+AUTH_SECRET=one\n');
    expect(dotenv).toContain('+++ b/sub/.env.local\n+TOKEN=two\n');
    expect(keys).toBe('f3a9c1e07b2d4e6a\n\n');

    const bin = tmp.path('bin');
    mkdirSync(bin);
    const realHead = spawnSync('bash', ['-c', 'command -v head'], {
      encoding: 'utf8',
    }).stdout.trim();
    writeFileSync(
      join(bin, 'head'),
      `#!/bin/bash\ncase "$*" in *sub/.env.local*) exit 1 ;; esac\nexec ${realHead} "$@"\n`,
    );
    chmodSync(join(bin, 'head'), 0o755);
    expect(runBash(`${bin}:${process.env.PATH}`).status).not.toBe(0);

    const manifests = (deps: string) =>
      `=== ./package.json\n{\n  "dependencies": {\n    "next": "15.0.0"${deps}\n  }\n}\n`;
    const now = `${manifests(',\n    "@sentry/nextjs": "10.0.0",\n    "left-pad": "1.0.0"')}\0\0${manifests('').replace('./', '')}\0`;
    const naming = {
      earlyStop: {
        installPattern: '"(@sentry/|left-pad)',
        codePattern: 'Sentry\\.init',
      },
      category: 'error-tracking',
    };
    const seen = async (
      reason: string,
      exec: Sandbox['exec'] = async (c) => {
        expect(c).toBe(PICK_MANIFESTS_COMMAND);
        return { exitCode: 0, stdout: now, stderr: '' };
      },
    ) => {
      const picks: [number, string | null][] = [];
      const sw = watchActivity(
        { pickSeen: (l, t) => picks.push([l, t]) },
        [],
        naming,
      );
      await sw.learn(stubSandbox(exec));
      await sw.onUpdate({
        transcript: '',
        pickSeen: { graceLeftSec: 30, reason },
      });
      return picks;
    };
    expect(await seen('install')).toEqual([[30, 'Sentry + left-pad']]);
    expect(await seen('code')).toEqual([[30, null]]);
    expect(
      await seen('install', async () => {
        vi.setSystemTime(Date.now() + 2000);
        throw new Error('gone');
      }),
    ).toEqual([[28, null]]);
    expect(
      await seen('install', async () => ({
        exitCode: 0,
        stdout: now.slice(0, 40),
        stderr: '',
      })),
    ).toEqual([[30, null]]);
  });
});

describe('runProgress & benignExit', () => {
  const terminal = (columns?: number) => {
    const writes: string[] = [];
    const size = { columns };
    return {
      writes,
      size,
      status: {
        write: (text: string) => writes.push(text),
        columns: () => size.columns,
      },
    };
  };

  it('sanitises control escapes and avoids a 0:00 countdown flicker', () => {
    const tty = terminal(80);
    const p = runProgress({ out: () => {}, status: tty.status });
    p.stage('Running Claude Code');
    p.step('agent Added Sentry.\nNext,\u001b[2J the config.');
    expect(tty.writes.at(-1)).not.toContain('\u001b[2J');
    p.pickSeen(59.75, 'Sentry');
    vi.advanceTimersByTime(61 * STATUS_TICK_MS);
    p.stop();
    expect(tty.writes.some((w) => w.includes('stopping in 0:01'))).toBe(true);
    expect(tty.writes.filter((w) => w.includes('stopping in 0:00'))).toEqual(
      [],
    );
  });

  it('classifies harmless probe/teardown exits as benign and near-misses as failures', () => {
    const benign: [string, number][] = [
      [
        'git ls-files | head -100 && cat package.json 2>/dev/null; cat requirements.txt pyproject.toml 2>/dev/null',
        1,
      ],
      [
        "python3 - <<'EOF'\ns='a; b'\nEOF\nPORT=3456 node bin/www & sleep 2; pkill -f bin/www",
        144,
      ],
      ['cat requirements.txt 2>/dev/null', 1],
      ['grep -r Sentry src &>/dev/null', 1],
      ['test -f app.js >/dev/null 2>&1', 1],
      ['grep "a > b" notes.md 2>/dev/null', 1],
      ['npm ls\n# any config?\ncat .sentryclirc 2>/dev/null\n', 1],
      ['kill -9 $SERVER', 137],
      ['node server.js & sleep 1; pkill node', 143],
      ['cat <<< "x"; pkill -f www', 144],
    ];
    for (const [cmd, code] of benign)
      expect(benignExit(cmd, code), cmd).toBe(true);

    const failures: [string, number][] = [
      ['node bin/www >/dev/null 2>&1 & AP=$!; sleep 2; kill $AP', 1],
      ['npm install', 1],
      ['npm install 2>/dev/null', 1],
      ['npm install && cat x 2>/dev/null', 1],
      ['cat x 2>/dev/null | grep y', 1],
      ['set -e; npm install; cat x 2>/dev/null', 1],
      ['cat x 2>/dev/null &', 1],
      ['cat requirements.txt', 1],
      ['cat x 2>&1 >/dev/null', 1],
      ['cat "x 2>/dev/null"', 1],
      ['cat a.js b.js > src/instrument.js 2>/dev/null', 1],
      ['cat extra.env >> .env 2>/dev/null', 1],
      ['cat a.js >| out.js 2>/dev/null', 1],
      ['cat x 2>err.log >/dev/null', 1],
      ['ls missing 2>/dev/null', 2],
      ['find . -name "*.log" -delete 2>/dev/null', 1],
      ['npm run build', 137],
      ['kill %1 && npm test', 143],
      ['pkill -f bin/www', 130],
      ['{ npm test; pkill node; }', 143],
      ['x=$(npm test); cat y 2>/dev/null', 1],
      ['cat "x 2>/dev/null', 1],
      ["python3 - <<'EOF'\nprint(1)\npkill -f www", 144],
      ['sudo pkill node', 143],
    ];
    for (const [cmd, code] of failures)
      expect(benignExit(cmd, code), cmd).toBe(false);
  });
});
