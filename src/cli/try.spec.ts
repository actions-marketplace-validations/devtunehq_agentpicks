/**
 * ABOUTME: `agentpicks try`, driven through the CLI against a fake machine: it resolves and runs exactly what the
 * README Quickstart's `run --from error-tracking` does, with the same flags, comes first in --help, and refuses in
 * its own name what would make it run something else.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { parseRunCommand, parseTryArgs } from './args';
import { fakeHost } from './fake-host';
import { fakeRunMachine, normalisedRun } from './fake-run-machine';
import { usage } from './help';
import { main } from './main';
import { quickTryPlan } from './quick-try';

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
  it('resolves the Quickstart run: error-tracking in express with the first ready agent, flags passed on', () => {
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
    const { plan, chose } = quickTryPlan(args, cwd, io);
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

  it('prints what run --from error-tracking prints, run for run', async () => {
    const tried = await invoke(['try']);
    const quickstart = await invoke(['run', '--from', 'error-tracking']);
    expect(tried.code).toBe(0);
    expect(quickstart.code).toBe(0);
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

  it('comes first in --help and refuses a job, --from or an unknown flag in its own name', async () => {
    const commands = usage({})
      .split('\n')
      .filter((l) => /^ {2}[a-z]/.test(l))
      .map((l) => l.trim().split(/\s+/)[0]);
    expect(commands[0]).toBe('try');
    for (const [argv, error] of [
      [
        ['try', 'error-tracking'],
        'agentpicks try runs the common job error-tracking. To try another, run agentpicks run --from <common job>; to run a job, agentpicks run <job>.',
      ],
      [
        ['try', '--from', 'ci'],
        'agentpicks try runs the common job error-tracking. To try another, run agentpicks run --from <common job>; to run a job, agentpicks run <job>.',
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
