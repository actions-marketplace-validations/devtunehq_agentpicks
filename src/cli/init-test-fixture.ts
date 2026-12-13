/**
 * ABOUTME: The temporary repository and terminal harness shared by the init specs.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect } from 'vitest';
import { parse } from 'yaml';

import { fakeHost } from './fake-host';
import type { HostIo } from './host';
import { main, type CliContext } from './main';

const ANTHROPIC_KEY = 'sk-ant-api03-secret-value-000000';

/** Claude Code installed and signed in; Codex installed without a key, so not signed in. */
export const MACHINE = () =>
  fakeHost({
    commands: {
      claude: '2.1.322 (Claude Code)',
      codex: 'codex-cli 0.98.0',
    },
    env: { ANTHROPIC_API_KEY: ANTHROPIC_KEY },
  });

/** Helpers for the repository the current test owns. */
export function initFixture(directory: () => string) {
  function write(path: string, text: string) {
    mkdirSync(join(directory(), path, '..'), { recursive: true });
    writeFileSync(join(directory(), path), text);
  }

  function git(...args: string[]) {
    const r = spawnSync('git', ['-C', directory(), ...args], {
      encoding: 'utf8',
    });
    expect(r.status, r.stderr).toBe(0);
  }

  /** A Next.js repository that names Sentry and already ignores bundles, so tests can focus on setup questions. */
  function nextApp({ commit = true, lockfile = true } = {}) {
    write(
      'package.json',
      JSON.stringify({ name: 'docs-site', dependencies: { next: '16.0.0' } }),
    );
    write('.gitignore', 'agentpicks-runs/\n');
    git('init', '-q');
    git('remote', 'add', 'origin', 'git@github.com:getsentry/sentry-docs.git');
    if (lockfile) write('package-lock.json', '{"lockfileVersion":3}');
    if (commit) commitApp();
  }

  function commitApp() {
    git('add', '.');
    git(
      '-c',
      'user.name=init spec',
      '-c',
      'user.email=init-spec@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '-m',
      'first',
    );
  }

  function context(io: HostIo, answers: string[] | null) {
    const lines: string[] = [];
    const errors: string[] = [];
    const questions: string[] = [];
    const ctx: CliContext = {
      io,
      out: (line) => lines.push(line),
      err: (line) => errors.push(line),
      cwd: directory(),
      dockerfileDir: '/pkg/docker',
      stdinIsTerminal: answers !== null,
      interactive: answers !== null,
      ask: async (question) => {
        questions.push(question);
        const answer = answers?.shift();
        if (answer === undefined) throw new Error(`unanswered: ${question}`);
        return answer;
      },
    };
    return { ctx, lines, errors, questions };
  }

  const setupText = (name: string) =>
    readFileSync(join(directory(), 'agentpicks', `${name}.yaml`), 'utf8');
  const setup = (name: string) => parse(setupText(name));

  /** `validate` on the one file, as a customer would run it after init. */
  async function validates(name: string) {
    const { ctx, lines, errors } = context(MACHINE(), null);
    expect(await main(['validate', name], ctx), errors.join('\n')).toBe(0);
    expect(errors).toEqual([]);
    expect(lines[0]).toContain(`agentpicks/${name}.yaml: valid`);
    expect(lines.slice(1)).toEqual(['1 of 1 job file valid.']);
  }

  return {
    write,
    git,
    commitApp,
    nextApp,
    context,
    setupText,
    setup,
    validates,
  };
}
