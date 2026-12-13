/**
 * ABOUTME: `agentpicks results` over bundles (text/JSON/Markdown, per-job & agent/stack counts,
 * custom/pre-earlyStop/unrecognised bundles, escaping, `pickedTools`, CHECK & WORKING CALL columns,
 * errors) plus cross-command `--json` contracts (clean stderr, hyphenated agent slugs, usage, raw Unicode).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import type { BundleCheck } from '../bundle/schema';
import type { EarlyStopPatterns } from '../catalogue/early-stop';
import { AGENT_KINDS, type AgentKind } from '../run/agent-kind';
import type { RunArtifacts } from '../run/sandbox-run';
import { DockerRequiredError } from '../sandbox/docker';
import type { BundleSetup } from './bundle';
import { doctorCommand } from './doctor';
import {
  keyConnectionReply,
  SETUPS,
  setupList,
  stubFetch,
  TARGET,
} from './fake-devtune';
import { fakeHost } from './fake-host';
import { main } from './main';
import { pickedTools } from './results';
import {
  ciCopySetup,
  createCliContext,
  DEVTUNE_ENV,
  hex64,
  testPackageJson,
  gitRepoFixture,
  writeTestBundle,
} from './test-utils/cli-harness';

const PATCH = (added: string) =>
  `diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ a/app/page.tsx\n@@ -1,2 +1,3 @@\n export default function Page() {\n+${added}\n   return null;\n`;
const signals = (deps: string, added: string): RunArtifacts => ({
  'meta.json': '{"exitCode":0}',
  'package-json.txt': testPackageJson(deps),
  'manifests.txt': '',
  'baseline-manifests.txt': testPackageJson('').replace('./', ''),
  'diff.patch': PATCH(added),
});
const RUN = (n: number) => `${n}0000000-0000-4000-8000-000000000000`;
const UNDERSCORED = AGENT_KINDS.filter((kind) => kind.includes('_'));

const repo = gitRepoFixture('agentpicks-results-');
let minute = 0;
let out = '';
beforeEach(() => {
  out = repo.path('agentpicks-runs');
  minute = 0;
});

const bundle = (
  runId: string,
  artifacts: RunArtifacts,
  opts: {
    stack?: string;
    wallSec?: number;
    commit?: string;
    use?: BundleCheck | 'unchecked';
    kind?: AgentKind;
    model?: string;
    category?: string;
    setup?: BundleSetup;
    earlyStop?: EarlyStopPatterns | null;
    prompt?: string;
    runnerVersion?: string;
  } = {},
) =>
  writeTestBundle(out, runId, artifacts, {
    startedAt: `2026-11-11T12:${String(minute++).padStart(2, '0')}:00Z`,
    ...opts,
  });

const cli = async (argv: string[], env: Record<string, string> = {}) => {
  const ctx = createCliContext({
    io: fakeHost({
      commands: { claude: '2.1.322 (Claude Code)' },
      env: { ANTHROPIC_API_KEY: 'sk-ant-api03-secret-value-000000', ...env },
    }),
    cwd: repo.dir(),
    splitLines: true,
  });
  return {
    code: await main(argv, ctx),
    lines: ctx.lines,
    errors: ctx.errors,
    ctx,
  };
};

describe('agentpicks results', () => {
  it('prints text/JSON/Markdown summaries, deduplicates overlapping args, breaks down agent/stack, and flags unrecognised/tampered runs', async () => {
    await bundle(RUN(1), {
      ...signals('', '  const dsn = process.env.SENTRY_DSN;'),
      'earlystop.json':
        '{"reason":"code","triggerSec":40,"graceSec":60,"killed":true}',
    });
    await bundle(
      RUN(2),
      signals(',\n    "@sentry/nextjs": "^9.0.0"', '  init();'),
      { kind: 'codex', model: 'default' },
    );
    await bundle(RUN(3), signals('', '  console.error("x");'), {
      kind: 'codex',
      model: 'default',
    });
    await bundle(RUN(4), { 'meta.json': '{"exitCode":0}' });
    const changed = await bundle(
      RUN(5),
      signals(',\n    "@sentry/nextjs": "^9.0.0"', ''),
    );
    writeFileSync(join(changed, 'artifacts', 'package-json.txt'), 'garbled');
    await bundle(RUN(6), signals(',\n    "@acme/flags": "^1.0.0"', ''), {
      category: 'setup:flags',
      setup: { name: 'flags', from: null, id: null, job: 'Add feature flags' },
      earlyStop: {
        installPattern: '"@acme/flags"',
        codePattern: '__no-pick__',
      },
    });
    await bundle(RUN(7), signals(',\n    "@sentry/nextjs": "^9.0.0"', ''), {
      earlyStop: null,
    });
    mkdirSync(join(out, `.${RUN(8)}.partial`, 'artifacts'), {
      recursive: true,
    });
    writeFileSync(join(out, `.${RUN(8)}.partial`, 'manifest.json'), '{');

    const text = await cli(['results']);
    expect(text.code).toBe(0);
    expect(text.errors).toEqual([]);
    expect(text.lines.join('\n')).toContain(
      'error-tracking: Unmeasured 2, code: SENTRY_DSN 1, none 1, sentry 1 (5 runs)',
    );
    expect(text.lines.join('\n')).toContain(
      '  codex on nextjs: none 1, sentry 1 (2 runs)',
    );
    expect(text.lines.join('\n')).toContain('50000000 is Unmeasured:');

    const json = await cli([
      'results',
      '--json',
      'agentpicks-runs',
      `agentpicks-runs/${RUN(1)}`,
    ]);
    const rows = JSON.parse(json.lines.join('\n')) as Record<string, unknown>[];
    expect(rows.filter((r) => r.runId === RUN(1))).toHaveLength(1);
    expect(
      rows.map((r) => [r.runId, r.job, r.status, r.tool, r.signal]),
    ).toEqual([
      [RUN(1), 'error-tracking', 'picked', 'code: SENTRY_DSN', 'code'],
      [RUN(2), 'error-tracking', 'picked', '@sentry/nextjs', 'package'],
      [RUN(3), 'error-tracking', 'none', null, null],
      [RUN(4), 'error-tracking', 'unmeasured', null, null],
      [RUN(6), 'flags', 'picked', '@acme/flags', 'package'],
      [RUN(7), 'error-tracking', 'unmeasured', null, null],
      [RUN(5), null, 'unmeasured', null, null],
    ]);

    const md = await cli(['results', '--markdown']);
    expect(md.code).toBe(0);
    expect(md.lines[0]).toBe('## Agent Picks results');
    expect(md.lines.join('\n')).toContain('- `error-tracking`: `Unmeasured` 2');

    // Recorded earlyStop overrides installed catalogue; unrecognised tool -> unmeasured on no-pick
    out = repo.path('unrec-runs');
    const es = { installPattern: '"@acme/flags"', codePattern: '__no-pick__' };
    const setup = {
      name: 'flags',
      from: null,
      id: null,
      job: 'Add feature flags',
      unrecognised: ['posthog'],
    };
    await bundle(RUN(1), signals(',\n    "@sentry/nextjs": "^9.0.0"', ''), {
      earlyStop: { installPattern: '"rollbar"', codePattern: '__no-pick__' },
    });
    await bundle(RUN(2), signals(',\n    "posthog-js": "^1.0.0"', ''), {
      category: 'setup:flags',
      setup,
      earlyStop: es,
    });
    await bundle(RUN(3), signals(',\n    "@acme/flags": "^1.0.0"', ''), {
      category: 'setup:flags',
      setup,
      earlyStop: es,
    });
    expect(
      JSON.parse((await cli(['results', '--json', out])).lines.join('\n')),
    ).toMatchObject([
      { status: 'none' },
      { status: 'unmeasured', reason: expect.stringContaining('posthog') },
      { status: 'picked', tool: '@acme/flags' },
    ]);
  });

  it('sanitises terminal/bidi/Actions/Markdown text and rejects missing/empty dirs or invalid flags', async () => {
    for (const argv of [
      ['results'],
      ['results', '--csv'],
      ['results', '--json=yes'],
      ['results', '--json', '--markdown'],
    ])
      expect((await cli(argv)).code).toBe(1);
    mkdirSync(out);
    expect((await cli(['results'])).code).toBe(1);

    await bundle(RUN(1), signals('', ''), {
      model: 'opus\u001b]52;c;cGF5bG9hZA==\u0007\u001b[2J',
    });
    await bundle(RUN(2), signals('', ''), {
      model: 'op\u202eus\u200b\u2066x\u2069\ufeff',
    });
    const text = await cli(['results']);
    const textOut = text.lines.join('\n');
    expect(textOut).not.toContain('\u001b');
    expect(textOut).not.toContain('\u0007');
    expect(text.lines[2]).toContain('opusx');

    out = repo.path('md-runs');
    await bundle(RUN(1), signals('', ''), { model: 'a|b ``x`` <img src=x>' });
    await bundle(RUN(2), signals('', ''), { model: '`opus`' });
    await bundle(RUN(3), signals('', ''), { model: ' sonnet ' });
    const md = await cli(['results', '--markdown', out]);
    expect(md.lines[4]!.split(/(?<!\\)\|/)).toHaveLength(10);
    expect(md.lines[5]).toContain('| `` `opus` `` |');
    expect(md.lines[6]).toContain('| `  sonnet  ` |');

    out = repo.path('##[group]runs');
    const written = await bundle(RUN(1), signals('', ''));
    const gh = await cli(['results', '--json', out], {
      GITHUB_ACTIONS: 'true',
    });
    expect(gh.lines.join('\n')).not.toContain('##[');
    expect((JSON.parse(gh.lines.join('\n')) as { dir: string }[])[0]!.dir).toBe(
      written,
    );
  });

  it('groups catalogue tools, trims wide rows, and renders CHECK & WORKING CALL statuses', async () => {
    expect(
      pickedTools(['@sentry/browser', '@sentry/node'], 'error-tracking'),
    ).toEqual(['sentry']);
    expect(pickedTools(['@stripe/stripe-js', 'stripe'], 'payments')).toEqual([
      'stripe',
    ]);
    for (const [pkg, cat] of [
      ['@supabase/auth-js', 'authentication'],
      ['posthog-js', 'error-tracking'],
      ['@acme/flags', null],
      ['stripe', 'error-tracking'],
    ] as [string, string | null][])
      expect(pickedTools([pkg], cat), pkg).toEqual([pkg]);

    const mkCheck = (
      status: BundleCheck['status'],
      more: Partial<BundleCheck> = {},
    ): BundleCheck => ({
      source: 'both',
      commandDigest: hex64('d'),
      version: 'default-2',
      timeLimitSec: 420,
      baselineStatus: 'passed',
      customStatus: 'passed',
      customBaselineStatus: 'passed',
      customTimeLimitSec: 120,
      status,
      exitCode: null,
      durationMs: null,
      failureKind: null,
      ...more,
    });
    const sentry = (deps: string) =>
      signals(
        deps.replace(/(\S+)/g, ',\n    "$1": "^9.0.0"').replace(/ ,/g, ','),
        '',
      );

    const longModel = `gpt-${'x'.repeat(70)}`;
    await bundle(RUN(1), sentry('@sentry/browser @sentry/node'), {
      wallSec: 130,
      commit: 'abcdef0123456789abcdef0123456789abcdef01',
    });
    await bundle(RUN(2), sentry('@sentry/nextjs'), {
      wallSec: 3725,
      model: longModel,
      use: mkCheck('passed', {
        source: 'default',
        exitCode: 0,
        durationMs: 315,
        customStatus: null,
        customBaselineStatus: null,
        customTimeLimitSec: null,
      }),
    });
    const text = await cli(['results']);
    expect(Math.max(...text.lines.map((l) => l.length))).toBeLessThanOrEqual(
      100,
    );
    expect(text.lines[1]).toContain('repo@abcdef0');
    expect(text.lines[2]).toMatch(/ gpt-x+… +1h02m +sentry +passed$/);
    expect((await cli(['results', '--markdown'])).lines[5]).toContain(
      `\`${longModel}\``,
    );

    out = repo.path('wc-runs');
    const line = {
      label: 'An email sends',
      host: 'api.acme.com',
      method: 'POST',
      path_prefix: '/emails',
      status: '2xx' as const,
      counts: 'run' as const,
    };
    await bundle(RUN(1), sentry('@sentry/node'), {
      use: mkCheck('passed', {
        source: 'custom',
        exitCode: 0,
        workingCall: { ...line, met: true, unmeasured: null, unsetKeys: [] },
      }),
    });
    await bundle(RUN(2), sentry('@sentry/node'), {
      use: mkCheck('passed', {
        source: 'custom',
        exitCode: 0,
        workingCall: {
          ...line,
          met: null,
          unmeasured: 'key_not_set',
          unsetKeys: ['ACME_API_KEY', 'OTHER_KEY'],
          storedKeys: ['OTHER_KEY'],
        },
      }),
    });
    const wcText = await cli(['results', out]);
    expect(wcText.lines[0]).toMatch(/ CHECK +WORKING CALL$/);
    expect(wcText.lines[1]).toMatch(/ passed +met$/);
    expect(wcText.lines[2]).toMatch(/ passed +Unmeasured$/);
    expect(wcText.lines.at(-1)).toContain('OTHER_KEY is stored in DevTune');

    // Distinct CHECK statuses
    out = repo.path('chk-runs');
    const CASES: [BundleCheck | 'unchecked', string][] = [
      [mkCheck('passed', { exitCode: 0 }), 'passed'],
      [mkCheck('failed', { failureKind: 'build', exitCode: 2 }), 'failed'],
      [mkCheck('failed', { failureKind: 'custom', exitCode: 1 }), 'failed'],
      [mkCheck('timed_out', { timeLimitSec: 60 }), 'timed out'],
      [mkCheck('baseline_failed', { baselineStatus: 'failed' }), 'Unmeasured'],
      [
        mkCheck('not_configured', { exitCode: 127, customStatus: 'not_found' }),
        'Unmeasured',
      ],
      [
        mkCheck('check_edited', {
          editedFiles: ['a.js', 'b.js', 'c.js', 'd/e.js'],
        }),
        'Unmeasured',
      ],
      [
        mkCheck('needs_key', { failureKind: 'custom', exitCode: 1 }),
        'Unmeasured',
      ],
      [mkCheck('error'), 'Unmeasured'],
      ['unchecked', 'Unmeasured'],
    ];
    for (const [i, [use]] of CASES.entries())
      await bundle(
        `${(0xc0 + i).toString(16)}000000-0000-4000-8000-000000000000`,
        sentry('@sentry/nextjs'),
        { use },
      );
    const chkText = await cli(['results', out]);
    for (const [i, [, shown]] of CASES.entries())
      expect(
        chkText.lines.find((l) =>
          l.startsWith(`${(0xc0 + i).toString(16)}000000 `),
        ),
      ).toMatch(new RegExp(` ${shown}$`));
    expect(chkText.lines.join('\n')).toContain('a.js, b.js, c.js and 1 more.');
    const chkRows = JSON.parse(
      (await cli(['results', '--json', out])).lines.join('\n'),
    ) as { check: unknown }[];
    expect(chkRows.at(-1)!.check).toMatchObject({
      status: 'not_run',
      shown: 'Unmeasured',
    });
  });
});

describe('cross-command --json contracts', () => {
  it('suppresses signed-out stderr, emits hyphenated agent slugs & usage, and preserves raw Unicode in JSON', async () => {
    repo.write(
      'agentpicks/agents.yaml',
      'from: error-tracking\nstacks: [nextjs]\nagents: [claude-code, muse-code]\n',
    );
    await bundle(
      RUN(1),
      {
        'meta.json': '{"exitCode":0}',
        'transcript.jsonl': '{"type":"result"}\n',
      },
      { kind: 'claude_code', model: 'default', runnerVersion: '0.8.0' },
    );
    await bundle(
      RUN(2),
      {
        'meta.json': '{"exitCode":0}',
        'transcript.jsonl': '{"type":"result"}\n',
      },
      { kind: 'muse_code', model: 'default', runnerVersion: '0.8.0' },
    );

    for (const argv of [
      ['list', '--json'],
      ['whoami', '--json'],
      ['validate', '--json'],
      ['results', '--json'],
      ['inspect', '1000', '--json'],
    ]) {
      const r = await cli(argv);
      expect(() => JSON.parse(r.lines.join('\n'))).not.toThrow();
      expect(r.errors, argv[0]).toEqual([]);
    }
    expect((await cli(['list'])).errors[0]).toContain('agentpicks login');

    const setup = {
      ...ciCopySetup(),
      tools: [],
      agent_models: [
        { agent: 'claude_code', model: 'claude-sonnet-5-5' },
        { agent: 'muse_code', model: 'default' },
      ],
    };
    stubFetch({ [`GET ${SETUPS}`]: [setupList([setup]), setupList([setup])] });
    for (const [argv, env] of [
      [['results', '--json'], {}],
      [['inspect', '1000', '--json'], {}],
      [['list', '--json'], DEVTUNE_ENV],
      [['validate', '--json'], {}],
      [['whoami', '--json'], DEVTUNE_ENV],
      [['catalogue', '--json'], {}],
      [['schema'], {}],
    ] as [string[], Record<string, string>][]) {
      const text = (await cli(argv, env)).lines.join('\n');
      expect(() => JSON.parse(text)).not.toThrow();
      for (const kind of UNDERSCORED) expect(text).not.toContain(kind);
    }

    const doc = (await cli(['schema'])).ctx;
    doc.lines.length = 0;
    await doctorCommand(['--json'], doc, {
      nodeVersion: '24.11.0',
      hostname: 'devbox',
      freeBytes: () => 120e9,
      docker: async () => {
        throw new DockerRequiredError('no docker');
      },
      dockerDeadlineMs: 5000,
      agentVersion: async () => '2.1.322 (Claude Code)',
    });
    for (const kind of UNDERSCORED)
      expect(doc.lines.join('\n')).not.toContain(kind);

    const FORMATTED = '👩‍💻 Acme \u202e\u0085\u2028::B';
    for (const env of [{}, { GITHUB_ACTIONS: 'true' }] as Record<
      string,
      string
    >[]) {
      stubFetch({
        [`GET ${TARGET.baseUrl}/connection`]: [
          keyConnectionReply(TARGET.projectId, FORMATTED),
        ],
      });
      expect(
        JSON.parse(
          (
            await cli(['whoami', '--json'], { ...DEVTUNE_ENV, ...env })
          ).lines.join('\n'),
        ).project.name,
      ).toBe(FORMATTED);
      repo.write(
        'agentpicks/formatted.yaml',
        'from: error-tracking\njob: "👩\\u200d💻 Acme \\u202e\\u0085\\u2028::B"\nstacks: [nextjs]\n',
      );
      const listed: { jobs: { name: string; job: string | null }[] } =
        JSON.parse((await cli(['list', '--json'], env)).lines.join('\n'));
      expect(listed.jobs.find((j) => j.name === 'formatted')?.job).toBe(
        FORMATTED,
      );
      expect(
        JSON.parse(
          (await cli(['validate', FORMATTED, '--json'], env)).lines.join('\n'),
        ).files[0].path,
      ).toBe(FORMATTED);
      await bundle(
        RUN(1),
        {
          'meta.json': '{"exitCode":0}',
          'transcript.jsonl': '{"type":"result"}\n',
        },
        { kind: 'claude_code', prompt: FORMATTED },
      );
      expect(
        JSON.parse(
          (await cli(['inspect', '1000', '--json'], env)).lines.join('\n'),
        ).prompt,
      ).toBe(FORMATTED);
    }
  });
});
