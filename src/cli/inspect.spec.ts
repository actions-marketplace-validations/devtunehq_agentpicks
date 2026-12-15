/**
 * ABOUTME: `agentpicks inspect` over bundles written as `run` writes them, with trimmed real Claude Code
 * and Codex transcripts: page view, `--diff`/`--transcript`/`--requests`/`--json`, failures & benign exits,
 * request log anomalies, symlink guards, and prefix ambiguity/error handling.
 */
import {
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CLAUDE_CODE_TRANSCRIPT,
  CODEX_TRANSCRIPT,
} from '../__fixtures__/transcripts';
import type { BundleCheck } from '../bundle/schema';
import type { AgentKind } from '../run/agent-kind';
import type { RunArtifacts } from '../run/sandbox-run';
import type { InspectedRun } from './inspect-command';
import { main } from './main';
import {
  createCliContext,
  hex64,
  testPackageJson,
  tempDirFixture,
  writeTestBundle,
} from './test-utils/cli-harness';

const nextBlock = (lines: string[]) =>
  lines.slice(lines.lastIndexOf('Next') + 1);
const DIFF =
  'diff --git a/package.json b/package.json\n--- a/package.json\n+++ a/package.json\n@@ -1,1 +1,2 @@\n+    "@sentry/nextjs": "^11.23.0",\n';
const DIFFSTAT =
  '\n package-lock.json | 12 ++++++\n package.json      |  1 +\n 2 files changed, 13 insertions(+)\n';
const req = (
  id: string,
  host: string,
  path: string,
  extra: Record<string, unknown> = {},
) =>
  JSON.stringify({
    t: 1,
    id,
    method: 'GET',
    host,
    path,
    status: 200,
    ...extra,
  });

const claudeTurn = (
  uses: { id: string; name: string; input: Record<string, unknown> }[],
  results: { tool_use_id: string; content: string; is_error?: boolean }[],
  text?: string,
) =>
  [
    {
      type: 'assistant',
      message: {
        content: [
          ...uses.map((u) => ({ type: 'tool_use', ...u })),
          ...(text ? [{ type: 'text', text }] : []),
        ],
      },
    },
    {
      type: 'user',
      message: {
        content: results.map((r) => ({
          type: 'tool_result',
          is_error: true,
          ...r,
        })),
      },
    },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');

const codexCmds = (
  items: { command: string; exit_code: number; aggregated_output?: string }[],
) =>
  items
    .map((item) =>
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'command_execution', aggregated_output: '', ...item },
      }),
    )
    .join('\n');

const REQUESTS = [
  req('1', 'registry.npmjs.org', '/@sentry%2fnextjs'),
  req('2', 'model-gateway.internal', '/v1/messages?beta=true', {
    method: 'POST',
  }),
  req('3', 'chatgpt.com', '/backend-api/codex/models'),
  req('4', 'sdmntprwestus.oaiusercontent.com', '/files/plugin.zip'),
  req('5', 'docs.sentry.io', '/platforms/javascript/guides/nextjs/?q=1'),
  req('6', 'docs.sentry.io', '/platforms/javascript/guides/nextjs/'),
  req('7', 'pypi.org', '/simple/sentry-sdk/'),
  req('10', 'platform.openai.com', '/docs/guides/error-codes'),
  req('11', 'api.openai.com', '/v1/models'),
  req('12', 'model-gateway.internal', '/status'),
].join('\n');
const STARTED = [
  REQUESTS,
  req('8', 'sentry.io', '/api/0/projects/'),
  req('9', 'model-gateway.internal', '/v1/messages?beta=true', {
    method: 'POST',
  }),
].join('\n');
const OUTSIDE = [
  'docs.sentry.io/platforms/javascript/guides/nextjs/',
  'platform.openai.com/docs/guides/error-codes',
  'model-gateway.internal/status',
];
const OUTSIDE_LINES = OUTSIDE.map((r) => `GET ${r} 200`);

const added = (transcript: string): RunArtifacts => ({
  'meta.json': '{"exitCode": 143, "wallSec": 117.4}',
  'earlystop.json':
    '{"reason":"install","triggerSec":55,"graceSec":60,"agentFound":true,"killed":true}',
  'package-json.txt': testPackageJson(',\n    "@sentry/nextjs": "^11.23.0"'),
  'manifests.txt': '',
  'baseline-manifests.txt': testPackageJson('').replace('./', ''),
  'diff.patch': DIFF,
  'diffstat.txt': DIFFSTAT,
  'transcript.jsonl': transcript,
  'requests.jsonl': REQUESTS,
  'requests-started.jsonl': STARTED,
});

const PASSED: BundleCheck = {
  source: 'default',
  commandDigest: hex64('d'),
  version: 'default-2',
  timeLimitSec: 300,
  baselineStatus: 'passed',
  customStatus: null,
  customBaselineStatus: null,
  customTimeLimitSec: null,
  status: 'passed',
  exitCode: 0,
  durationMs: 315,
  failureKind: null,
};
const CLAUDE_RUN = '2830ec6c-c4b6-46ca-8023-c0ef7b102a77';
const CODEX_RUN = '898e9b3f-8991-4074-8474-b180d2132d53';

const tmp = tempDirFixture('agentpicks-inspect-');
const outDir = () => tmp.path('agentpicks-runs');
const bundle = (
  runId: string,
  artifacts: RunArtifacts,
  { kind = 'claude_code', use }: { kind?: AgentKind; use?: BundleCheck } = {},
) =>
  writeTestBundle(outDir(), runId, artifacts, {
    kind,
    version: '2.1.335',
    model: 'claude-haiku-5-5',
    runnerVersion: '0.6.0',
    startedAt: '2026-12-03T13:22:02.645Z',
    wallSec: 185,
    use,
  });

const runCli = async (argv: string[]) => {
  const ctx = createCliContext({ cwd: tmp.dir(), splitLines: true });
  return { code: await main(argv, ctx), lines: ctx.lines, errors: ctx.errors };
};
const inspect = (...args: string[]) => runCli(['inspect', ...args]);
const inspectJson = async (...args: string[]) => {
  const res = await inspect(...args, '--json');
  expect(res.code).toBe(0);
  return JSON.parse(res.lines.join('\n')) as InspectedRun &
    Record<string, unknown>;
};

describe('agentpicks inspect', () => {
  it('renders Claude Code & Codex pages, --transcript, --diff, --requests, and --json', async () => {
    await bundle(CLAUDE_RUN, added(CLAUDE_CODE_TRANSCRIPT));
    const page = await inspect('2830');
    expect(page.code, page.errors.join('\n')).toBe(0);
    expect(page.lines).toEqual(
      expect.arrayContaining([
        `Run       ${CLAUDE_RUN}`,
        'Pick      sentry (@sentry/nextjs)',
        '          agent ran 1m57s, exit code 143, early-stopped (install)',
        ...OUTSIDE_LINES.map((r) => `  ${r}`),
        '  1 never finished. Run agentpicks inspect 2830ec6c --requests.',
        `Bundle    ${join(outDir(), CLAUDE_RUN)}`,
      ]),
    );

    const tx = (await inspect('2830', '--transcript')).lines;
    expect(tx).toHaveLength(6);
    expect(tx[1]).toMatch(/^\$ git status/);
    expect(tx[5]).toMatch(/^edit \S+$/);
    expect((await inspect('2830', '--diff')).lines).toEqual(
      DIFF.trimEnd().split('\n'),
    );
    expect((await inspect('2830', '--requests')).lines).toEqual([
      ...OUTSIDE_LINES,
      'GET sentry.io/api/0/projects/ (never finished)',
    ]);
    expect((await inspect('2830', '--diff', '--requests')).lines).toEqual([
      ...DIFF.trimEnd().split('\n'),
      '',
      ...OUTSIDE_LINES,
      'GET sentry.io/api/0/projects/ (never finished)',
    ]);

    const json = await inspectJson('2830');
    expect(json).toMatchObject({
      result: {
        runId: CLAUDE_RUN,
        agent: 'claude-code',
        status: 'picked',
        tool: '@sentry/nextjs',
        pick: 'sentry',
        intent: 'add',
        stack: 'nextjs',
        wallSec: 185,
      },
      prompt: 'Add error tracking to this app.',
      agentWallSec: 117.4,
      agentExitCode: 143,
      earlyStop: 'install',
      pickSeen: 'install',
      transcript: { format: 'claude-code' },
      requests: {
        finished: OUTSIDE,
        unfinished: ['sentry.io/api/0/projects/'],
        unread: null,
      },
      diff: DIFF,
    });
    expect(json.reasoning).toHaveLength(2);

    await bundle(CODEX_RUN, added(CODEX_TRANSCRIPT), {
      kind: 'codex',
      use: PASSED,
    });
    expect((await inspect('898e9b3f')).lines).toEqual(
      expect.arrayContaining([
        'Job       error-tracking, use request',
        'Check     passed in 315 ms',
      ]),
    );
    const codexTx = (await inspect('898e', '--transcript')).lines;
    expect(codexTx).toHaveLength(6);
    expect(codexTx[3]).toMatch(/^search site:docs\.sentry\.io/);
    expect(codexTx[5]).toBe('$ npm install @sentry/nextjs');
  });

  it('surfaces failed requests/commands, hides benign probes from Failures, and bounds long Codex errors', async () => {
    const command = 'curl -fsS https://cdn.example.com/bundle.js';
    const claudeTx = claudeTurn(
      [
        { id: 'curl', name: 'Bash', input: { command } },
        {
          id: 'edit',
          name: 'Edit',
          input: { file_path: '/work/app/example.js' },
        },
        { id: 'denied', name: 'Bash', input: { command: 'echo hello' } },
      ],
      [
        {
          tool_use_id: 'curl',
          content:
            'Exit code 22\ncurl: (22) The requested URL returned error: 502',
        },
        {
          tool_use_id: 'edit',
          content: 'String to replace not found in file.',
        },
        { tool_use_id: 'denied', content: 'Permission denied.' },
      ],
      'I will use the CDN.',
    );
    const log = [
      req('1', 'cdn.example.com', '', { method: 'CONNECT', status: 502 }),
      JSON.stringify({
        t: 2,
        id: '2',
        method: 'GET',
        host: 'cdn.example.com',
        path: '/bundle.js',
        error: 'TLS handshake failed',
      }),
      req('3', 'cdn.example.com', '/bundle.js'),
      req('4', 'registry.npmjs.org', '', { method: 'CONNECT', status: 502 }),
      req('5', 'api.openai.com', '', { method: 'CONNECT', status: 502 }),
    ].join('\n');
    await bundle(CLAUDE_RUN, {
      ...added(claudeTx),
      'requests.jsonl': log,
      'requests-started.jsonl': '',
    });
    const page = await inspect('2830');
    const at = page.lines.indexOf('Failures');
    expect(at).toBeLessThan(page.lines.indexOf('Request'));
    expect(page.lines.slice(at, at + 5)).toEqual([
      'Failures',
      '  CONNECT cdn.example.com 502 (failed)',
      '  GET cdn.example.com/bundle.js (failed: TLS handshake failed)',
      `  exit 22  ${command}`,
      '',
    ]);
    expect((await inspect('2830', '--transcript')).lines).toEqual([
      `$ ${command}`,
      '  exit 22',
      '  curl: (22) The requested URL returned error: 502',
      'edit example.js',
      '$ echo hello',
      'agent I will use the CDN.',
    ]);

    const probe = 'cat requirements.txt 2>/dev/null';
    const teardown =
      'node server.js & sleep 2; curl -s localhost:3000/; pkill -f server.js';
    await bundle(
      CLAUDE_RUN,
      added(
        claudeTurn(
          [
            { id: 'p', name: 'Bash', input: { command: probe } },
            { id: 't', name: 'Bash', input: { command: teardown } },
          ],
          [
            { tool_use_id: 'p', content: 'Exit code 1' },
            { tool_use_id: 't', content: 'Exit code 144\nok' },
          ],
        ),
      ),
    );
    const benignPage = await inspect('2830');
    expect(benignPage.lines).not.toContain('Failures');
    expect((await inspectJson('2830')).failures.commands).toEqual([
      { command: probe, exitCode: 1, output: [], benign: true },
      { command: teardown, exitCode: 144, output: ['ok'], benign: true },
    ]);

    const multiline = `cat > app/sentry.ts <<EOF\nimport * as Sentry from "@sentry/nextjs";\n${'x'.repeat(400)}\nEOF`;
    await bundle(
      CODEX_RUN,
      added(
        codexCmds([
          { command: 'false', exit_code: 1 },
          {
            command: 'broken',
            exit_code: 2,
            aggregated_output: `first\n${'x'.repeat(2_000)}\nthird\nfourth`,
          },
          { command: `/bin/bash -lc '${multiline}'`, exit_code: 0 },
        ]),
      ),
      { kind: 'codex' },
    );
    expect((await inspect('898e', '--transcript')).lines).toEqual([
      '$ false',
      '  exit 1',
      '$ broken',
      '  exit 2',
      '  first',
      expect.stringMatching(/^ {2}x{239}…$/),
      '  third',
      '  …',
      ...`$ ${multiline}`.split('\n'),
    ]);
  });

  it('orders Next hints for 5xx hosts and failed checks, and reports elapsed request times', async () => {
    const start = 1796304122.645;
    const finished = [
      req('1', 'browser.sentry-cdn.com', '', {
        t: start + 12.4,
        method: 'CONNECT',
        status: 502,
      }),
      req('1b', 'browser.sentry-cdn.com', '', {
        t: start + 14.9,
        method: 'CONNECT',
        status: 502,
      }),
      req('2', 'o0.ingest.sentry.io', '/api/1/envelope/?sentry_key=abc123', {
        t: start + 75.2,
        method: 'POST',
        status: 400,
      }),
      req('3', 'docs.sentry.io', '/platforms/node/', { t: start + 80 }),
    ].join('\n');
    const started = [
      finished,
      JSON.stringify({
        t: start + 81,
        id: '4',
        method: 'GET',
        host: 'sentry.io',
        path: '/api/0/projects/',
      }),
      JSON.stringify({
        t: start + 90,
        id: '5',
        method: 'GET',
        host: 'sentry.io',
        path: '/api/0/projects/',
      }),
    ].join('\n');
    await bundle(
      CODEX_RUN,
      {
        ...added(
          codexCmds([
            { command: 'cat requirements.txt 2>/dev/null', exit_code: 1 },
            { command: 'npm run build', exit_code: 1 },
          ]),
        ),
        'requests.jsonl': finished,
        'requests-started.jsonl': started,
      },
      {
        kind: 'codex',
        use: { ...PASSED, status: 'failed', exitCode: 1, failureKind: 'build' },
      },
    );
    const page = await inspect('898e');
    expect(
      page.lines.indexOf('Check     failed: the build failed.'),
    ).toBeLessThan(page.lines.indexOf('Failures'));
    const next = nextBlock(page.lines);
    expect(next).toEqual([
      expect.stringMatching(/exit code 1.*agentpicks inspect 898e9b3f --diff/),
      expect.stringMatching(/browser\.sentry-cdn\.com.*502.*--requests/),
    ]);
    expect((await inspect('898e', '--requests')).lines).toEqual([
      '+00:12, +00:14  CONNECT browser.sentry-cdn.com 502 (failed)',
      '+01:15  POST o0.ingest.sentry.io/api/1/envelope/ 400 (failed)',
      '+01:20  GET docs.sentry.io/platforms/node/ 200',
      '+01:21, +01:30  GET sentry.io/api/0/projects/ (never finished)',
    ]);
    const json = await inspectJson('898e');
    expect(json).toMatchObject({ checkExitCode: 1 });
    expect(json.next).toEqual(next.map((line) => line.slice(2)));
    expect(json.failures.requests).toHaveLength(3);
    expect(json.requestList).toHaveLength(6);

    await bundle(
      CLAUDE_RUN,
      {
        ...added(CLAUDE_CODE_TRANSCRIPT),
        'requests.jsonl': [
          req('1', 'docs.devtune.ai', '/x', { status: 503 }),
          req('2', 'api.example.com', '/x', { status: 500 }),
          req('4', 'docs.example.com', '/x', { status: 404 }),
        ].join('\n'),
        'requests-started.jsonl': '',
      },
      {
        use: {
          ...PASSED,
          status: 'failed',
          exitCode: null,
          failureKind: 'other',
        },
      },
    );
    const next2 = nextBlock((await inspect('2830')).lines);
    expect(next2.find((l) => l.includes('--requests'))).toMatch(
      /docs\.devtune\.ai.*1 other host.*503.*--requests/,
    );
    expect((await inspectJson('2830')).next).toEqual(
      next2.map((line) => line.slice(2)),
    );
    expect(next2.find((l) => l.includes('--diff'))).not.toContain('exit code');
  });

  it('groups failed outside requests into one Next command, counting distinct hosts beyond the first three', async () => {
    const failures = [
      req('1', 'docs.example.com', '/a', { status: 404 }),
      req('2', 'docs.example.com', '/b', { status: 404 }),
      req('3', 'cdn.example.com', '/', { status: null, error: 'DNS' }),
      req('4', 'api.openai.com', '/v1/models', { status: 502 }),
    ];
    await bundle(CLAUDE_RUN, {
      'requests.jsonl': failures.join('\n'),
      'requests-started.jsonl': req('6', 'unfinished.example.com', '/'),
    });
    const next = (await inspectJson('2830')).next;
    expect(next).toEqual([
      expect.stringContaining(
        'docs.example.com (404), cdn.example.com (connection failed). Run agentpicks inspect 2830ec6c --requests',
      ),
    ]);
    expect(nextBlock((await inspect('2830')).lines)).toEqual([`  ${next[0]}`]);

    await bundle(
      CLAUDE_RUN,
      {
        'requests.jsonl': [
          ...failures,
          req('7', 'docs.example.com', '/c', { status: 403 }),
          ...['a', 'b', 'c', 'c'].map((host, i) =>
            req(String(i + 8), host + '.example.com', '/', { status: 429 }),
          ),
        ].join('\n'),
      },
      { use: { ...PASSED, status: 'check_edited' } },
    );
    expect((await inspectJson('2830')).next).toEqual([
      expect.stringContaining('agentpicks inspect 2830ec6c --diff'),
      expect.stringContaining(
        'docs.example.com (404, 403), cdn.example.com (connection failed), a.example.com (429) and 2 more.',
      ),
    ]);
  });

  it('names the check files an agent edited in Next by what the check ran, and gives --json the same lines', async () => {
    const edited = (
      source: BundleCheck['source'],
      editedFiles?: string[],
      version = PASSED.version,
    ) =>
      bundle(CLAUDE_RUN, added(CLAUDE_CODE_TRANSCRIPT), {
        use: {
          ...PASSED,
          source,
          version,
          status: 'check_edited',
          ...(editedFiles ? { editedFiles } : {}),
        },
      });
    // The edited-check line's sentences, after checking --json gives the page's Next lines.
    const sentences = async () => {
      const lines = nextBlock((await inspect('2830')).lines).map((line) =>
        line.slice(2),
      );
      expect((await inspectJson('2830')).next).toEqual(lines);
      return lines[0]!.split('. ');
    };
    const naming = (all: string[], key: string) =>
      all.filter((sentence) => sentence.includes(key)).join(' ');

    await edited('custom', ['test/smoke.js']);
    let said = await sentences();
    expect(naming(said, 'check.files')).toContain('test/smoke.js');
    expect(naming(said, 'check.default')).toBe('');

    // The test app's own Next.js check depends on next.config.ts, not on test/smoke.js.
    await edited('both', ['test/smoke.js', 'next.config.ts']);
    said = await sentences();
    expect(naming(said, 'check.default')).toContain('next.config.ts');
    expect(naming(said, 'check.default')).not.toContain('test/smoke.js');
    expect(naming(said, 'check.files')).toContain('test/smoke.js');

    // The own check reads only package.json's build scripts, so an install that edits it may need only check.files.
    await edited('both', ['package.json']);
    said = await sentences();
    expect(said.join('. ')).toContain('scripts.build');
    expect(naming(said, 'check.files')).toContain('package.json');

    // A check version this runner doesn't know can't say which file the default check depends on.
    await edited('both', ['test/smoke.js'], 'default-1');
    said = await sentences();
    expect(naming(said, 'check.files')).toContain('check.files');
    expect(naming(said, 'check.default')).toContain('check.default');
    expect(said[0]).toContain('test/smoke.js');

    await edited('default', ['next.config.ts']);
    said = await sentences();
    expect(said[0]).toContain('next.config.ts');
    expect(naming(said, 'check.default')).toContain('check.default');
    expect(naming(said, 'check.files')).toBe('');

    await edited('default');
    expect((await sentences()).join('. ')).toContain(
      'agentpicks inspect 2830ec6c --diff',
    );

    await bundle(CLAUDE_RUN, {
      ...added(CLAUDE_CODE_TRANSCRIPT),
      'requests.jsonl': '',
      'requests-started.jsonl': '',
    });
    expect((await inspect('2830')).lines).not.toContain('Next');
    expect((await inspectJson('2830')).next).toEqual([]);
  });

  it('groups Google Fonts, tracks method/status pairings, caps page at 10 lines, and counts unfinished by id', async () => {
    await bundle(CLAUDE_RUN, {
      ...added(CLAUDE_CODE_TRANSCRIPT),
      'requests.jsonl': [
        req('1', 'fonts.googleapis.com', '/css2?family=Geist'),
        req('2', 'fonts.gstatic.com', '/geist.woff2'),
        req('3', 'fonts.gstatic.com', '/geist-mono.woff2'),
        req('4', 'fonts.gstatic.com', '/unavailable.woff2', { status: 502 }),
      ].join('\n'),
      'requests-started.jsonl': '',
    });
    expect((await inspect('2830', '--requests')).lines).toEqual([
      'Google Fonts (3 requests)',
      'GET fonts.gstatic.com/unavailable.woff2 502 (failed)',
    ]);

    const finished = [
      req('1', 'cdn.example.com', '/a.zip', { status: 307 }),
      req('2', 'cdn.example.com', '/a.zip?x=1'),
      req('3', 'cdn.example.com', '/a.zip', { method: 'HEAD' }),
      JSON.stringify({
        t: 1,
        id: '4',
        host: 'bare.example.com',
        path: '/bare',
      }),
    ].join('\n');
    const started = [
      finished,
      JSON.stringify({
        t: 1,
        id: '5',
        method: 'POST',
        host: 'api.example.com',
        path: '/upload',
      }),
      JSON.stringify({
        t: 1,
        id: '6',
        method: 'POST',
        host: 'cdn.example.com',
        path: '/a.zip',
      }),
    ].join('\n');
    await bundle(CLAUDE_RUN, {
      ...added(CLAUDE_CODE_TRANSCRIPT),
      'requests.jsonl': finished,
      'requests-started.jsonl': started,
    });
    expect((await inspect('2830', '--requests')).lines).toEqual([
      'GET cdn.example.com/a.zip 307',
      'GET cdn.example.com/a.zip 200',
      'HEAD cdn.example.com/a.zip 200',
      'bare.example.com/bare',
      'POST api.example.com/upload (never finished)',
      'POST cdn.example.com/a.zip (never finished)',
    ]);
    expect((await inspectJson('2830')).requests).toEqual({
      finished: ['cdn.example.com/a.zip', 'bare.example.com/bare'],
      unfinished: ['api.example.com/upload', 'cdn.example.com/a.zip'],
      unread: null,
    });

    const eleven = [
      ...Array.from({ length: 10 }, (_, i) =>
        req(String(i), 'docs.example.com', `/page-${i}`),
      ),
      req('a', 'docs.example.com', '/page-0', { status: 404 }),
    ].join('\n');
    await bundle(CLAUDE_RUN, {
      ...added(CLAUDE_CODE_TRANSCRIPT),
      'requests.jsonl': eleven,
      'requests-started.jsonl': eleven,
    });
    expect((await inspect('2830')).lines).toContain(
      '  1 more. Run agentpicks inspect 2830ec6c --requests.',
    );

    await bundle(CLAUDE_RUN, {
      ...added(CLAUDE_CODE_TRANSCRIPT),
      'requests-started.jsonl': [
        REQUESTS,
        req('8', 'sentry.io', '/api/0/projects/'),
        req('13', 'sentry.io', '/api/0/projects/'),
      ].join('\n'),
    });
    expect((await inspect('2830')).lines).toContain(
      '  2 never finished. Run agentpicks inspect 2830ec6c --requests.',
    );
    expect((await inspectJson('2830')).requests.unfinished).toEqual([
      'sentry.io/api/0/projects/',
    ]);
  });

  it.each([
    [
      '{"reason":"install","triggerSec":20,"graceSec":60}',
      0,
      'finished; pick seen (install)',
      null,
    ],
    [
      '{"reason":"code","triggerSec":20,"graceSec":60}',
      1,
      'pick seen (code)',
      null,
    ],
    [
      '{"reason":"install","triggerSec":20,"graceSec":60,"agentFound":false,"killed":false}',
      0,
      'finished; pick seen (install)',
      null,
    ],
    [
      '{"reason":"install","triggerSec":20,"graceSec":60,"stopping":true}',
      143,
      'early-stopped (install)',
      'install',
    ],
  ])(
    'reads earlystop %s with exit %i as %s',
    async (record, exitCode, label, earlyStop) => {
      await bundle(CLAUDE_RUN, {
        ...added(CLAUDE_CODE_TRANSCRIPT),
        'meta.json': `{"exitCode": ${exitCode}, "wallSec": 117.4}`,
        'earlystop.json': record,
      });
      expect((await inspect('2830')).lines).toContain(
        `          agent ran 1m57s, exit code ${exitCode}, ${label}`,
      );
      expect(await inspectJson('2830')).toMatchObject({
        earlyStop,
        pickSeen: JSON.parse(record).reason,
      });
    },
  );

  it('reports unreadable/missing transcripts, artifacts, diffs, TLS failures, and malformed request logs', async () => {
    await bundle(
      CLAUDE_RUN,
      {
        ...added('{"event":"step"}\nnot json\n'),
        'requests.jsonl': '',
        'requests-started.jsonl': '',
      },
      { kind: 'opencode' },
    );
    expect((await inspect('2830')).lines.join('\n')).toContain(
      'Unmeasured: transcript.jsonl',
    );
    expect((await inspect('2830', '--requests')).lines[0]).toContain(
      'No requests',
    );

    await bundle(CLAUDE_RUN, {
      'meta.json': '{"exitCode": 0, "wallSec": 30}',
      'transcript.jsonl': CLAUDE_CODE_TRANSCRIPT,
    });
    const missing = (await inspect('2830')).lines.join('\n');
    expect(missing).toContain('dependency manifests are missing');
    expect(missing).toContain('no requests.jsonl');
    expect((await inspect('2830', '--diff')).lines[0]).toContain(
      'no diff.patch',
    );

    await bundle(CLAUDE_RUN, {
      ...added(CLAUDE_CODE_TRANSCRIPT),
      'diffstat.txt': '',
      'diff.patch': '',
    });
    expect((await inspect('2830')).lines).toContain('  No files changed.');

    await bundle(CODEX_RUN, {
      ...added(CODEX_TRANSCRIPT),
      'diff-truncated.txt': '512000\n',
    });
    expect((await inspect('898e')).lines.join('\n')).toContain(
      'Diff truncated',
    );
    expect((await inspect('898e', '--diff')).lines.at(-1)).toContain(
      'Diff truncated',
    );

    await bundle(CLAUDE_RUN, {
      ...added(CLAUDE_CODE_TRANSCRIPT),
      'requests.jsonl': `${REQUESTS}\n${JSON.stringify({ t: 1, tls_failed_client: 'pinned.example.com', error: 'cert rejected' })}`,
    });
    expect((await inspectJson('2830')).requests.unread).toBeNull();

    const startedUnread =
      "1 line of requests-started.jsonl doesn't read as a request, so the list may miss requests.";
    const finishedUnread =
      "1 line of requests.jsonl doesn't read as a request, so the list may miss requests.";
    const startedUnmeasured =
      'GET sentry.io/api/0/projects/ (started, finish Unmeasured)';
    for (const [patch, reason, lastLine] of [
      [
        { 'requests-started.jsonl': undefined },
        'the bundle has no requests-started.jsonl.',
        null,
      ],
      [
        { 'requests-started.jsonl': `${STARTED}\n{"t": 1, "id": "13", "hos` },
        startedUnread,
        null,
      ],
      [
        { 'requests.jsonl': `${REQUESTS}\n{"t": 1, "id": "8", "hos` },
        finishedUnread,
        startedUnmeasured,
      ],
      [
        { 'requests.jsonl': '', 'requests-started.jsonl': '{}' },
        startedUnread,
        null,
      ],
      [
        {
          'requests.jsonl': JSON.stringify({
            t: 1,
            method: 'GET',
            host: 'sentry.io',
            path: '/api/0/projects/',
            status: 200,
          }),
          'requests-started.jsonl': req('8', 'sentry.io', '/api/0/projects/'),
        },
        finishedUnread,
        startedUnmeasured,
      ],
      [
        {
          'requests.jsonl': '',
          'requests-started.jsonl': '{"tls_failed_client":null}',
        },
        startedUnread,
        null,
      ],
      [
        {
          'requests.jsonl': '{"tls_failed_client":false}',
          'requests-started.jsonl': req('8', 'sentry.io', '/api/0/projects/'),
        },
        finishedUnread,
        startedUnmeasured,
      ],
    ] as [
      Partial<Record<keyof RunArtifacts, string | undefined>>,
      string,
      string | null,
    ][]) {
      const arts: RunArtifacts = { ...added(CLAUDE_CODE_TRANSCRIPT) };
      for (const [k, v] of Object.entries(patch) as [
        keyof RunArtifacts,
        string | undefined,
      ][])
        if (v === undefined) delete arts[k];
        else arts[k] = v;
      await bundle(CLAUDE_RUN, arts);
      expect((await inspectJson('2830')).requests.unread).toBe(reason);
      const reqs = await inspect('2830', '--requests');
      expect(reqs.lines[0]).toBe(`Unmeasured: ${reason}`);
      if (lastLine) expect(reqs.lines.at(-1)).toBe(lastLine);
    }
  });

  it('warns on truncated started log, quotes paths with spaces, guards symlinks, and refuses bad prefixes/flags', async () => {
    await bundle(CLAUDE_RUN, added(CLAUDE_CODE_TRANSCRIPT));
    const manifestPath = join(outDir(), CLAUDE_RUN, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      artifacts: { name: string; bytes: number; truncation?: unknown }[];
    };
    for (const a of manifest.artifacts)
      if (a.name === 'requests-started.jsonl')
        a.truncation = { originalBytes: a.bytes * 2, keptBytes: a.bytes };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect((await inspectJson('2830')).requests.unread).toContain(
      'cut short at its size limit',
    );

    const linked = join(outDir(), 'other');
    mkdirSync(linked);
    symlinkSync(manifestPath, join(linked, 'manifest.json'));
    expect((await inspect('2830')).code).toBe(0);
    expect((await inspect('other')).code).toBe(1);

    renameSync(join(outDir(), CLAUDE_RUN), join(outDir(), 'first-try'));
    renameSync(outDir(), tmp.path('my runs'));
    expect((await inspect('2830', 'my runs')).lines.at(-1)).toContain(
      "2830ec6c 'my runs'",
    );

    renameSync(tmp.path('my runs'), outDir());
    const elsewhere = tmp.path('elsewhere');
    renameSync(join(outDir(), 'first-try', 'artifacts'), elsewhere);
    symlinkSync(elsewhere, join(outDir(), 'first-try', 'artifacts'));
    expect((await inspect('2830')).code).toBe(1);
    expect(
      JSON.parse((await runCli(['results', '--json'])).lines.join('\n')),
    ).toEqual([expect.objectContaining({ status: 'unmeasured', job: null })]);

    await bundle(CODEX_RUN, added(CODEX_TRANSCRIPT), { kind: 'codex' });
    await bundle(
      '8df4d7eb-b18a-40d4-8d89-4ab92e25bece',
      added(CLAUDE_CODE_TRANSCRIPT),
    );
    const ambig = await inspect('8');
    expect(ambig.code).toBe(1);
    expect(ambig.errors.join('\n')).toContain(CODEX_RUN);
    for (const args of [
      ['ffff', 'agentpicks-runs'],
      [],
      ['898e', '--json', '--diff'],
      ['898e', '--full'],
    ]) {
      expect((await inspect(...args)).code).toBe(1);
    }
  });
});
