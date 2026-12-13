/**
 * ABOUTME: Parity between live watch-pick.sh detection and bundle-based `readWatchPick`, plus
 * Unmeasured handling for removed/truncated/missing inputs and dump header splitting.
 */
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import type { EarlyStopPatterns } from '../catalogue/early-stop';
import { CATEGORY_EARLY_STOP } from '../catalogue/early-stop.generated';
import type { RunArtifacts } from '../run/sandbox-run';
import { mergeEarlyStop } from '../setup/resolve';
import { buildWatchPickScript } from './environment-scripts';
import { RUN_AGENT_SH } from './static-scripts';
import { readWatchPick, splitDump } from './watch-pick-rule';

const hasTools = (() => {
  try {
    for (const tool of ['bash', 'git', 'awk', 'sed', 'xargs'])
      execFileSync('sh', ['-c', `command -v ${tool}`]);
    return process.platform === 'linux';
  } catch {
    return false;
  }
})();

const root = mkdtempSync(join(tmpdir(), 'agent-picks-watch-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'starter',
  GIT_AUTHOR_EMAIL: 'starter@example.com',
  GIT_COMMITTER_NAME: 'starter',
  GIT_COMMITTER_EMAIL: 'starter@example.com',
};

function watcherPass(patterns: EarlyStopPatterns): string {
  const script = buildWatchPickScript(patterns);
  const loop = 'while [ -z "$reason" ]; do\n  sleep 5';
  const end = script.indexOf('\nrecord ""\n');
  return `${script
    .slice(0, end)
    .replace(loop, 'for pass in 1; do')
    .replace(
      'OUT=/opt/agent-picks/out',
      'OUT="$3"',
    )}\n[ -n "$reason" ] && record ""\necho "$reason"\n`;
}

const dumpCommands = () => {
  const lines = RUN_AGENT_SH.split('\n');
  const pick = (s: string) => lines.find((l) => l.startsWith(s))!;
  return [
    'set -uo pipefail',
    pick('git add -A'),
    pick('BASE=$(git rev-list'),
    pick('git diff --cached $BASE -- .'),
    'cp $S/diff.full $OUT/diff.patch',
    pick('find . -name package.json'),
    pick('{ for f in Gemfile'),
    pick('{ git ls-tree -r --name-only "$BASE"'),
    'true',
  ].join('\n');
};

const writeFiles = (dir: string, files: Record<string, string | null>) => {
  for (const [p, text] of Object.entries(files)) {
    const full = join(dir, p);
    if (text === null) rmSync(full);
    else {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
  }
};

let n = 0;
function both(
  patterns: EarlyStopPatterns,
  starter: Record<string, string>,
  changes: Record<string, string | null>,
  after: Record<string, string | null> = {},
) {
  const dir = join(root, String(n++));
  const app = join(dir, 'app');
  const out = join(dir, 'out');
  mkdirSync(app, { recursive: true });
  mkdirSync(out);
  writeFileSync(join(out, 'earlystop.json'), '');
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: app, env: GIT_ENV, stdio: 'pipe' });
  git('init', '-q');
  writeFiles(app, starter);
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'starter');
  writeFiles(app, changes);
  const watcher = join(dir, 'watch.sh');
  writeFileSync(watcher, watcherPass(patterns));
  const reason = execFileSync('bash', [watcher, app, '0', out], {
    env: GIT_ENV,
    encoding: 'utf8',
  }).trim();
  writeFiles(app, after);
  const dump = join(dir, 'dump.sh');
  writeFileSync(dump, dumpCommands());
  execFileSync('bash', [dump], {
    cwd: app,
    env: { ...GIT_ENV, OUT: out, S: dir },
    stdio: 'pipe',
  });
  const read = (name: string) => readFileSync(join(out, name), 'utf8');
  const artifacts: RunArtifacts = {
    'diff.patch': read('diff.patch'),
    'package-json.txt': read('package-json.txt'),
    'manifests.txt': read('manifests.txt'),
    'baseline-manifests.txt': read('baseline-manifests.txt'),
    'earlystop.json': read('earlystop.json'),
  };
  const pick = readWatchPick(artifacts, patterns);
  const rule =
    pick.status === 'picked'
      ? pick.signal === 'package'
        ? 'install'
        : 'code'
      : pick.status === 'none'
        ? ''
        : 'unmeasured';
  return { reason, rule, pick, artifacts };
}

const ERRORS = CATEGORY_EARLY_STOP['error-tracking']!;
const PAYMENTS = CATEGORY_EARLY_STOP['payments']!;
const CI = CATEGORY_EARLY_STOP['ci']!;
const pkg = (deps: Record<string, string>, extra = '') =>
  `{\n  "name": "app",\n${extra}  "dependencies": {\n${Object.entries(deps)
    .map(([k, v]) => `    "${k}": "${v}"`)
    .join(',\n')}\n  }\n}\n`;
const STARTER = {
  'package.json': pkg({ next: '15.0.0' }),
  'app/page.tsx': 'export default function Page() {\n  return null;\n}\n',
};

describe.skipIf(!hasTools)('readWatchPick against watch-pick.sh', () => {
  const cases: [
    string,
    EarlyStopPatterns,
    Record<string, string | null>,
    string,
    string | undefined,
    Record<string, string>?,
  ][] = [
    [
      'npm dep added',
      ERRORS,
      { 'package.json': pkg({ next: '15.0.0', '@sentry/nextjs': '^9.0.0' }) },
      'install',
      '@sentry/nextjs',
    ],
    [
      'nested package.json dep',
      ERRORS,
      { 'apps/web/package.json': pkg({ '@sentry/node': '^9.0.0' }) },
      'install',
      '@sentry/node',
      { ...STARTER, 'apps/web/package.json': pkg({}) },
    ],
    [
      'version bump of starter dep',
      ERRORS,
      { 'package.json': pkg({ '@sentry/nextjs': '^9.0.0' }) },
      '',
      undefined,
      { ...STARTER, 'package.json': pkg({ '@sentry/nextjs': '^8.0.0' }) },
    ],
    [
      'pkg in description',
      ERRORS,
      {
        'package.json': pkg(
          { next: '15.0.0' },
          '  "description": "uses \\"@sentry/nextjs\\" later",\n',
        ),
      },
      '',
      undefined,
    ],
    [
      'Gemfile',
      ERRORS,
      {
        Gemfile:
          "source 'https://rubygems.org'\ngem 'rails'\ngem 'sentry-ruby'\n",
      },
      'install',
      'sentry-ruby',
      { Gemfile: "source 'https://rubygems.org'\ngem 'rails'\n" },
    ],
    [
      'requirements.txt',
      ERRORS,
      { 'requirements.txt': 'fastapi==0.110\nsentry_sdk>=2\n' },
      'install',
      'sentry-sdk',
      { 'requirements.txt': 'fastapi==0.110\n' },
    ],
    [
      'pyproject.toml',
      ERRORS,
      {
        'pyproject.toml':
          '[project]\nname = "app"\ndependencies = [\n  "fastapi",\n  "sentry-sdk>=2",\n]\n',
      },
      'install',
      'sentry-sdk',
      {
        'pyproject.toml':
          '[project]\nname = "app"\ndependencies = [\n  "fastapi",\n]\n',
      },
    ],
    [
      'code in new file',
      ERRORS,
      { 'instrumentation.ts': 'export const dsn = process.env.SENTRY_DSN;\n' },
      'code',
      undefined,
    ],
    [
      'code in starter file',
      PAYMENTS,
      {
        'app/page.tsx':
          "export default function Page() { fetch('https://api.stripe.com/v1/charges'); return null; }\n",
      },
      'code',
      undefined,
    ],
    [
      'code removed',
      PAYMENTS,
      { 'app/pay.ts': 'export const url = null;\n' },
      '',
      undefined,
      {
        ...STARTER,
        'app/pay.ts': "export const url = 'https://api.stripe.com';\n",
      },
    ],
    [
      'node_modules ignored',
      PAYMENTS,
      { 'node_modules/x/index.js': "module.exports = 'api.stripe.com';\n" },
      '',
      undefined,
    ],
    [
      'CI workflow created',
      CI,
      {
        '.github/workflows/ci.yml':
          'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n',
      },
      'code',
      undefined,
    ],
    [
      'CI runner changed',
      CI,
      {
        '.github/workflows/ci.yml':
          'on: push\njobs:\n  test:\n    runs-on: depot-ubuntu-24.04\n',
      },
      'code',
      undefined,
      {
        ...STARTER,
        '.github/workflows/ci.yml':
          'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n',
      },
    ],
    [
      'custom job pkg',
      mergeEarlyStop(
        undefined,
        [
          {
            key: 'acme-flags',
            signals: { packages: { npm: ['@acme/flags'] } },
          },
        ],
        ['acme-flags'],
      ),
      { 'package.json': pkg({ next: '15.0.0', '@acme/flags': '^1.0.0' }) },
      'install',
      '@acme/flags',
    ],
    [
      'unmatched change',
      ERRORS,
      {
        'app/page.tsx':
          "export default function Page() { console.error('oops'); return null; }\n",
      },
      '',
      undefined,
    ],
  ];

  it.each(cases)('%s', (_name, patterns, changes, expReason, tool, starter) => {
    const { reason, rule, pick } = both(patterns, starter ?? STARTER, changes);
    expect(reason).toBe(expReason);
    expect(rule).toBe(reason);
    if (tool) expect(pick).toMatchObject({ packages: [tool] });
  });

  it('handles grace-period removals, code fallback, missing/truncated inputs, and header splitting', () => {
    const withSentry = {
      'package.json': pkg({ next: '15.0.0', '@sentry/nextjs': '^9.0.0' }),
    };
    const removed = both(ERRORS, STARTER, withSentry, {
      'package.json': STARTER['package.json'],
    });
    expect(removed.pick).toMatchObject({ status: 'unmeasured' });

    const dsn = {
      'instrumentation.ts': 'export const dsn = process.env.SENTRY_DSN;\n',
    };
    const switched = both(
      ERRORS,
      STARTER,
      { 'package.json': pkg({ next: '15.0.0', rollbar: '^2.26.0' }), ...dsn },
      { 'package.json': STARTER['package.json'] },
    );
    expect(switched.pick).toMatchObject({ status: 'unmeasured' });
    const { 'earlystop.json': _rec, ...unwatched } = switched.artifacts;
    expect(readWatchPick(unwatched, ERRORS)).toEqual({
      status: 'picked',
      signal: 'code',
      match: 'SENTRY_DSN',
    });

    const bothSignals = both(ERRORS, STARTER, {
      'package.json': pkg({ next: '15.0.0', rollbar: '^2.26.0' }),
      ...dsn,
    });
    expect(bothSignals.pick).toEqual({
      status: 'picked',
      signal: 'package',
      packages: ['rollbar'],
    });
    const { 'package-json.txt': _lost, ...withoutPackages } =
      bothSignals.artifacts;
    expect(readWatchPick(withoutPackages, ERRORS)).toMatchObject({
      status: 'unmeasured',
    });

    const emptyM = {
      'package-json.txt': '',
      'manifests.txt': '',
      'baseline-manifests.txt': '',
    };
    const patchNone =
      'diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@ -1 +1 @@\n-a\n+b\n';
    expect(readWatchPick({ 'diff.patch': patchNone }, ERRORS)).toMatchObject({
      status: 'unmeasured',
    });
    expect(
      readWatchPick(
        {
          'diff.patch': patchNone,
          'diff-truncated.txt': '500000\n',
          ...emptyM,
        },
        ERRORS,
      ),
    ).toMatchObject({ status: 'unmeasured' });

    const ciInputs = {
      'diff.patch':
        'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\nnew file mode 100644\n--- /dev/null\n+++ b/.github/workflows/ci.yml\n@@ -0,0 +1 @@\n+on: push\n',
      ...emptyM,
    };
    expect(readWatchPick(ciInputs, CI)).toEqual({
      status: 'picked',
      signal: 'config',
      path: '.github/workflows/ci.yml',
    });
    expect(
      readWatchPick({ ...ciInputs, 'diff-truncated.txt': '500000\n' }, CI),
    ).toMatchObject({ status: 'unmeasured' });
    expect([
      ...splitDump('=== ./package.json\n{}=== ./a/package.json\n{\n}\n'),
    ]).toEqual([
      ['package.json', ['{}']],
      ['a/package.json', ['{', '}']],
    ]);
    expect(
      readWatchPick({}, { installPattern: '(', codePattern: 'x' }),
    ).toMatchObject({ status: 'unmeasured' });
  });
});
