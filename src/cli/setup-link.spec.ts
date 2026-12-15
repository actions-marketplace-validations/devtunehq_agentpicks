/**
 * ABOUTME: Drives `agentpicks list`, `pull`, `push` and `run <name>` against a fake DevTune:
 * sync states, pull/push/push --link/push --new, symlink safety, digest/job_changed conflicts,
 * retries after lost answers, orphaned links, Muse Code local preservation, unrecognised catalogue
 * tools, name-only competitors, kept bundle upload filing, and `run --from` local-only behavior.
 */
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { findCategoryRequests } from '../catalogue/categories';
import { CATEGORY_TOOLS } from '../catalogue/category-tools.generated';
import { devtuneSetupFile, fileDigest } from '../setup/link';
import { setupFileSchema } from '../setup/schema';
import { templateContent } from '../setup/template';
import {
  completed,
  created,
  refused,
  savedSetup,
  SETUPS,
  setupList,
  stubFetch,
  UPLOADS,
} from './fake-devtune';
import { fakeHost } from './fake-host';
import { main } from './main';
import {
  expectNamesRun,
  suggestedCommand,
  suggestedCommands,
} from './suggested-command';
import {
  CLAUDE_CMD,
  createCliContext,
  DEVTUNE_ENV,
  errorTrackingCopySetup,
  fakeSandboxProvider,
  hex64,
  NEXTJS_ENV,
  TEST_KEY,
  gitRepoFixture,
} from './test-utils/cli-harness';
import { reviewedJob } from './test-utils/reviewed-job';

const JOB_ID = '1a000000-0000-4000-8000-000000000001';
const COPY_ID = '1a000000-0000-4000-8000-000000000002';
const ERRORS = findCategoryRequests('error-tracking')!;
const RUN_ID = '0f9d5a8e-5d1c-4b8e-9a43-3c1f0e6b7a21';
const MUSE_TX = `${JSON.stringify({ payload_type: 'run.terminal.completed', payload: { terminal: 'completed', text: 'Done.' } })}\n`;
const EMPTY_SIG = {
  packages: {},
  configNames: [],
  importPatterns: [],
  brandDomains: [],
};
const FLAGS_SIG = {
  ...EMPTY_SIG,
  packages: { npm: ['@acme/flags'] },
  configNames: ['ACME_FLAGS_KEY'],
};

const toolObj = (
  tool_key: string,
  display_name: string,
  brand_domain: string | null = null,
  signals: Record<string, unknown> | null = null,
) => ({ tool_key, display_name, brand_domain, signals });

const jobSetup = (
  digest = hex64('a'),
  add = 'Add feature flags to this app, and put a new checkout page behind one.',
) => ({
  id: JOB_ID,
  slug: 'job-add-feature-flags',
  name: 'Add feature flags',
  kind: 'own',
  common_job: null,
  snapshot_digest: digest,
  requests: {
    add,
    recommend: 'Recommend a feature flag service for this app.',
    hosted: null,
    improve: null,
  },
  tools: [
    toolObj('acme-flags', 'Acme Flags', 'acme.dev', FLAGS_SIG),
    toolObj('launchdarkly', 'LaunchDarkly', null, {
      ...EMPTY_SIG,
      packages: { npm: ['launchdarkly-node-server-sdk'] },
      dismissedYieldsTo: ['acme-flags'],
    }),
  ],
  own_tool_key: 'acme-flags',
  competitor_tool_keys: ['launchdarkly'],
  environments: [NEXTJS_ENV],
  agent_models: [{ agent: 'claude_code', model: 'claude-opus-5-5' }],
  building_blocks: { packages: { npm: ['unleash'] }, codePatterns: [] },
});

const ownToolCopy = (digest = hex64('b')) => {
  const copy = errorTrackingCopySetup(digest, COPY_ID);
  return {
    ...copy,
    requests: { ...copy.requests, hosted: null },
    tools: [
      { ...copy.tools[0]!, signals: null },
      toolObj('rollbar', 'Rollbar', 'rollbar.com'),
      toolObj('acme-errors', 'Acme Errors', 'acme.dev', {
        ...EMPTY_SIG,
        packages: { npm: ['@acme/errors'] },
        configNames: ['ACME_ERRORS_KEY'],
      }),
    ],
    own_tool_key: 'acme-errors',
    competitor_tool_keys: ['sentry', 'rollbar'],
  };
};

const repo = gitRepoFixture('agentpicks-link-');
const setupPath = (name: string) => repo.path('agentpicks', `${name}.yaml`);
const writeSetup = (name: string, content: string) =>
  writeFileSync(setupPath(name), content);
const readYaml = (name: string) =>
  setupFileSchema.parse(parse(readFileSync(setupPath(name), 'utf8')));
const makeCtx = (
  env: Record<string, string> = DEVTUNE_ENV,
  {
    commands = CLAUDE_CMD,
    transcript = '{"type":"result"}\n',
  }: { commands?: Record<string, string>; transcript?: string } = {},
) =>
  createCliContext({
    io: fakeHost({ commands, env: { ANTHROPIC_API_KEY: TEST_KEY, ...env } }),
    cwd: repo.dir(),
    provider: fakeSandboxProvider({
      artifacts: {
        'meta.json': '{"exitCode":0,"wallSec":12.5}',
        'transcript.jsonl': transcript,
        'diff.patch': '+flags.init()\n',
      },
    }).provider,
    stdinIsTerminal: true,
  });

const cli = async (
  argv: string[],
  env: Record<string, string> = DEVTUNE_ENV,
) => {
  const ctx = makeCtx(env);
  const code = await main(argv, ctx);
  return { code, lines: ctx.lines, errors: ctx.errors, ctx };
};
const mockGet = (
  setups: unknown[],
  count = 1,
  put?: unknown[],
  extra: Record<string, unknown[]> = {},
) =>
  stubFetch({
    [`GET ${SETUPS}`]: Array.from({ length: count }, () => setupList(setups)),
    ...(put ? { [`PUT ${SETUPS}`]: put } : {}),
    ...extra,
  } as Parameters<typeof stubFetch>[0]);
const pulled = async (setups: unknown[]) => {
  mockGet(setups);
  expect((await cli(['pull'])).code).toBe(0);
};
const uploadReplies = (runs = 1) => ({
  [`POST ${UPLOADS}`]: Array.from({ length: runs }, () =>
    created(RUN_ID, [], {}),
  ),
  [`POST ${UPLOADS}/${RUN_ID}/complete`]: Array.from({ length: runs }, () =>
    completed(RUN_ID),
  ),
});
const uploadedCategory = (calls: ReturnType<typeof stubFetch>) =>
  calls
    .filter((c) => c.method === 'POST' && c.url === UPLOADS)
    .map((c) => JSON.parse(c.body!).request.category);
const lastPut = (calls: ReturnType<typeof stubFetch>) =>
  JSON.parse(calls.findLast((c) => c.method === 'PUT')!.body!);
const firstBundle = (out = 'agentpicks-runs') =>
  join(
    repo.path(out),
    readdirSync(repo.path(out)).find((n) => !n.startsWith('.'))!,
  );
const manifestOf = (dir: string) =>
  JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));

describe('signed-out and pull', () => {
  it.each(['push', 'pull'])(
    'refuses signed-out %s without calling DevTune',
    async (command) => {
      writeSetup('errors', 'from: error-tracking\nstacks: [nextjs]\n');
      const calls = stubFetch({});
      const res = await cli([command], {});
      expect(res.code).toBe(1);
      expect(res.errors[0]).toContain('needs a DevTune sign-in');
      expect(calls).toEqual([]);
    },
  );

  it('refuses symlinked job files or agentpicks dir without touching target', async () => {
    const outside = mkdtempSync(join(tmpdir(), 'agentpicks-outside-'));
    const planted = join(outside, 'planted.yaml');
    const pullErr = async (args: string[]) => {
      mockGet([jobSetup()]);
      const res = await cli(args);
      expect(res.code).not.toBe(0);
      return res.errors.join('\n');
    };
    try {
      symlinkSync(planted, setupPath('add-feature-flags'));
      expect(await pullErr(['pull'])).toContain('symbolic link');
      expect(existsSync(planted)).toBe(false);
      writeFileSync(planted, 'keep\n');
      expect(await pullErr(['pull', '--force'])).toContain('symbolic link');
      expect(readFileSync(planted, 'utf8')).toBe('keep\n');
      rmSync(planted);
      rmSync(repo.path('agentpicks'), { recursive: true, force: true });
      symlinkSync(outside, repo.path('agentpicks'));
      expect(await pullErr(['pull'])).toContain('symbolic link');
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('pulls and validates the reviewed docs job with its edited Use and hosted requests intact', async () => {
    const name = 'add-appointment-reminders';
    mockGet([reviewedJob]);
    const pulled = await cli(['pull', name]);
    expect(pulled.code, pulled.errors.join('\n')).toBe(0);
    const validated = await cli(['validate', name]);
    expect(validated.code, validated.errors.join('\n')).toBe(0);
    const { improve: _absent, ...requests } = reviewedJob.requests;
    expect(readYaml(name)).toMatchObject({
      id: reviewedJob.id,
      requests,
      stacks: ['nextjs'],
      agents: ['codex'],
      tools: { own: { signals: { packages: { npm: ['@lantern/messages'] } } } },
    });
  });

  it('pulls valid linked files, handles sync/remote/local/--force states, and refuses conflicts/orphans', async () => {
    mockGet([jobSetup(), errorTrackingCopySetup()]);
    expect((await cli(['pull'])).code).toBe(0);
    const job = readYaml('add-feature-flags');
    expect(job).toMatchObject({
      id: JOB_ID,
      synced: { setup: hex64('a') },
      job: 'Add feature flags',
      stacks: ['nextjs'],
      agents: ['claude-code'],
    });
    expect(job.synced!.file).toBe(fileDigest(job));
    expect(readYaml('error-tracking')).toEqual({
      id: COPY_ID,
      synced: { setup: hex64('b'), file: expect.any(String) },
      from: 'error-tracking',
      ...templateContent('error-tracking'),
      tools: {
        own: 'sentry',
        others: CATEGORY_TOOLS['error-tracking']!.filter((k) => k !== 'sentry'),
      },
      stacks: ['nextjs'],
      agents: ['claude-code'],
    });
    expect((await cli(['validate'])).code).toBe(0);

    mockGet([jobSetup()]);
    expect((await cli(['pull', 'add-feature-flags'])).lines[0]).toContain(
      'in sync',
    );

    const changed = jobSetup(
      hex64('d'),
      'Add feature flags to this app, behind a settings page.',
    );
    mockGet([changed]);
    expect((await cli(['pull'])).code).toBe(0);
    expect(readYaml('add-feature-flags').synced?.setup).toBe(hex64('d'));

    const path = setupPath('add-feature-flags');
    writeFileSync(
      path,
      readFileSync(path, 'utf8').replace(
        'behind a settings page',
        'for beta users',
      ),
    );
    mockGet([changed], 2);
    expect((await cli(['pull', 'add-feature-flags'])).code).toBe(1);
    expect(readFileSync(path, 'utf8')).toContain('for beta users');
    expect((await cli(['pull', 'add-feature-flags', '--force'])).code).toBe(0);
    expect(readFileSync(path, 'utf8')).not.toContain('for beta users');

    writeSetup('add-feature-flags', 'from: error-tracking\nstacks: [nextjs]\n');
    mockGet([jobSetup()]);
    expect((await cli(['pull'])).code).toBe(1);

    writeSetup(
      'gone',
      'id: 9f000000-0000-4000-8000-000000000000\nfrom: error-tracking\ntools: {own: sentry}\nstacks: [nextjs]\nagents: [claude-code]\n',
    );
    mockGet([errorTrackingCopySetup()]);
    const orphanPull = await cli(['pull', 'gone']);
    expect(orphanPull.code).toBe(1);
    mockGet([errorTrackingCopySetup()]);
    expect((await cli(['push', 'gone'])).errors).toEqual(orphanPull.errors);

    const NEW_ID = '1a000000-0000-4000-8000-000000000009';
    const newCalls = mockGet([errorTrackingCopySetup()], 1, [
      savedSetup(NEW_ID, 'error-tracking-copy-2', hex64('c')),
    ]);
    expect(
      (await cli(suggestedCommand(orphanPull.errors.join('\n')))).code,
    ).toBe(0);
    expect(lastPut(newCalls)).toMatchObject({ new_job: true });
    expect(readYaml('gone')).toMatchObject({
      id: NEW_ID,
      synced: { setup: hex64('c') },
    });
  });
});

describe('agentpicks push and push --link', () => {
  const FLAGS_YAML = `job: Add feature flags\nrequests:\n  add: Add feature flags to this app, and put a new checkout page behind one.\n  recommend: Recommend a feature flag service for this app.\ntools:\n  own:\n    key: acme-flags\n    name: Acme Flags\n    domain: acme.dev\n    signals:\n      packages:\n        npm: ['@acme/flags']\n      configNames: [ACME_FLAGS_KEY]\nstacks: [nextjs]\nagents: [claude-code]\n`;

  it('pushes local edits preserving comments/server-only fields and refuses job_changed conflicts', async () => {
    await pulled([jobSetup()]);
    mockGet([jobSetup()]);
    expect((await cli(['push', 'add-feature-flags'])).lines[0]).toContain(
      'nothing to push',
    );

    const path = setupPath('add-feature-flags');
    writeFileSync(
      path,
      `# Our flags job\n${readFileSync(path, 'utf8').replace('checkout page', 'cart page')}`,
    );
    const after = jobSetup(
      hex64('e'),
      'Add feature flags to this app, and put a new cart page behind one.',
    );
    const calls = mockGet([jobSetup()], 1, [
      savedSetup(JOB_ID, 'job-add-feature-flags', hex64('e')),
    ]);
    expect((await cli(['push', 'add-feature-flags'])).code).toBe(0);
    expect(lastPut(calls)).toMatchObject({
      line: 'Add feature flags',
      building_blocks: { packages: { npm: ['unleash'] }, codePatterns: [] },
      snapshot_digest: hex64('a'),
      job: JOB_ID,
      agent_models: [{ agent: 'claude_code', model: 'claude-opus-5-5' }],
    });
    expect(readFileSync(path, 'utf8')).toMatch(/^# Our flags job\n/);
    expect(readYaml('add-feature-flags').synced?.setup).toBe(hex64('e'));

    mockGet([after]);
    expect((await cli(['list'])).lines[1]).toContain('both   in sync');

    writeFileSync(path, readFileSync(path, 'utf8').replace('cart', 'billing'));
    mockGet([after], 1, [refused(409, 'job_changed', 'Changed.')]);
    expect((await cli(['push', 'add-feature-flags'])).code).toBe(1);
    expect(readYaml('add-feature-flags').synced?.setup).toBe(hex64('e'));

    const seen = mockGet([jobSetup(hex64('f'))]);
    expect((await cli(['push'])).code).toBe(1);
    expect(seen.map((c) => c.method)).toEqual(['GET']);
  });

  it('saves new jobs with null digest, links idempotent retries, and refuses differing files', async () => {
    writeSetup('flags', FLAGS_YAML);
    const made = {
      ...jobSetup(),
      competitor_tool_keys: [],
      tools: [jobSetup().tools[0]],
      agent_models: [{ agent: 'claude_code', model: 'claude-sonnet-5-5' }],
    };
    const calls = mockGet([], 1, [
      savedSetup(JOB_ID, 'job-add-feature-flags', hex64('a')),
    ]);
    expect((await cli(['push', 'flags'])).code).toBe(0);
    expect(lastPut(calls).snapshot_digest).toBeNull();
    expect(readYaml('flags')).toMatchObject({
      id: JOB_ID,
      synced: { setup: hex64('a') },
    });

    const variants: [string, unknown][] = [
      [FLAGS_YAML, made],
      [
        FLAGS_YAML.replace('domain: acme.dev', 'domain: Acme.DEV').replace(
          '      configNames: [ACME_FLAGS_KEY]\n',
          '      configNames: [ACME_FLAGS_KEY]\n      importPatterns: []\n      brandDomains: []\n      aliases: []\n',
        ),
        {
          ...made,
          tools: [
            {
              ...made.tools[0]!,
              signals: { ...FLAGS_SIG, frameworkBuiltIn: false },
            },
          ],
        },
      ],
      [
        FLAGS_YAML.replace('stacks: [nextjs]', 'stacks: [express, nextjs]'),
        {
          ...made,
          environments: [
            NEXTJS_ENV,
            { id: 'e0000000-0000-4000-8000-000000000002', slug: 'express' },
          ],
        },
      ],
    ];
    for (const [yaml, serverJob] of variants) {
      writeSetup('flags', yaml);
      mockGet([serverJob], 2, [refused(409, 'job_changed', 'Changed.')]);
      const retry = await cli(['push', 'flags']);
      expect(retry.code, retry.errors.join('\n')).toBe(0);
      expect(readYaml('flags').id).toBe(JOB_ID);
    }

    writeSetup('flags', FLAGS_YAML.replace('checkout page', 'cart page'));
    mockGet([made], 2, [refused(409, 'job_changed', 'Changed.')]);
    const other = await cli(['push', 'flags']);
    expect(other.code).toBe(1);
    expect(suggestedCommands(other.errors[0]!)).toEqual([
      ['push', 'flags', '--link', '--job', JOB_ID],
      ['push', 'flags', '--new'],
    ]);
  });

  it('push --link reports changed fields, preserves held agents/stacks when omitted, and links identical files', async () => {
    const heldCheck = {
      ...errorTrackingCopySetup(),
      agent_models: [
        { agent: 'claude_code', model: 'claude-sonnet-5-5' },
        { agent: 'codex', model: 'gpt-6.1-sol' },
      ],
      check: {
        default: true,
        command: 'npm run check',
        timeout: null,
        files: ['package.json'],
      },
    };
    writeSetup(
      'errors',
      'from: error-tracking\ntools: {own: sentry}\nstacks: [nextjs]\nagents: [codex, claude-code]\ncheck:\n  command: npm test\n',
    );
    const calls1 = mockGet([heldCheck], 1, [
      savedSetup(COPY_ID, 'error-tracking-copy', hex64('c')),
    ]);
    const r1 = await cli(['push', 'errors', '--link']);
    expect(r1.code).toBe(0);
    expect(r1.lines[0]).toContain('changes check.command.');
    expect(lastPut(calls1).check).toEqual({
      default: true,
      command: 'npm test',
      timeout: null,
    });

    const heldCodex = {
      ...errorTrackingCopySetup(),
      agent_models: [{ agent: 'codex', model: 'gpt-6.1-sol' }],
    };
    writeSetup(
      'errors',
      'from: error-tracking\nrequests:\n  use: Add Sentry to this app.\ntools: {own: sentry}\nrepo: .\n',
    );
    mockGet([heldCodex]);
    expect(
      suggestedCommands((await cli(['push', 'errors'])).errors[0]!),
    ).toEqual([
      ['push', 'errors', '--link', '--job', COPY_ID],
      ['push', 'errors', '--new'],
    ]);
    const calls2 = mockGet([heldCodex], 1, [
      savedSetup(COPY_ID, 'error-tracking-copy', hex64('c')),
    ]);
    const r2 = await cli(['push', 'errors', '--link']);
    expect(r2.code).toBe(0);
    expect(r2.lines[0]).toContain('changes requests.use.');
    expect(lastPut(calls2)).toMatchObject({
      job: COPY_ID,
      agent_models: [{ agent: 'codex', model: 'gpt-6.1-sol' }],
      environment_ids: [NEXTJS_ENV.id],
    });

    writeSetup(
      'errors',
      "from: error-tracking\nrequests:\n  use: Add Acme Errors to this app.\ntools:\n  own:\n    key: acme-errors\n    name: Acme Errors\n    signals:\n      packages:\n        npm: ['@acme/errors']\nstacks: [nextjs]\nagents: [claude-code]\n",
    );
    mockGet([errorTrackingCopySetup()], 1, [
      savedSetup(COPY_ID, 'error-tracking-copy', hex64('c')),
    ]);
    expect((await cli(['push', 'errors', '--link'])).lines[0]).toContain(
      'changes tools.own, tools, requests.use.',
    );

    for (const [checkYaml, heldChk, expected] of [
      [
        '',
        { command: 'npm run check', files: ['package.json'] },
        'check.command, check.files',
      ],
      [
        'check:\n  command: npm test\n  files: []\n',
        { command: 'npm test', files: [] },
        null,
      ],
      [
        'check:\n  keys: [{name: ACME_API_KEY, hosts: [api.acme.com]}]\n',
        { command: null, keys: ['ACME_API_KEY', 'OTHER_KEY'] },
        'check.keys',
      ],
      [
        'check:\n  keys: [{name: ACME_API_KEY, hosts: [api.acme.com]}]\n  working_call: {label: Sent, host: api.acme.com}\n',
        {
          command: null,
          keys: ['ACME_API_KEY'],
          working_call: {
            label: 'Sent',
            host: 'api.acme.com',
            method: null,
            path_prefix: null,
            status: '2xx',
            counts: 'run',
          },
        },
        null,
      ],
    ] as const) {
      const held = {
        ...errorTrackingCopySetup(),
        requests: {
          ...errorTrackingCopySetup().requests,
          use: 'Add Sentry to this app.',
        },
        check: { default: true, timeout: null, ...heldChk },
      };
      writeSetup(
        'errors',
        `from: error-tracking\nrequests:\n  use: Add Sentry to this app.\ntools: {own: sentry}\nstacks: [nextjs]\nagents: [claude-code]\n${checkYaml}`,
      );
      mockGet([held], 1, [
        savedSetup(COPY_ID, 'error-tracking-copy', hex64('c')),
      ]);
      const r = await cli(['push', 'errors', '--link']);
      expect(r.code).toBe(0);
      expect(r.lines[0]).toContain(
        expected ? `changes ${expected}.` : 'which DevTune already holds.',
      );
    }
  });

  it('saves copies with own/catalogue tools, keeps/revives omitted requests, and forwards API refusals', async () => {
    writeSetup(
      'errors',
      'from: error-tracking\ntools: {own: sentry}\nstacks: [nextjs]\nagents: [codex]\n',
    );
    const calls1 = mockGet([], 1, [
      savedSetup(COPY_ID, 'error-tracking-copy', hex64('b')),
    ]);
    expect((await cli(['push', 'errors'])).code).toBe(0);
    expect(lastPut(calls1)).toEqual({
      line: ERRORS.name,
      common_job: 'error-tracking',
      requests: Object.fromEntries(
        ERRORS.prompts.map((p) => [p.intent, p.text]),
      ),
      tools: CATEGORY_TOOLS['error-tracking']!.map((tool_key) => ({
        tool_key,
      })),
      own_tool_key: 'sentry',
      competitor_tool_keys: [],
      environment_ids: [NEXTJS_ENV.id],
      agent_models: [{ agent: 'codex', model: 'gpt-6.2-sol' }],
      snapshot_digest: null,
    });

    writeSetup(
      'errors',
      'from: error-tracking\nrequests:\n  add: Add error tracking to this app and its workers.\nstacks: [nextjs]\nagents: [codex]\n',
    );
    mockGet([], 1, [refused(400, 'names_tool', "Requests can't name a tool.")]);
    const ref = await cli(['push', 'errors']);
    expect(ref.code).toBe(1);
    expect(ref.errors).toEqual(["Requests can't name a tool."]);

    writeSetup(
      'errors',
      "from: error-tracking\ntools:\n  own:\n    key: acme-errors\n    name: Acme Errors\n    signals:\n      packages:\n        npm: ['@acme/errors']\nstacks: [nextjs]\nagents: [codex]\n",
    );
    const ownCalls = mockGet([], 1, [
      savedSetup(COPY_ID, 'error-tracking-copy', hex64('b')),
    ]);
    expect((await cli(['push', 'errors'])).code).toBe(0);
    const sent = lastPut(ownCalls) as { tools: { tool_key: string }[] };
    const mapped = devtuneSetupFile({
      ...errorTrackingCopySetup(),
      own_tool_key: 'acme-errors',
      tools: [
        ...sent.tools
          .filter((t) => t.tool_key !== 'acme-errors')
          .map((t) => toolObj(t.tool_key, t.tool_key)),
        toolObj('acme-errors', 'Acme Errors', null, {
          ...EMPTY_SIG,
          packages: { npm: ['@acme/errors'] },
        }),
      ],
      agent_models: [{ agent: 'codex', model: 'gpt-6.1-sol' }],
    });
    const { job: _j, requests: _r, ...pushed } = readYaml('errors');
    expect('file' in mapped && fileDigest(mapped.file)).toBe(
      fileDigest(pushed),
    );

    rmSync(setupPath('errors'));
    await pulled([ownToolCopy()]);
    const p = setupPath('error-tracking-setup');
    writeFileSync(
      p,
      readFileSync(p, 'utf8')
        .replace('ACME_ERRORS_KEY', 'ACME_ERRORS_TOKEN')
        .replace('- rollbar', '- clerk'),
    );
    const editCalls = mockGet([ownToolCopy()], 1, [
      savedSetup(COPY_ID, 'error-tracking-copy', hex64('e')),
    ]);
    expect((await cli(['push', 'error-tracking-setup'])).code).toBe(0);
    expect(lastPut(editCalls)).toMatchObject({
      job: COPY_ID,
      requests: { hosted: 'omitted' },
      competitor_tool_keys: ['sentry', 'clerk'],
      tools: expect.arrayContaining([{ tool_key: 'clerk' }]),
    });

    writeFileSync(p, readFileSync(p, 'utf8').replace('  hosted: null\n', ''));
    const revCalls = mockGet([ownToolCopy(hex64('e'))], 1, [
      savedSetup(COPY_ID, 'error-tracking-copy', hex64('f')),
    ]);
    expect((await cli(['push', 'error-tracking-setup'])).code).toBe(0);
    expect(lastPut(revCalls).requests).toMatchObject({
      hosted: ERRORS.prompts.find((pr) => pr.intent === 'hosted')!.text,
    });
  });

  it('emits per-file --json outcomes (pushed, refused, in_sync, partial-on-throw) and handles check retries, keys, and working_call migration', async () => {
    // --json per-file summary & pre-throw partial output
    writeSetup(
      'errors',
      'from: error-tracking\nstacks: [nextjs]\nagents: [claude-code, muse-code]\n',
    );
    writeSetup('broken', 'from: error-tracking\nstacks: [nextjs]\nruns: 0\n');
    stubFetch({
      [`GET ${SETUPS}`]: [setupList([], ['muse_code'])],
      [`PUT ${SETUPS}`]: [
        savedSetup(COPY_ID, 'error-tracking-copy', hex64('b')),
      ],
    });
    const j1 = await cli(['push', '--json']);
    expect(j1.code).toBe(1);
    expect(j1.errors).toEqual([]);
    expect(JSON.parse(j1.lines[0]!).jobs).toMatchObject([
      { name: 'broken', result: 'refused', id: null },
      {
        name: 'errors',
        result: 'pushed',
        id: COPY_ID,
        localOnly: ['muse-code'],
        problem: null,
      },
    ]);
    stubFetch({
      [`GET ${SETUPS}`]: [
        setupList(
          [
            {
              ...errorTrackingCopySetup(hex64('b'), COPY_ID),
              requests: {},
              tools: [],
              own_tool_key: null,
              environments: [],
              agent_models: [],
            },
          ],
          ['muse_code'],
        ),
      ],
    });
    const j2 = await cli(['push', 'errors', '--json']);
    expect(JSON.parse(j2.lines.join('\n')).jobs).toMatchObject([
      { name: 'errors', result: 'in_sync', id: COPY_ID },
    ]);
    rmSync(setupPath('broken'));
    rmSync(setupPath('errors'));
    writeSetup(
      'a-errors',
      'from: error-tracking\nstacks: [nextjs]\nagents: [codex]\n',
    );
    writeSetup(
      'b-errors',
      'from: error-tracking\nstacks: [express]\nagents: [codex]\n',
    );
    stubFetch({
      [`GET ${SETUPS}`]: [setupList([])],
      [`PUT ${SETUPS}`]: [
        savedSetup(COPY_ID, 'error-tracking-copy', hex64('b')),
        new TypeError('fetch failed'),
      ],
    });
    const j3 = await cli(['push', '--json']);
    expect(j3.code).toBe(1);
    expect(JSON.parse(j3.lines.join('\n')).jobs).toMatchObject([
      { name: 'a-errors', result: 'pushed', id: COPY_ID },
    ]);
    rmSync(setupPath('a-errors'));
    rmSync(setupPath('b-errors'));

    // Check fallback on generic 400 vs named refusal; unsynced check kept across pull --force; lost-save check.default=false
    const USE = 'Add error tracking to this app with Sentry.';
    const chkYaml = (chk: string) =>
      `from: error-tracking\ntools:\n  own: sentry\nrequests:\n  use: ${USE}\n${chk}stacks: [nextjs]\nagents: [claude-code]\n`;
    const copyChk = (check?: unknown, digest = hex64('b')) => ({
      ...errorTrackingCopySetup(digest, COPY_ID),
      requests: { ...errorTrackingCopySetup().requests, use: USE },
      ...(check === undefined ? {} : { check }),
    });
    writeSetup('errors', chkYaml('check:\n  command: npm test\n'));
    const refCalls = mockGet([], 1, [
      refused(400, 'use_request_tool', 'Must name your tool.'),
    ]);
    expect((await cli(['push'])).code).toBe(1);
    expect(refCalls.filter((c) => c.method === 'PUT')).toHaveLength(1);

    const retryCalls = mockGet([], 1, [
      {
        status: 400,
        body: { error: 'bad_request', message: 'Pass fields.', status: 400 },
      },
      savedSetup(COPY_ID, 'error-tracking-copy', hex64('c')),
    ]);
    expect((await cli(['push'])).code).toBe(0);
    const [p1, p2] = retryCalls
      .filter((c) => c.method === 'PUT')
      .map((c) => JSON.parse(c.body!));
    expect(p1.check).toEqual({
      default: true,
      command: 'npm test',
      timeout: null,
    });
    expect(p2).not.toHaveProperty('check');
    const heldNoChk = copyChk(undefined, hex64('c'));
    mockGet([heldNoChk], 3);
    expect((await cli(['pull'])).code).toBe(1);
    expect((await cli(['pull', '--force'])).code).toBe(0);
    expect(readYaml('errors').check).toEqual({ command: 'npm test' });
    expect((await cli(['list'])).lines.join('\n')).toContain('local changed');
    mockGet([heldNoChk]);
    expect((await cli(['run', 'errors', '--only', 'use'])).code).toBe(1);

    for (const [heldCheck, state] of [
      [{ default: true, command: null, timeout: null }, null],
      [{ default: false, command: null, timeout: null }, 'in sync'],
      [undefined, 'local changed'],
    ] as const) {
      writeSetup('errors', chkYaml('check:\n  default: false\n'));
      const saved = copyChk(heldCheck);
      mockGet([saved], 2, [refused(409, 'job_changed', 'Changed.')]);
      expect((await cli(['push'])).code).toBe(state ? 0 : 1);
      if (state) {
        mockGet([saved]);
        expect((await cli(['list'])).lines.join('\n')).toContain(state);
      }
    }

    // finish_line -> working_call migration + attached/detached keys round-trip
    const own = { name: 'ACME_API_KEY', hosts: ['api.acme.com'] };
    const line = { label: 'Sent', host: 'api.acme.com' };
    writeSetup(
      'errors',
      chkYaml(`check: ${JSON.stringify({ keys: [own], finish_line: line })}\n`),
    );
    mockGet([], 1, [savedSetup(COPY_ID, 'error-tracking-copy', hex64('b'))]);
    expect((await cli(['push'])).code).toBe(0);
    expect(readYaml('errors').check).toEqual({
      keys: [own],
      working_call: line,
    });

    const remoteLine = {
      label: 'Sent',
      host: 'api.other.com',
      method: null,
      path_prefix: null,
      status: '2xx',
      counts: 'run',
    };
    const attached = copyChk(
      {
        default: true,
        command: null,
        timeout: null,
        keys: ['ACME_API_KEY', 'OTHER_KEY'],
        working_call: remoteLine,
      },
      hex64('c'),
    );
    mockGet([attached]);
    expect((await cli(['pull', 'errors'])).code).toBe(0);
    expect(readYaml('errors').check).toEqual({
      keys: [own, 'OTHER_KEY'],
      working_call: { label: 'Sent', host: 'api.other.com' },
    });
    writeFileSync(
      setupPath('errors'),
      readFileSync(setupPath('errors'), 'utf8').replace(USE, `${USE} Log all.`),
    );
    const pushKeys = mockGet([attached], 1, [
      savedSetup(COPY_ID, 'error-tracking-copy', hex64('d')),
    ]);
    expect((await cli(['push', 'errors'])).code).toBe(0);
    expect(lastPut(pushKeys).check).toMatchObject({
      keys: ['ACME_API_KEY', 'OTHER_KEY'],
      working_call: remoteLine,
    });
    mockGet([
      copyChk(
        {
          default: true,
          command: null,
          timeout: null,
          keys: [],
          working_call: null,
        },
        hex64('e'),
      ),
    ]);
    expect((await cli(['pull', 'errors'])).code).toBe(0);
    expect(readYaml('errors').check).toBeUndefined();
  });
});

describe('agentpicks run, linked to DevTune and run --from', () => {
  it('preserves local-only Muse Code, refuses custom DevTune job by name, and handles unrecognised/name-only tools', async () => {
    const museCtx = makeCtx(
      { ...DEVTUNE_ENV, META_API_KEY: 'meta-key-0000000000' },
      {
        commands: { ...CLAUDE_CMD, muse: 'Muse Code 1.4.25 (1.4.25-R9361.1)' },
        transcript: MUSE_TX,
      },
    );
    expect(
      await main(
        [
          'init',
          '--from',
          'error-tracking',
          '--tool',
          'sentry',
          '--competitors',
          'bugsnag',
          '--stack',
          'nextjs',
          '--agent',
          'muse,claude',
          '--runs',
          '1',
          '--use',
          'none',
          '--name',
          'errors',
          '--yes',
        ],
        museCtx,
      ),
    ).toBe(0);
    stubFetch({
      [`GET ${SETUPS}`]: [setupList([], ['muse_code'])],
      [`PUT ${SETUPS}`]: [
        savedSetup(COPY_ID, 'error-tracking-copy', hex64('b')),
      ],
    });
    expect((await cli(['push', 'errors'])).code).toBe(0);
    stubFetch({
      [`GET ${SETUPS}`]: [
        setupList([errorTrackingCopySetup(hex64('c'))], ['muse_code']),
      ],
    });
    expect((await cli(['pull', 'errors'])).code).toBe(0);
    expect(readYaml('errors').agents).toEqual(['claude-code', 'muse-code']);

    mockGet([jobSetup()]);
    const byName = await cli(['run', 'add-feature-flags', '--stack', 'nextjs']);
    expect(byName.code).toBe(1);
    expect(byName.errors[0]).toContain('agentpicks pull add-feature-flags');
    expect(existsSync(repo.path('agentpicks-runs'))).toBe(false);

    const job = jobSetup();
    const withPosthog = {
      ...job,
      tools: [job.tools[0]!, toolObj('posthog', 'PostHog', 'posthog.com')],
      competitor_tool_keys: ['posthog'],
    };
    mockGet([withPosthog], 3, undefined, uploadReplies(1));
    expect((await cli(['pull', 'add-feature-flags'])).code).toBe(0);
    expect(
      (await cli(['run', 'add-feature-flags', '--stack', 'nextjs'])).code,
    ).toBe(0);
    expect(manifestOf(firstBundle()).setup).toMatchObject({
      name: 'add-feature-flags',
      id: JOB_ID,
      unrecognised: ['posthog'],
    });

    const nameOnly = {
      ...job,
      tools: [
        job.tools[0]!,
        toolObj(
          'cloudflare-bot-analytics',
          'Cloudflare Bot Analytics',
          'cloudflare.com',
          {
            ...EMPTY_SIG,
            brandDomains: ['cloudflare.com'],
            aliases: ['CF Bot Analytics'],
          },
        ),
      ],
      competitor_tool_keys: ['cloudflare-bot-analytics'],
    };
    mockGet([nameOnly], 4, undefined, uploadReplies(1));
    expect((await cli(['pull', 'add-feature-flags', '--force'])).code).toBe(0);
    expect(
      (await cli(['run', 'add-feature-flags', '--stack', 'nextjs'])).code,
    ).toBe(0);
    expect((await cli(['push', 'add-feature-flags'])).lines[0]).toContain(
      'nothing to push',
    );
  });

  it('files linked/unlinked runs, enforces sync before Docker, and links kept bundles after push', async () => {
    await pulled([jobSetup()]);
    const linkedCalls = mockGet([jobSetup()], 1, undefined, uploadReplies(1));
    expect((await cli(['run', 'add-feature-flags'])).code).toBe(0);
    expect(uploadedCategory(linkedCalls)).toEqual(['job-add-feature-flags']);

    writeSetup('plain-err', 'from: error-tracking\nstacks: [nextjs]\n');
    const plainCalls = mockGet([jobSetup()], 1, undefined, uploadReplies(1));
    expect((await cli(['run', 'plain-err'])).code).toBe(0);
    expect(uploadedCategory(plainCalls)).toEqual(['error-tracking']);

    const path = setupPath('add-feature-flags');
    mockGet([jobSetup(hex64('d'))]);
    expect((await cli(['run', 'add-feature-flags'])).code).toBe(1);

    writeFileSync(path, readFileSync(path, 'utf8').replace('checkout', 'cart'));
    mockGet([jobSetup()]);
    expect((await cli(['run', 'add-feature-flags'])).code).toBe(1);

    stubFetch({});
    expect(
      (
        await cli([
          'run',
          'add-feature-flags',
          '--no-upload',
          '--out',
          'unpushed-out',
        ])
      ).code,
    ).toBe(0);
    const unpushedDir = firstBundle('unpushed-out');
    expect(manifestOf(unpushedDir).setup).toMatchObject({
      id: JOB_ID,
      unpushed: true,
    });

    mockGet([jobSetup()]);
    const upRefused = await cli(['upload', unpushedDir]);
    expect(upRefused.code).toBe(1);
    expectNamesRun(upRefused.errors[0], unpushedDir);
    expect(suggestedCommand(upRefused.errors[0]!)).toEqual([
      'push',
      'add-feature-flags',
    ]);

    const pushed = jobSetup(
      hex64('c'),
      'Add feature flags to this app, and put a new cart page behind one.',
    );
    mockGet([jobSetup()], 1, [
      savedSetup(JOB_ID, 'job-add-feature-flags', hex64('c')),
    ]);
    expect((await cli(['push', 'add-feature-flags'])).code).toBe(0);
    const afterPush = mockGet([pushed], 1, undefined, uploadReplies(1));
    expect((await cli(['upload', unpushedDir])).code).toBe(0);
    expect(uploadedCategory(afterPush)).toEqual(['job-add-feature-flags']);

    writeSetup(
      'dup-flags',
      "job: Add feature flags\nrequests:\n  add: Add feature flags to this app.\n  recommend: Recommend a feature flag service for this app.\ntools:\n  own: {key: acme-flags, name: Acme Flags, signals: {packages: {npm: ['@acme/flags']}}}\nstacks: [nextjs]\nagents: [claude-code]\n",
    );
    mockGet([pushed]);
    const dupRun = await cli(['run', 'dup-flags']);
    expect(dupRun.code).toBe(1);
    expect(dupRun.errors.join('\n')).toContain(
      'agentpicks/add-feature-flags.yaml',
    );

    writeSetup(
      'gone',
      "id: 9f000000-0000-4000-8000-000000000000\njob: Add feature flags\nrequests:\n  add: Add feature flags to this app.\ntools:\n  own: {key: acme-flags, name: Acme Flags, signals: {packages: {npm: ['@acme/flags']}}}\nstacks: [nextjs]\n",
    );
    mockGet([], 2);
    expect((await cli(['run', 'gone'])).code).toBe(1);
    expect((await cli(['run', 'payments'])).code).toBe(1);
  });

  it('names push --link across push/use/upload, files kept runs after linking, and guards crafted bundle paths', async () => {
    const held = {
      ...errorTrackingCopySetup(),
      check: { default: true, command: null, timeout: null, files: [] },
    };
    const unlinkedYaml =
      'from: error-tracking\nrequests:\n  use: Add Sentry to this app, and report its errors to Sentry.\ntools: {own: sentry}\nstacks: [nextjs]\nagents: [claude-code]\ncheck:\n  command: npm test\n  files: [package.json]\n';
    writeSetup('error-tracking', unlinkedYaml);

    mockGet([held]);
    const pushRes = await cli(['push', 'error-tracking']);
    expect(pushRes.code).toBe(1);
    mockGet([held]);
    const useRes = await cli(['run', 'error-tracking', '--only', 'use']);
    expect(useRes.code).toBe(1);

    stubFetch({});
    expect(
      (
        await cli([
          'run',
          'error-tracking',
          '--only',
          'use',
          '--no-check',
          '--no-upload',
          '--out',
          'kept-use',
        ])
      ).code,
    ).toBe(0);
    const useDir = firstBundle('kept-use');
    mockGet([held]);
    const upUseRefused = await cli(['upload', useDir]);
    expect(upUseRefused.code).toBe(1);

    const mPath = join(useDir, 'manifest.json');
    const orig = readFileSync(mPath, 'utf8');
    const crafted = JSON.parse(orig);
    crafted.setup.name = crafted.setup.path = '/dev/zero';
    writeFileSync(mPath, JSON.stringify(crafted));
    expect((await cli(['upload', useDir])).errors[0]).toContain('/dev/zero');
    writeFileSync(mPath, orig);

    for (const said of [pushRes.errors, useRes.errors, upUseRefused.errors]) {
      writeSetup('error-tracking', unlinkedYaml);
      mockGet([held], 1, [
        savedSetup(COPY_ID, 'error-tracking-copy', hex64('c')),
      ]);
      expect((await cli(suggestedCommand(said.join('\n')))).code).toBe(0);
      expect(readYaml('error-tracking')).toMatchObject({
        id: COPY_ID,
        synced: { setup: hex64('c') },
      });
    }

    const filed = mockGet(
      [{ ...held, snapshot_digest: hex64('c') }],
      1,
      undefined,
      uploadReplies(1),
    );
    expect((await cli(['upload', useDir])).code).toBe(0);
    expect(uploadedCategory(filed)).toEqual(['error-tracking-copy']);
  });

  it('run --from runs locally with zero DevTune calls and refuses under AGENTPICKS_REQUIRE_UPLOAD', async () => {
    const argv = ['run', '--from', 'error-tracking', '--stack', 'nextjs'];
    for (const [env, extra] of [
      [DEVTUNE_ENV, []],
      [{}, []],
      [DEVTUNE_ENV, ['--no-upload']],
    ] as [Record<string, string>, string[]][]) {
      const calls = stubFetch({});
      const res = await cli([...argv, ...extra], env);
      expect(res.code).toBe(0);
      expect(calls).toEqual([]);
      expect(res.lines.join('\n')).not.toMatch(/upload \.\/agentpicks-runs/);
    }
    for (const env of [DEVTUNE_ENV, {}]) {
      const calls = stubFetch({});
      const res = await cli(argv, { ...env, AGENTPICKS_REQUIRE_UPLOAD: '1' });
      expect(res.code).toBe(1);
      expect(calls).toEqual([]);
      expect(res.errors[0]).toContain('AGENTPICKS_REQUIRE_UPLOAD');
    }
  });
});
