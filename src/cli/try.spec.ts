/**
 * ABOUTME: `try [<common job>]` matches `run --from` of that common job, error-tracking when none is named, as the
 * README Quickstart runs it. Guided try on a fake machine previews one local test and only starts it after confirmation.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CATEGORY_REQUESTS } from '../catalogue/categories';
import { DEFAULT_OUT_DIR, parseRunCommand, parseTryArgs } from './args';
import { TARGET } from './fake-devtune';
import { fakeHost } from './fake-host';
import { fakeRunMachine, KEY, normalisedRun } from './fake-run-machine';
import { usage } from './help';
import { main } from './main';
import { defaultStack, quickTryPlan } from './quick-try';
import { resultRow } from './results';
import { findBundles, readBundle } from './upload';

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'agentpicks-try-'));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true });
});

/** Runs `argv` to its end on a fresh fake machine, and resolves to its exit code and normalised output. */
async function invoke(argv: string[]) {
  const m = fakeRunMachine(cwd);
  const code = await main(argv, m.ctx);
  return { code, output: normalisedRun(m.events, cwd) };
}

describe('agentpicks try', () => {
  it('resolves the Quickstart run: error-tracking in express with the first ready agent, flags passed on', async () => {
    const io = fakeHost({
      commands: { claude: '2.1.335 (Claude Code)' },
      env: { ANTHROPIC_API_KEY: 'sk-ant-env-secret-0001' },
    });
    const quickstart = parseRunCommand(['--from', 'error-tracking'], {
      picker: true,
      env: {},
    });
    const args = parseTryArgs([], {});
    expect(quickstart).toEqual({ kind: 'category', args });
    // A script's `try "$JOB"` with JOB unset runs the Quickstart too.
    expect(parseTryArgs([''], {})).toEqual(args);
    const { plan, chose } = await quickTryPlan(args, cwd, io);
    expect(
      plan.tests.map((t) => [t.category.slug, t.environment.slug]),
    ).toEqual([['error-tracking', 'express']]);
    expect(plan.agents).toEqual([{ agent: 'claude-code' }]);
    expect(chose).toContain('--stack express and --agent claude-code');

    const flags = ['--agent', 'codex', '--runs', '2', '--out', 'o', '--json'];
    expect(
      parseRunCommand(['--from', 'error-tracking', ...flags], {
        picker: true,
        env: {},
      }),
    ).toEqual({ kind: 'category', args: parseTryArgs(flags, {}) });
  });

  it('resolves a named common job as run --from resolves it, flags passed on', async () => {
    const io = fakeHost({
      commands: { claude: '2.1.335 (Claude Code)' },
      env: { ANTHROPIC_API_KEY: 'sk-ant-env-secret-0001' },
    });
    for (const flags of [[], ['--agent', 'codex', '--runs', '2', '--json']])
      expect(
        parseRunCommand(['--from', 'payments', ...flags], {
          picker: true,
          env: {},
        }),
      ).toEqual({
        kind: 'category',
        args: parseTryArgs(['payments', ...flags], {}),
      });
    const { plan } = await quickTryPlan(
      parseTryArgs(['payments'], {}),
      cwd,
      io,
    );
    expect(
      plan.tests.map((t) => [t.category.slug, t.environment.slug]),
    ).toEqual([['payments', defaultStack('payments')]]);
    expect(plan.agents).toEqual([{ agent: 'claude-code' }]);
  });

  it('refuses an unknown common job as run --from refuses it', async () => {
    const tried = fakeRunMachine(cwd);
    const fromRun = fakeRunMachine(cwd);
    expect(await main(['try', 'bogus'], tried.ctx)).toBe(1);
    expect(await main(['run', '--from', 'bogus'], fromRun.ctx)).toBe(1);
    expect(tried.events).toEqual(fromRun.events);
    expect(tried.events.join('\n')).toContain(
      'There is no common job bogus. Choose one of: ',
    );
    expect(tried.created()).toBe(0);
  });

  it('prints what run --from error-tracking prints, run for run', async () => {
    const tried = await invoke(['try']);
    const quickstart = await invoke(['run', '--from', 'error-tracking']);
    expect(tried.code).toBe(0);
    expect(quickstart.code).toBe(0);
    expect(quickstart.output).toContain('agentpicks <version>, Docker 29.9.2');
    // Its lines name the command typed: try, where run --from says --from.
    const kept = 'on this machine and uploads nothing.';
    expect(tried.output).toContain(`agentpicks try runs a common job ${kept}`);
    expect(tried.output).not.toContain('--from tries');
    expect(
      tried.output.replace(
        'agentpicks try runs a common job',
        '--from tries a common job',
      ),
    ).toBe(quickstart.output);
    expect(tried.output).toContain(
      'Test: error-tracking (add request) on express',
    );
  });

  it('comes first in --help and refuses --from, a second argument or an unknown flag in its own name', async () => {
    const commands = usage({})
      .split('\n')
      .filter((l) => /^ {2}[a-z]/.test(l))
      .map((l) => l.trim().split(/\s+/)[0]);
    expect(commands[0]).toBe('try');
    for (const [argv, error] of [
      [
        ['try', 'payments', 'ci'],
        "Unexpected argument 'ci'. agentpicks try takes one common job; to run a job, agentpicks run <job>.",
      ],
      [['try', '--from', 'payments'], 'agentpicks try payments.'],
      [
        ['try', '--from', 'bogus'],
        'agentpicks try takes the common job without --from: agentpicks try <common job>.',
      ],
      [
        ['try', '--category', 'ci'],
        'agentpicks try has no --category option. Run agentpicks try --help to see its options.',
      ],
    ] as const) {
      const m = fakeRunMachine(cwd);
      expect(await main([...argv], m.ctx)).toBe(1);
      expect(m.events.join('\n')).toContain(error);
    }
    const required = fakeRunMachine(cwd, {
      env: { AGENTPICKS_REQUIRE_UPLOAD: '1' },
    });
    expect(await main(['try'], required.ctx)).toBe(1);
    expect(required.events.join('\n')).toContain(
      'agentpicks try runs a common job on this machine and uploads nothing, and AGENTPICKS_REQUIRE_UPLOAD asks for an upload.',
    );
  });
});

function guidedMachine(
  answers: string[],
  options?: Parameters<typeof fakeRunMachine>[1],
) {
  const machine = fakeRunMachine(cwd, options);
  const { ctx } = machine;
  ctx.interactive = true;
  ctx.stdinIsTerminal = true;
  const previews: string[] = [];
  ctx.ask = async () => {
    previews.push(machine.events.join('\n'));
    return answers.shift() ?? '';
  };
  ctx.doctorHost = {
    nodeVersion: '24.11.0',
    hostname: 'devbox',
    freeBytes: () => 50e9,
    dockerDeadlineMs: 5000,
    agentVersion: async (path) => ctx.io.version(path),
    docker: async ([command]) => ({
      exitCode: 0,
      stdout:
        command === 'info'
          ? 'x86_64\t/docker\tLinux\tdevbox'
          : command === 'context'
            ? 'unix:///var/run/docker.sock'
            : command === 'version'
              ? '29.9.2'
              : '',
      stderr: '',
    }),
  };
  const run = (...flags: string[]) => main(['try', '--guided', ...flags], ctx);
  return { ...machine, previews, run };
}

const payments = String(
  CATEGORY_REQUESTS.findIndex((job) => job.slug === 'payments') + 1,
);
const local = String(CATEGORY_REQUESTS.length + 1);
const bundles = () => findBundles(join(cwd, DEFAULT_OUT_DIR));

describe('agentpicks try --guided', () => {
  it('confirms the selected common job and gives a working evidence command for its bundle without a DevTune login', async () => {
    const m = guidedMachine([payments, 'yes']);
    expect(await m.run()).toBe(0);
    const rows = bundles().map(resultRow);
    expect(rows).toMatchObject([
      {
        job: 'payments',
        agent: 'claude-code',
        model: 'default',
        intent: 'add',
      },
    ]);
    const [row] = rows;
    expect(m.previews[1]?.match(/Docker 29\.9\.2/g)).toHaveLength(1);
    expect(m.previews[1]).toContain('provider default');
    expect(m.previews[1]).toContain('ANTHROPIC_API_KEY');
    expect(m.events.join('\n')).not.toContain(KEY);
    const evidence = m.events
      .at(-1)
      ?.match(/inspect [a-f0-9-]+ --diff --transcript/)?.[0];
    expect(evidence).toContain(row!.runId);
    expect(await main(evidence!.split(' '), m.ctx)).toBe(0);
    expect(m.events.join('\n')).toContain('+Sentry.init()');
  });

  it('keeps one run of the local file on disk even when signed in, honouring its agent order, stack and request', async () => {
    mkdirSync(join(cwd, 'agentpicks'));
    writeFileSync(
      join(cwd, 'agentpicks', 'monitor.yml'),
      'from: error-tracking\nrequests:\n  add: Add error monitoring.\nstacks: [nextjs, express]\nagents: [codex, claude-code]\nruns: 3\n',
    );
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected network call'));
    const m = guidedMachine([local, 'y'], {
      commands: { claude: '2.1.335', codex: '0.173.0' },
      env: {
        OPENAI_API_KEY: 'fake-key',
        DEVTUNE_API_KEY: TARGET.apiKey,
        DEVTUNE_PROJECT_ID: TARGET.projectId,
      },
    });
    expect(await m.run()).toBe(0);
    expect(fetch).not.toHaveBeenCalled();
    expect(m.previews[1]).toContain('Add error monitoring.');
    expect(m.previews[1]).toContain('OPENAI_API_KEY');
    expect(m.previews[1]).not.toContain('fake-key');
    const dirs = bundles();
    expect(dirs.map(resultRow)).toMatchObject([
      { job: 'monitor', agent: 'codex', stack: 'nextjs' },
    ]);
    expect(readBundle(dirs[0]!).setup?.asked).toBeTruthy();
  });

  it('cancels before any sandbox work at the choice or after previewing the configured model', async () => {
    const m = guidedMachine(['', payments, '', payments, 'no'], {
      env: { ANTHROPIC_MODEL: 'sonnet' },
    });
    expect(await m.run()).toBe(0);
    expect(await m.run()).toBe(0);
    expect(await m.run()).toBe(0);
    expect(m.previews[2]).toContain('sonnet');
    expect(m.calls).toEqual([]);
    expect(m.created()).toBe(0);
    expect(existsSync(join(cwd, DEFAULT_OUT_DIR))).toBe(false);
  });

  it('explains a bad image pin before confirmation and rechecks the package on retry', async () => {
    const m = guidedMachine([payments, payments, 'yes']);
    const read = m.ctx.io.readFile;
    m.ctx.io.readFile = (file) =>
      file.endsWith('/images.json') ? 'private invalid pin' : read(file);
    expect(await m.run()).toBe(1);
    expect(m.events.join()).toContain('@devtune/agentpicks');
    expect(m.events.join()).not.toContain('private');
    expect(m.previews).toHaveLength(1);
    expect(m.calls).toEqual([]);
    m.ctx.io.readFile = read;
    expect(await m.run()).toBe(0);
    expect(bundles()).toHaveLength(1);
  });

  it('uses the cached base to measure a disk doctor could not read, only after confirmation', async () => {
    const m = guidedMachine([payments, '', payments, 'yes'], {
      free: '9000000000',
    });
    m.ctx.doctorHost!.freeBytes = () => null;
    expect(await m.run()).toBe(0);
    expect(m.calls).toEqual([]);
    expect(await m.run()).toBe(1);
    expect(m.events.at(-1)).toMatch(/9 GB free.*20 GB.*agentpicks cleanup/);
    expect(m.created()).toBe(0);
    expect(existsSync(join(cwd, DEFAULT_OUT_DIR))).toBe(false);
  });

  it('stops at missing prerequisites and checks again on retry', async () => {
    const m = guidedMachine([payments, payments, payments, 'yes'], {
      env: { ANTHROPIC_API_KEY: '' },
    });
    m.ctx.doctorHost!.freeBytes = () => 0;
    expect(await m.run()).toBe(1);
    expect(m.events.join('\n')).toContain('ANTHROPIC_API_KEY');
    m.ctx.io.env.ANTHROPIC_API_KEY = KEY;
    expect(await m.run()).toBe(1);
    expect(m.previews).toHaveLength(2);
    expect(m.created()).toBe(0);
    m.ctx.doctorHost!.freeBytes = () => 50e9;
    expect(await m.run()).toBe(0);
    expect(bundles()).toHaveLength(1);
  });

  it('refuses CI, pipes, mixed flags and required uploads before asking or executing', async () => {
    for (const m of [
      guidedMachine([], { env: { CI: '1' } }),
      guidedMachine([], { env: { AGENTPICKS_REQUIRE_UPLOAD: '1' } }),
    ]) {
      expect(await m.run()).toBe(1);
      expect(m.previews).toEqual([]);
      expect(m.created()).toBe(0);
    }
    const m = guidedMachine([]);
    expect(await m.run('--json')).toBe(1);
    expect(await m.run('--runs', '2')).toBe(1);
    m.ctx.interactive = false;
    expect(await m.run()).toBe(1);
    expect(m.previews).toEqual([]);
    expect(m.created()).toBe(0);
  });

  it('never substitutes a different installed agent or suggests evidence for a run that failed to write', async () => {
    mkdirSync(join(cwd, 'agentpicks'));
    writeFileSync(
      join(cwd, 'agentpicks', 'monitor.yaml'),
      'from: error-tracking\nstacks: [express]\nagents: [codex]\n',
    );
    const m = guidedMachine([local, payments, 'yes'], {
      env: { AGENTPICKS_REQUIRE_UPLOAD: '1' },
      setupFails: true,
    });
    expect(await m.run('--no-upload')).toBe(1);
    expect(m.previews).toHaveLength(1);
    expect(m.created()).toBe(0);
    expect(await m.run('--no-upload')).toBe(1);
    expect(m.created()).toBe(1);
    expect(m.events.join('\n')).not.toMatch(/inspect [a-f0-9-]+ --diff/);
  });

  it('leaves scripted try flags, JSON and exit codes intact without asking', async () => {
    const m = guidedMachine([]);
    const argv = [
      'try',
      '--json',
      '--agent',
      'claude-code',
      '--model',
      'sonnet',
      '--out',
      'runs',
      '--runs',
      '2',
    ];
    expect(await main(argv, m.ctx)).toBe(0);
    const stdout = m.events.filter((line) => !line.startsWith('error: '));
    expect(stdout.map((line) => JSON.parse(line))).toMatchObject([
      {
        out: join(cwd, 'runs'),
        total: 2,
        written: 2,
        uploaded: null,
        runs: [
          { job: 'error-tracking', model: 'sonnet' },
          { job: 'error-tracking', model: 'sonnet' },
        ],
      },
    ]);
    expect(await main([...argv, '--from', 'payments'], m.ctx)).toBe(1);
    expect(m.previews).toEqual([]);
  });
});
