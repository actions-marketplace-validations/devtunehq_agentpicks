/**
 * ABOUTME: Drives `agentpicks init` against fixture repositories and a fake host: detection, `--yes`,
 * interactive wizard, DevTune drafting/fallback/control-char stripping, flag validation and refusals,
 * shell-replayable closing commands, typed ranges, invoking-install hints, and `agentpicks catalogue`.
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';

import { CATEGORY_REQUESTS } from '../catalogue/categories';
import { CATEGORY_TOOLS } from '../catalogue/category-tools.generated';
import {
  activeEnvironments,
  setupEnvironments,
} from '../catalogue/environments';
import { readSetupFile } from '../setup/files';
import { NEVER_PATTERN, resolveSetup } from '../setup/resolve';
import {
  CUSTOM_CHECK_COMMAND_MAX,
  SETUP_MAX_COMPETITORS,
} from '../setup/rules';
import type { SetupFile } from '../setup/schema';
import { templateContent, templateOthers } from '../setup/template';
import { categoryPlan, parseRunArgs, setupPlan, type RunPlan } from './args';
import { refused, stubFetch, TARGET } from './fake-devtune';
import { fakeHost } from './fake-host';
import { detectRepository } from './init-detect';
import { initFixture, MACHINE } from './init-test-fixture';
import { main } from './main';
import { SCHEMA_LINE } from './setup-write';
import { signedInHost, tempDirFixture } from './test-utils/cli-harness';

const seeded = (file: SetupFile): SetupFile => {
  const others = templateOthers(file.from!, file.tools);
  return others.length ? { ...file, tools: { ...file.tools, others } } : file;
};
const SENTRY_USE = CATEGORY_REQUESTS.find(
  (c) => c.slug === 'error-tracking',
)!.prompts[0].text.replace(':', ' with Sentry:');
const STRIPE_USE = CATEGORY_REQUESTS.find(
  (c) => c.slug === 'payments',
)!.prompts[0].text.replace(':', ' with Stripe:');
const DRAFTS = `${TARGET.baseUrl}/projects/${TARGET.projectId}/agent-picks`;

const tmp = tempDirFixture('agentpicks-init-');
let dirOverride: string | null = null;
const activeDir = () => dirOverride ?? tmp.dir();
const { write, git, nextApp, context, setupText, setup, validates } =
  initFixture(activeDir);
const resetDir = () => {
  for (const name of ['.git', 'agentpicks', 'package-lock.json']) {
    rmSync(join(activeDir(), name), { recursive: true, force: true });
  }
};
const withoutSetup = ({ setup: _s, ...plan }: RunPlan) => plan;
const again = (lines: string[]) => {
  const at = lines.indexOf('To write the same job file in another repository:');
  return at === -1 ? undefined : lines[at + 1];
};

describe('repository detection', () => {
  it('detects git/Next.js/remote tool, pnpm monorepo, FastAPI manifests, and empty dirs', async () => {
    nextApp();
    expect(await detectRepository(activeDir(), MACHINE())).toEqual({
      root: activeDir(),
      git: true,
      remoteUrl: 'github.com:getsentry/sentry-docs.git',
      stacks: ['nextjs'],
      stackSources: ['package.json'],
      packageName: 'docs-site',
      tool: {
        key: 'sentry',
        categories: ['error-tracking'],
        source: 'git remote',
      },
      agents: ['claude-code'],
    });

    rmSync(join(activeDir(), '.git'), { recursive: true, force: true });
    write(
      'package.json',
      JSON.stringify({ name: '@clerk/monorepo', private: true }),
    );
    write(
      'pnpm-lock.yaml',
      "lockfileVersion: '9.0'\nimporters:\n  .: {}\n  apps/web:\n    dependencies:\n      next: { specifier: 16.0.0, version: 16.0.0 }\n  apps/api:\n    dependencies:\n      express: { specifier: ^5.1.0, version: ^5.1.0 }\n",
    );
    expect(await detectRepository(activeDir(), fakeHost())).toMatchObject({
      git: false,
      stacks: ['nextjs', 'express'],
      stackSources: ['pnpm-lock.yaml'],
      packageName: '@clerk/monorepo',
      tool: {
        key: 'clerk',
        categories: ['authentication'],
        source: 'package.json',
      },
      agents: [],
    });

    rmSync(join(activeDir(), 'package.json'));
    rmSync(join(activeDir(), 'pnpm-lock.yaml'));
    write('requirements.txt', 'fastapi-users==13.0\n# fastapi is great\n');
    write('pyproject.toml', 'description = "An app built on fastapi"\n');
    expect((await detectRepository(activeDir(), fakeHost())).stacks).toEqual(
      [],
    );
    write(
      'requirements.txt',
      'fastapi-users==13.0\nfastapi[standard]>=0.115\n',
    );
    expect((await detectRepository(activeDir(), fakeHost())).stacks).toEqual([
      'fastapi',
    ]);
    write('requirements.txt', '');
    write('pyproject.toml', 'dependencies = [\n  "fastapi >=0.115",\n]\n');
    expect((await detectRepository(activeDir(), fakeHost())).stacks).toEqual([
      'fastapi',
    ]);

    rmSync(join(activeDir(), 'requirements.txt'));
    rmSync(join(activeDir(), 'pyproject.toml'));
    write('README.md', '# notes\n');
    expect(await detectRepository(activeDir(), fakeHost())).toMatchObject({
      git: false,
      remoteUrl: null,
      stacks: [],
      packageName: null,
      tool: null,
      agents: [],
    });
  });
});

describe('agentpicks init --yes and wizard', () => {
  it('writes default local-repo or vendor-stack setups, enforces --force, matches run --from plan, and refuses undetectable/non-TTY', async () => {
    nextApp();
    git('remote', 'remove', 'origin');
    const local = context(signedInHost(), null);
    expect(
      await main(['init', '--from', 'error-tracking', '--yes'], local.ctx),
    ).toBe(0);
    expect(setup('error-tracking')).toEqual(
      seeded({
        from: 'error-tracking',
        ...templateContent('error-tracking'),
        repo: '.',
        agents: ['claude-code'],
      }),
    );
    expect(local.lines.join('\n')).toContain('--no-upload');
    await validates('error-tracking');

    // Vendor checkout with remote -> starter stack + schema header + --force gating
    rmSync(join(activeDir(), 'agentpicks', 'error-tracking.yaml'));
    git('remote', 'add', 'origin', 'github.com:getsentry/sentry-docs.git');
    const vendor = context(MACHINE(), null);
    expect(await main(['init', '--yes'], vendor.ctx)).toBe(0);
    expect(vendor.questions).toEqual([]);
    expect(setup('error-tracking')).toEqual(
      seeded({
        from: 'error-tracking',
        ...templateContent('error-tracking'),
        tools: { own: 'sentry' },
        requests: {
          ...templateContent('error-tracking')!.requests,
          use: SENTRY_USE,
        },
        stacks: ['nextjs'],
        agents: ['claude-code'],
      }),
    );
    expect(setupText('error-tracking').split('\n')[0]).toBe(SCHEMA_LINE);
    await validates('error-tracking');

    expect(await main(['init', '--yes'], context(MACHINE(), null).ctx)).toBe(1);
    expect(
      await main(['init', '--yes', '--force'], context(MACHINE(), null).ctx),
    ).toBe(0);

    // Missing committed lockfile / uncommitted repo -> nextjs stack & identical plan to run --from
    resetDir();
    nextApp({ lockfile: false });
    git('remote', 'remove', 'origin');
    write('package-lock.json', '{"lockfileVersion":3}');
    expect(
      await main(
        ['init', '--from', 'error-tracking', '--tool', 'sentry', '--yes'],
        context(MACHINE(), null).ctx,
      ),
    ).toBe(0);
    expect(setup('error-tracking').stacks).toEqual(['nextjs']);

    rmSync(join(activeDir(), '.git'), { recursive: true, force: true });
    rmSync(join(activeDir(), 'agentpicks'), { recursive: true, force: true });
    write(
      'package.json',
      JSON.stringify({ name: 'sentry-demo', dependencies: { next: '16' } }),
    );
    expect(await main(['init', '--yes'], context(fakeHost(), null).ctx)).toBe(
      0,
    );
    const file = readSetupFile(
      join(activeDir(), 'agentpicks', 'error-tracking.yaml'),
    );
    expect(file.problems).toEqual([]);
    expect(
      withoutSetup(
        setupPlan(
          { ...file, setup: file.setup! },
          { out: './agentpicks-runs', upload: true },
          activeDir(),
        ),
      ),
    ).toEqual(
      categoryPlan(
        parseRunArgs(['--from', 'error-tracking', '--stack', 'nextjs']),
        activeDir(),
      ),
    );

    // Refuses undetectable job under --yes and non-TTY without --yes
    write('package.json', JSON.stringify({ name: 'notes' }));
    expect(await main(['init', '--yes'], context(fakeHost(), null).ctx)).toBe(
      1,
    );
    nextApp();
    expect(await main(['init'], context(MACHINE(), null).ctx)).toBe(1);
  });

  it('handles wizard re-asks, numeric/range selection, five agents, and offline custom job lines', async () => {
    const agents = ['claude-code', 'codex', 'opencode', 'pi', 'antigravity'];
    const five = context(fakeHost(), [
      '5',
      '',
      '',
      '',
      agents.join(','),
      '',
      '',
    ]);
    expect(await main(['init'], five.ctx)).toBe(0);
    expect(setup('error-tracking').agents).toEqual(agents);
    await validates('error-tracking');

    // Interactive re-asks: too many / unknown competitor, competitor in use, multiline check, absolute check file
    nextApp();
    const keys = CATEGORY_TOOLS.payments!;
    const rivals = keys.filter((k) => k !== 'stripe');
    const full = context(MACHINE(), [
      '2',
      'stripe',
      rivals.slice(0, SETUP_MAX_COMPETITORS + 1).join(', '),
      'paddle, sentry, lemon-squeezy',
      'paddle, lemon-squeezy',
      'nextjs, rails',
      'codex',
      'Add payments to this app with paddle.',
      '',
      'line one\nline two',
      'node -e "require(\'stripe\')"',
      '/etc/passwd',
      '',
      '3',
      'checkout',
    ]);
    expect(await main(['init'], full.ctx)).toBe(0);
    expect(full.errors.length).toBeGreaterThanOrEqual(5);
    expect(setup('checkout')).toEqual(
      seeded({
        from: 'payments',
        ...templateContent('payments'),
        tools: { own: 'stripe', competitors: ['paddle', 'lemon-squeezy'] },
        requests: { ...templateContent('payments')!.requests, use: STRIPE_USE },
        check: { command: 'node -e "require(\'stripe\')"' },
        stacks: ['nextjs', 'rails'],
        agents: ['codex'],
        runs: 3,
      }),
    );
    await validates('checkout');

    // Numeric & range selection (rejects reversed/zero/OOB ranges)
    const stacks = setupEnvironments('payments').map((e) => e.slug);
    const ranged = context(MACHINE(), [
      '2',
      'none',
      '4-2',
      '0-3',
      '1-99',
      '2-4',
      '4-2',
      '0-3',
      '1-99',
      '1-2',
      '',
      '',
      'checkout-range',
    ]);
    expect(await main(['init'], ranged.ctx)).toBe(0);
    expect(ranged.errors).toHaveLength(6);
    expect(setup('checkout-range')).toMatchObject({
      tools: { competitors: keys.slice(1, 4) },
      stacks: stacks.slice(0, 2),
    });

    // Offline custom job line with re-asks
    resetDir();
    write(
      'package.json',
      JSON.stringify({ name: '@acme/flagkit', dependencies: { next: '16' } }),
    );
    const custom = context(MACHINE(), [
      'Add feature flags',
      'short',
      'Add feature flags to this app, and put a new checkout page behind one.',
      '',
      'What should I use for feature flags here? Pick one and set it up.',
      'none',
      'none',
      'none',
      'Add feature flags to this app, and put a new checkout page behind one.',
      'What should I use for feature flags here? Pick one and set it up.',
      '',
      '',
      '',
      'launchdarkly-js-client-sdk',
      '',
      '',
      'none',
      '',
      '',
    ]);
    expect(await main(['init'], custom.ctx)).toBe(0);
    expect(setup('add-feature-flags')).toEqual({
      job: 'Add feature flags',
      requests: {
        add: 'Add feature flags to this app, and put a new checkout page behind one.',
        recommend:
          'What should I use for feature flags here? Pick one and set it up.',
      },
      tools: {
        own: {
          key: 'flagkit',
          name: 'flagkit',
          signals: { packages: { npm: ['@acme/flagkit'] } },
        },
        competitors: [
          {
            key: 'launchdarkly-js-client-sdk',
            name: 'launchdarkly-js-client-sdk',
            signals: { packages: { npm: ['launchdarkly-js-client-sdk'] } },
          },
        ],
      },
      stacks: ['nextjs'],
      agents: ['claude-code'],
    });
    expect(again(custom.lines)).toBeUndefined();
    await validates('add-feature-flags');
  });
});

describe('drafting through DevTune', () => {
  const jobDraft = (
    overrides?: Partial<{
      addText: string;
      competitors: { name: string; domain: string }[];
    }>,
  ) => ({
    status: 200,
    body: {
      data: {
        draft_id: 'd1',
        created_at: '2026-11-14T08:00:00Z',
        status: 'drafted',
        line: 'Add feature flags',
        requests: [
          {
            intent: 'add',
            text:
              overrides?.addText ??
              'Add feature flags to this app, and put a new checkout page behind one.',
          },
          {
            intent: 'recommend',
            text: 'What should I use for feature flags here? Pick one and set it up.',
          },
        ],
        building_blocks: { packages: {}, codePatterns: [] },
        competitors: overrides?.competitors ?? [
          { name: 'LaunchDarkly', domain: 'launchdarkly.com' },
        ],
        rejected: [],
        error: null,
      },
    },
  });
  const toolDraft = (
    key: string,
    npm: string[],
    failedError: string | null = null,
  ) => ({
    status: 200,
    body: {
      data: {
        draft_id: `d-${key}`,
        created_at: '2026-11-14T08:00:00Z',
        status: failedError ? 'failed' : 'drafted',
        tool_key: key,
        signals: {
          packages: { npm },
          configNames: ['ACME FLAGS'],
          importPatterns: [],
          brandDomains: [`${key}.com`],
        },
        relationships: [],
        sources: [],
        rejected: [],
        error: failedError,
        failure: null,
      },
    },
  });
  const stubPair = (addText?: string) =>
    stubFetch({
      [`POST ${DRAFTS}/job/draft`]: [jobDraft(addText ? { addText } : {})],
      [`POST ${DRAFTS}/tools/draft`]: [
        toolDraft('acme-flags', ['@acme/flags']),
        toolDraft('launchdarkly', ['launchdarkly-js-client-sdk']),
      ],
    });

  it('drafts custom jobs/tools, drops invalid configNames, strips control chars, and handles long-add use rules', async () => {
    write(
      'package.json',
      JSON.stringify({ name: 'acme-flags', dependencies: { next: '16' } }),
    );
    const calls = stubPair();
    const ok = context(signedInHost(), [
      'Add feature flags',
      ...Array<string>(11).fill(''),
    ]);
    expect(await main(['init'], ok.ctx)).toBe(0);
    expect(ok.errors).toEqual([]);
    for (const q of ok.questions) expect(q.length, q).toBeLessThanOrEqual(80);
    expect(calls[0]!.headers.Authorization).toBe(`Bearer ${TARGET.apiKey}`);
    expect(calls.map((c) => c.url)).toEqual([
      `${DRAFTS}/job/draft`,
      `${DRAFTS}/tools/draft`,
      `${DRAFTS}/tools/draft`,
    ]);
    expect(setup('add-feature-flags')).toMatchObject({
      job: 'Add feature flags',
      requests: {
        use: 'Add feature flags to this app, and put a new checkout page behind one with acme-flags.',
      },
      tools: {
        own: {
          key: 'acme-flags',
          signals: {
            packages: { npm: ['@acme/flags'] },
            brandDomains: ['acme-flags.com'],
          },
        },
        competitors: [
          {
            key: 'launchdarkly',
            name: 'LaunchDarkly',
            domain: 'launchdarkly.com',
          },
        ],
      },
    });
    expect(
      setup('add-feature-flags').tools.own.signals.configNames,
    ).toBeUndefined();
    await validates('add-feature-flags');

    // Strips OSC-52 & CSI terminal controls
    rmSync(join(activeDir(), 'agentpicks', 'add-feature-flags.yaml'));
    write(
      'package.json',
      JSON.stringify({
        name: 'acme\u001b]52;c;ZXZpbA==\u0007flags',
        dependencies: { next: '16' },
      }),
    );
    stubFetch({
      [`POST ${DRAFTS}/job/draft`]: [
        jobDraft({
          addText:
            'Add feature flags\u001b[2J\u001b[H to this app, behind a new checkout page.',
          competitors: [],
        }),
      ],
      [`POST ${DRAFTS}/tools/draft`]: [
        toolDraft('acme-flags', ['@acme/flags']),
      ],
    });
    const ctrl = context(signedInHost(), [
      'Add feature flags',
      'Add feature flags to this app, and put a new checkout page behind one.',
      '',
      'none',
      'Acme Flags',
      ...Array<string>(7).fill(''),
    ]);
    expect(await main(['init'], ctrl.ctx)).toBe(0);
    const isCtrl = (c: string) => {
      const code = c.codePointAt(0) ?? 0;
      return (
        (code < 0x20 && code !== 9 && code !== 10) ||
        (code >= 0x7f && code <= 0x9f)
      );
    };
    for (const t of [...ctrl.questions, ...ctrl.lines, ...ctrl.errors])
      expect([...t].filter(isCtrl), t).toEqual([]);

    // Long add request leaving no room for auto-drafted use request
    write(
      'package.json',
      JSON.stringify({ name: 'acme-flags', dependencies: { next: '16' } }),
    );
    const longAdd =
      'Add feature flags to this app, and put a new checkout page behind one, a new pricing page behind another, and a new onboarding flow behind a third, so each can be turned on for a few customers first, then for everyone once it works, and turned off again at once if it breaks anything in the app.';
    const use = 'Add feature flags to this app with acme-flags.';
    rmSync(join(activeDir(), 'agentpicks', 'add-feature-flags.yaml'));
    stubPair(longAdd);
    expect(
      await main(
        ['init', '--job', 'Add feature flags', '--yes'],
        context(signedInHost(), null).ctx,
      ),
    ).toBe(0);
    expect(setup('add-feature-flags').requests.use).toBeUndefined();

    rmSync(join(activeDir(), 'agentpicks', 'add-feature-flags.yaml'));
    stubPair(longAdd);
    expect(
      await main(
        ['init', '--job', 'Add feature flags', '--use', use, '--yes'],
        context(signedInHost(), null).ctx,
      ),
    ).toBe(0);
    expect(setup('add-feature-flags').requests.use).toBe(use);

    rmSync(join(activeDir(), 'agentpicks', 'add-feature-flags.yaml'));
    stubPair(longAdd);
    expect(
      await main(
        ['init', '--job', 'Add feature flags', '--check', 'npm test', '--yes'],
        context(signedInHost(), null).ctx,
      ),
    ).toBe(1);
  });

  it('handles failed drafts, disables remaining tool drafts, falls back offline, and validates flags before drafting', async () => {
    const failCalls = stubFetch({
      [`POST ${DRAFTS}/job/draft`]: [jobDraft()],
      [`POST ${DRAFTS}/tools/draft`]: [
        toolDraft('launchdarkly', [], 'The site could not be read.'),
      ],
    });
    expect(
      await main(
        ['init', '--job', 'Add feature flags', '--yes'],
        context(signedInHost(), null).ctx,
      ),
    ).toBe(1);
    expect(failCalls).toHaveLength(2);

    write(
      'package.json',
      JSON.stringify({ name: 'acme', dependencies: { next: '16' } }),
    );
    const stopCalls = stubFetch({
      [`POST ${DRAFTS}/job/draft`]: [
        jobDraft({
          competitors: [
            { name: 'LaunchDarkly', domain: 'launchdarkly.com' },
            { name: 'Flagsmith', domain: 'flagsmith.com' },
          ],
        }),
      ],
      [`POST ${DRAFTS}/tools/draft`]: [
        toolDraft('launchdarkly', [], 'The site could not be read.'),
      ],
    });
    const stop = context(signedInHost(), [
      'Add feature flags',
      '',
      '',
      '',
      'none',
      '',
      'launchdarkly-js-client-sdk',
      'flagsmith',
      '',
      '',
      '',
      '',
    ]);
    expect(await main(['init'], stop.ctx)).toBe(0);
    expect(stopCalls).toHaveLength(2);
    expect(setup('add-feature-flags').tools.competitors).toHaveLength(2);

    for (const reply of [
      refused(409, 'rate_limited', 'Rate limited.'),
      new TypeError('fetch failed'),
    ]) {
      rmSync(join(activeDir(), 'agentpicks', 'add-feature-flags.yaml'));
      write('package.json', JSON.stringify({ name: 'acme-flags' }));
      const calls = stubFetch({ [`POST ${DRAFTS}/job/draft`]: [reply] });
      const fb = context(signedInHost(), [
        'Add feature flags',
        'Add feature flags to this app, and put a new checkout page behind one.',
        'What should I use for feature flags here? Pick one and set it up.',
        'none',
        '',
        '',
        'none',
        'nextjs',
        '',
        'none',
        '',
        '',
      ]);
      expect(await main(['init'], fb.ctx)).toBe(0);
      expect(fb.errors[0]).toContain('Continuing offline.');
      expect(calls).toHaveLength(1);
    }

    // Invalid flags fail before calling draft API
    for (const flags of [
      ['--check', 'a\nb'],
      ['--check', ''],
      ['--check', 'x'.repeat(CUSTOM_CHECK_COMMAND_MAX + 1)],
      ['--use', 'Add it.'],
      ['--use', 'none', '--check', 'npm test'],
    ]) {
      const calls = stubPair();
      expect(
        await main(
          ['init', '--job', 'Add feature flags', ...flags, '--yes'],
          context(signedInHost(), null).ctx,
        ),
      ).toBe(1);
      expect(calls).toEqual([]);
    }
  });
});

describe('agentpicks init flags, replay, hints, and catalogue', () => {
  const PAYMENTS = [
    '--from',
    'payments',
    '--tool',
    'stripe',
    '--competitors',
    'paddle,lemon-squeezy',
    '--stack',
    'nextjs',
    '--stack',
    'rails',
    '--agent',
    'codex',
    '--runs',
    '3',
    '--use',
    'none',
    '--name',
    'checkout',
  ];
  const withFlag = (flag: string, value: string) => {
    const i = PAYMENTS.indexOf(flag);
    return i < 0
      ? [...PAYMENTS, flag, value]
      : PAYMENTS.map((a, j) => (j === i + 1 ? value : a));
  };
  const rivals = CATEGORY_TOOLS.payments!.filter((k) => k !== 'stripe');

  it('writes from repeated/comma flags, agent aliases, --check/--check-files, and partial-flag TTY prompts', async () => {
    nextApp();
    const flagCtx = context(MACHINE(), null);
    expect(await main(['init', ...PAYMENTS], flagCtx.ctx)).toBe(0);
    expect(flagCtx.questions).toEqual([]);
    expect(setup('checkout')).toEqual(
      seeded({
        from: 'payments',
        ...templateContent('payments'),
        tools: { own: 'stripe', competitors: ['paddle', 'lemon-squeezy'] },
        stacks: ['nextjs', 'rails'],
        agents: ['codex'],
        runs: 3,
      }),
    );
    await validates('checkout');

    expect(
      await main(
        [
          'init',
          ...withFlag(
            '--agent',
            'claude,codex,opencode,pi,agy,muse,Muse-Code',
          ).map((a) => (a === 'checkout' ? 'all-agents' : a)),
        ],
        context(MACHINE(), null).ctx,
      ),
    ).toBe(0);
    expect(setup('all-agents').agents).toEqual([
      'claude-code',
      'codex',
      'opencode',
      'pi',
      'antigravity',
      'muse-code',
    ]);

    expect(
      await main(
        [
          'init',
          '--check',
          'node smoke.js',
          '--check-files',
          'smoke.js,test/helpers.js',
          '--yes',
        ],
        context(MACHINE(), null).ctx,
      ),
    ).toBe(0);
    expect(setup('error-tracking').check).toEqual({
      command: 'node smoke.js',
      files: ['smoke.js', 'test/helpers.js'],
    });

    // Partial flags skip already-answered prompts and accept every active stack
    const partial = context(MACHINE(), ['.', '', '', 'checkout-repo']);
    expect(
      await main(
        [
          'init',
          '--from',
          'payments',
          '--tool',
          'none',
          '--competitors',
          'all',
        ],
        partial.ctx,
      ),
    ).toBe(0);
    expect(setup('checkout-repo').repo).toBe('.');

    for (const env of activeEnvironments()) {
      const cat = env.categories?.[0] ?? 'payments';
      const c = context(MACHINE(), [cat]);
      expect(
        await main(
          [
            'init',
            '--stack',
            env.slug,
            '--tool',
            'none',
            '--competitors',
            'all',
            '--agent',
            'any',
            '--runs',
            '1',
            '--name',
            env.slug,
          ],
          c.ctx,
        ),
      ).toBe(0);
      expect(c.questions).toHaveLength(1);
      expect(setup(env.slug).stacks).toEqual([env.slug]);
    }
  });

  it.each([
    [withFlag('--from', '1'), /not list numbers/],
    [withFlag('--tool', '3'), /not list numbers/],
    [withFlag('--competitors', '2-4'), /not list numbers/],
    [withFlag('--from', 'invoicing'), /no common job invoicing/],
    [withFlag('--tool', 'sentry'), /sentry isn't on the list/],
    [withFlag('--competitors', ''), /Give tool keys/],
    [
      withFlag(
        '--competitors',
        rivals.slice(0, SETUP_MAX_COMPETITORS + 1).join(','),
      ),
      /at most/,
    ],
    [
      [
        ...PAYMENTS.slice(0, 6),
        '--stack',
        'nextjs,svelte',
        ...PAYMENTS.slice(10),
      ],
      /svelte isn't a stack/,
    ],
    [withFlag('--agent', 'cursor'), /^--agent:/],
    [withFlag('--runs', '101'), /1 to 100/],
    [withFlag('--name', 'Checkout'), /lowercase letters/],
    [[...PAYMENTS, '--job', 'Add payments'], /--from or --job, not both/],
    [[...PAYMENTS, '--repo', '.'], /--repo or --stack, not both/],
    [['--from', 'payments', '--repo', 'src'], /--repo takes only \./],
    [['--from', 'payments', '--stack', '.'], /pass --repo \./],
    [['--job', 'Add payments', '--tool', 'stripe'], /is a job line/],
    [['--job', 'payments'], /Pass it as --from payments/],
    [['--job', '99'], /8 to 300 characters/],
    [['--from', 'payments', '--model', 'opus'], /no --model option/],
    [['--from', 'payments', '--name', 'existing'], /exists/],
    [
      [
        '--from',
        'error-tracking',
        '--tool',
        'none',
        '--use',
        'Add with sentry.',
        '--yes',
      ],
      /--use goes with/,
    ],
    [
      ['--from', 'error-tracking', '--check-files', 'smoke.js', '--yes'],
      /--check-files goes with/,
    ],
    [
      [
        '--from',
        'error-tracking',
        '--check',
        'npm test',
        '--check-files',
        '../smoke.js',
        '--yes',
      ],
      /without \.\./,
    ],
  ])('refuses invalid flags %j before prompting', async (argv, match) => {
    nextApp();
    write('agentpicks/existing.yaml', 'from: payments\nstacks: [nextjs]\n');
    const { ctx, errors, questions, lines } = context(MACHINE(), []);
    expect(await main(['init', ...argv], ctx)).toBe(1);
    expect(errors[0]).toMatch(match);
    expect(questions).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('refuses repo tool in --competitors, --job without --yes, and missing non-TTY flags', async () => {
    nextApp();
    const noRuns = PAYMENTS.filter(
      (_, i) => PAYMENTS[i] !== '--runs' && PAYMENTS[i - 1] !== '--runs',
    );
    expect(await main(['init', ...noRuns], context(MACHINE(), null).ctx)).toBe(
      1,
    );
    expect(
      await main(['init', ...noRuns, '--yes'], context(MACHINE(), null).ctx),
    ).toBe(0);
    expect(setup('checkout').runs).toBeUndefined();

    const calls = stubFetch({});
    expect(
      await main(
        ['init', '--job', 'Add feature flags to my app'],
        context(signedInHost(), null).ctx,
      ),
    ).toBe(1);
    expect(calls).toEqual([]);

    write(
      'package.json',
      JSON.stringify({ name: 'stripe-demo', dependencies: { next: '16' } }),
    );
    git('init', '-q');
    expect(
      await main(
        [
          'init',
          '--from',
          'payments',
          '--competitors',
          'stripe,paddle',
          '--yes',
        ],
        context(MACHINE(), null).ctx,
      ),
    ).toBe(1);
  });

  it('emits a byte-for-byte shell-replayable init command including quoted use/check flags', async () => {
    const replay = async (command: string, name: string) => {
      dirOverride = mkdtempSync(join(tmpdir(), 'agentpicks-init-again-'));
      try {
        nextApp();
        const words = spawnSync('sh', ['-c', `printf '%s\\0' ${command}`], {
          encoding: 'utf8',
        }).stdout.split('\0');
        const [program, init, ...argv] = words.slice(0, -1);
        expect([program, init]).toEqual(['agentpicks', 'init']);
        const { ctx, questions } = context(MACHINE(), null);
        expect(await main(['init', ...argv], ctx)).toBe(0);
        expect(questions).toEqual([]);
        return setupText(name);
      } finally {
        rmSync(dirOverride, { recursive: true, force: true });
        dirOverride = null;
      }
    };
    for (const [answers, name] of [
      [Array<string>(9).fill(''), 'error-tracking'],
      [
        [
          '2',
          'stripe',
          '',
          'repo',
          '',
          "Add Stripe checkout to this app, and don't use Stripe Elements.",
          `node -e "require('stripe')"`,
          'smoke.js, test/helpers.js',
          '',
          'checkout',
        ],
        'checkout',
      ],
      [['2', '', '', '', 'any', '', 'checkout-any'], 'checkout-any'],
    ] as const) {
      resetDir();
      nextApp();
      const { ctx, lines } = context(MACHINE(), [...answers]);
      expect(await main(['init'], ctx)).toBe(0);
      const cmd = again(lines)!;
      expect(await replay(cmd, name)).toBe(setupText(name));
    }
  });

  it('uses invoking installation prefix in hints/refusals and serves catalogue text and JSON', async () => {
    for (const [env, command] of [
      [{}, 'agentpicks'],
      [{ npm_command: 'exec' }, 'npx @devtune/agentpicks'],
    ] as const) {
      const { ctx, lines } = context(fakeHost({ env }), null);
      expect(await main(['list'], ctx)).toBe(0);
      expect(lines.pop()).toContain(`Run ${command} init`);
      expect(
        await main(['init', '--from', 'error-tracking', '--yes'], ctx),
      ).toBe(0);
      expect(lines).toContain(`Next: ${command} run error-tracking`);
      const ref = context(fakeHost({ env }), null);
      expect(await main(['schema', 'extra'], ref.ctx)).toBe(1);
      expect(ref.errors[0]).toBe(`${command} schema takes no arguments.`);
      rmSync(join(activeDir(), 'agentpicks'), { recursive: true, force: true });
    }

    const runCat = async (argv: string[]) => {
      const { ctx, lines, errors } = context(MACHINE(), null);
      return { code: await main(['catalogue', ...argv], ctx), lines, errors };
    };
    const pairs = (items: { slug: string; name: string }[]) =>
      items.map(({ slug, name }) => ({ slug, name }));
    expect(JSON.parse((await runCat(['--json'])).lines.join('\n'))).toEqual({
      commonJobs: pairs(CATEGORY_REQUESTS),
      stacks: pairs(setupEnvironments('job-')),
    });
    expect(
      JSON.parse((await runCat(['authentication', '--json'])).lines.join('\n')),
    ).toEqual({
      commonJob: { slug: 'authentication', name: 'Authentication' },
      tools: CATEGORY_TOOLS.authentication,
      stacks: pairs(setupEnvironments('authentication')),
    });
    expect((await runCat(['invoicing', '--json'])).code).toBe(1);
  });

  it('manages .gitignore rules safely across subdirs, negations, symlinks, and tracked files', async () => {
    const INIT = ['init', '--from', 'error-tracking', '--stack', 'express'];
    const ALL = [
      '--tool',
      'none',
      '--competitors',
      'all',
      '--agent',
      'any',
      '--runs',
      '1',
      '--name',
      'error-tracking',
    ];
    const ADDED = 'Added agentpicks-runs/ to .gitignore';
    const freshRepo = () => {
      const d = mkdtempSync(join(tmpdir(), 'agentpicks-init-gi-'));
      dirOverride = join(d, 'repo');
      write('README.md', '# Test\n');
      git('init', '-q');
      return { outer: d, ignore: join(dirOverride, '.gitignore') };
    };
    const cleanup = (outer: string) => {
      rmSync(outer, { recursive: true, force: true });
      dirOverride = null;
    };

    // Creates once, idempotent on --force, appends from subdir, leaves broader pattern alone
    let r = freshRepo();
    try {
      const f1 = context(fakeHost(), null);
      expect(await main([...INIT, '--yes'], f1.ctx)).toBe(0);
      expect(f1.lines.filter((l) => l === ADDED)).toEqual([ADDED]);
      expect(readFileSync(r.ignore, 'utf8')).toBe('agentpicks-runs/\n');
      const f2 = context(fakeHost(), null);
      expect(await main([...INIT, '--yes', '--force'], f2.ctx)).toBe(0);
      expect(f2.lines).not.toContain(ADDED);
    } finally {
      cleanup(r.outer);
    }

    r = freshRepo();
    try {
      write('.gitignore', '/agentpicks-runs/');
      write('app/README.md', '# App\n');
      const sub = context(fakeHost(), null);
      sub.ctx.cwd = join(dirOverride!, 'app');
      expect(await main([...INIT, '--yes'], sub.ctx)).toBe(0);
      expect(readFileSync(r.ignore, 'utf8')).toBe(
        '/agentpicks-runs/\nagentpicks-runs/\n',
      );
      expect(existsSync(join(sub.ctx.cwd, '.gitignore'))).toBe(false);
    } finally {
      cleanup(r.outer);
    }

    r = freshRepo();
    try {
      write('.gitignore', 'agentpicks-*/\n');
      const broad = context(fakeHost(), []);
      expect(await main([...INIT, ...ALL], broad.ctx)).toBe(0);
      expect(broad.lines).not.toContain(ADDED);
    } finally {
      cleanup(r.outer);
    }

    // Refuses symlinked .gitignore; re-adds after negation; warns on nested negation & tracked files
    r = freshRepo();
    try {
      write('../outside', 'node_modules/\n');
      const outside = join(r.outer, 'outside');
      symlinkSync(outside, r.ignore);
      expect(
        await main([...INIT, '--yes'], context(fakeHost(), null).ctx),
      ).toBe(0);
      expect(readFileSync(outside, 'utf8')).toBe('node_modules/\n');
    } finally {
      cleanup(r.outer);
    }

    r = freshRepo();
    try {
      write('.gitignore', 'agentpicks-runs/\n!agentpicks-runs/\n');
      expect(
        await main([...INIT, ...ALL], context(fakeHost(), ['yes']).ctx),
      ).toBe(0);
      expect(readFileSync(r.ignore, 'utf8')).toBe(
        'agentpicks-runs/\n!agentpicks-runs/\nagentpicks-runs/\n',
      );
    } finally {
      cleanup(r.outer);
    }

    r = freshRepo();
    try {
      write('app/.gitignore', '!agentpicks-runs/\n');
      const neg = context(fakeHost(), null);
      neg.ctx.cwd = join(dirOverride!, 'app');
      expect(await main([...INIT, '--yes'], neg.ctx)).toBe(0);
      expect(neg.errors[0]).toContain("still doesn't ignore agentpicks-runs/");
    } finally {
      cleanup(r.outer);
    }

    r = freshRepo();
    try {
      write('agentpicks-runs/x', 'bundle');
      git('add', 'agentpicks-runs/x');
      const tr1 = context(fakeHost(), null);
      expect(await main([...INIT, '--yes'], tr1.ctx)).toBe(0);
      expect(tr1.errors[0]).toContain('git rm -r --cached');
      const tr2 = context(fakeHost(), null);
      expect(await main([...INIT, '--yes', '--force'], tr2.ctx)).toBe(0);
      expect(tr2.errors[0]).toContain('git rm -r --cached');
      expect(readFileSync(r.ignore, 'utf8')).toBe('agentpicks-runs/\n');
    } finally {
      cleanup(r.outer);
    }
  });

  it('seeds every --from template equivalently to compact files, refuses --category, and warns on editable --check-files', async () => {
    const planned = (name: string) => {
      const f = readSetupFile(join(activeDir(), 'agentpicks', `${name}.yaml`));
      expect(f.problems).toEqual([]);
      return {
        setup: f.setup!,
        plan: setupPlan(
          { ...f, setup: f.setup! },
          { out: './agentpicks-runs', upload: true },
          activeDir(),
        ),
      };
    };
    for (const { slug } of CATEGORY_REQUESTS) {
      resetDir();
      const stack = setupEnvironments(slug)[0]!.slug;
      expect(
        await main(
          [
            'init',
            '--from',
            slug,
            '--tool',
            'none',
            '--stack',
            stack,
            '--agent',
            'claude-code',
            '--name',
            'seeded',
            '--yes',
          ],
          context(fakeHost(), null).ctx,
        ),
      ).toBe(0);
      expect(setup('seeded')).toEqual({
        from: slug,
        ...templateContent(slug),
        tools: { others: CATEGORY_TOOLS[slug] },
        stacks: [stack],
        agents: ['claude-code'],
      });
      const seededPlan = planned('seeded');
      writeFileSync(
        join(activeDir(), 'agentpicks', 'seeded.yaml'),
        `from: ${slug}\nstacks:\n  - ${stack}\nagents:\n  - claude-code\n`,
      );
      const olderPlan = planned('seeded');
      expect(seededPlan.setup.earlyStop).toEqual(olderPlan.setup.earlyStop);
      expect(seededPlan.plan).toEqual(olderPlan.plan);
      const [dropped, ...kept] = CATEGORY_TOOLS[slug]!;
      const fewer = resolveSetup('fewer', {
        ...templateContent(slug),
        from: slug,
        tools: { others: kept },
        stacks: [stack],
        agents: ['claude-code'],
      });
      expect('setup' in fewer && fewer.setup.earlyStop.installPattern).toBe(
        NEVER_PATTERN,
      );
      expect('setup' in fewer && fewer.setup.customReason).toContain(dropped!);
      writeFileSync(
        join(activeDir(), 'agentpicks', 'fewer.yaml'),
        stringify({
          from: slug,
          ...templateContent(slug),
          tools: { others: kept },
          stacks: [stack],
          agents: ['claude-code'],
        }),
      );
      expect(planned('fewer').plan.tests[0]!.category.slug).not.toBe(slug);
    }
    expect(
      await main(
        ['init', '--category', 'ci', '--stack', 'nextjs'],
        context(fakeHost(), null).ctx,
      ),
    ).toBe(1);

    resetDir();
    nextApp();
    const warn = context(MACHINE(), null);
    expect(
      await main(
        [
          'init',
          '--check',
          'node smoke.js',
          '--check-files',
          'smoke.js,package.json',
          '--yes',
        ],
        warn.ctx,
      ),
    ).toBe(0);
    expect(warn.errors.join(' ')).toContain('package.json');
    expect(warn.questions).toEqual([]);
    expect(setup('error-tracking').check).toEqual({
      command: 'node smoke.js',
      files: ['smoke.js', 'package.json'],
    });
    const quiet = context(MACHINE(), null);
    expect(
      await main(
        [
          'init',
          '--check',
          'node smoke.js',
          '--check-files',
          'smoke.js',
          '--name',
          'quiet',
          '--yes',
        ],
        quiet.ctx,
      ),
    ).toBe(0);
    expect(quiet.errors).toEqual([]);
  });

  it('asks for check files again on a terminal when they list a file agents often edit, until they pass or keep', async () => {
    const INIT = [
      'init',
      '--from',
      'error-tracking',
      '--tool',
      'sentry',
      '--competitors',
      'all',
      '--stack',
      'nextjs',
      '--agent',
      'codex',
      '--runs',
      '1',
    ];
    const warned = (files: string) =>
      new RegExp(`^check\\.files lists ${files}, which agents often edit`);
    nextApp();

    // Enter takes the files without the warned one; a second warning asks again.
    const dropped = context(MACHINE(), [
      '',
      'node smoke.js',
      'smoke.js, package.json',
      'smoke.js, pnpm-lock.yaml',
      '',
    ]);
    dropped.ctx.columns = 60;
    expect(await main([...INIT, '--name', 'dropped'], dropped.ctx)).toBe(0);
    expect(dropped.errors.filter((l) => l.startsWith('check.files'))).toEqual([
      expect.stringMatching(warned('package.json')),
      expect.stringMatching(warned('pnpm-lock.yaml')),
    ]);
    expect(setup('dropped').check).toEqual({
      command: 'node smoke.js',
      files: ['smoke.js'],
    });
    expect(again(dropped.lines)).toContain('--check-files smoke.js --name');
    const cmd = again(dropped.lines);
    expect(
      [...dropped.lines, ...dropped.errors, ...dropped.questions].filter(
        (l) => l !== cmd && !l.startsWith('  ') && l.length > 60,
      ),
    ).toEqual([]);

    // Every file warned leaves none as the default; Enter writes no check files.
    const none = context(MACHINE(), ['', 'node smoke.js', 'package.json', '']);
    expect(await main([...INIT, '--name', 'none'], none.ctx)).toBe(0);
    expect(setup('none').check).toEqual({ command: 'node smoke.js' });

    // keep writes the warned files, as before.
    const kept = context(MACHINE(), [
      '',
      'node smoke.js',
      'package.json, yarn.lock',
      'keep',
    ]);
    expect(await main([...INIT, '--name', 'kept'], kept.ctx)).toBe(0);
    expect(kept.errors.filter((l) => l.startsWith('check.files'))).toHaveLength(
      1,
    );
    expect(setup('kept').check).toEqual({
      command: 'node smoke.js',
      files: ['package.json', 'yarn.lock'],
    });

    // --check-files on a terminal answers the question: warned once, never asked.
    const flagged = context(MACHINE(), ['']);
    expect(
      await main(
        [
          ...INIT,
          '--check',
          'node smoke.js',
          '--check-files',
          'package.json',
          '--name',
          'flagged',
        ],
        flagged.ctx,
      ),
    ).toBe(0);
    expect(flagged.questions).toHaveLength(1);
    expect(flagged.errors.join(' ')).toMatch(warned('package.json'));
    expect(setup('flagged').check.files).toEqual(['package.json']);
  });
});
