/**
 * ABOUTME: Covers `pushRequest` payload shaping, common-job template filling & refusals on push/pull,
 * competitor caps, request overrides & omissions (`improve`, `add`, `use`), `check` / `check.files`
 * round-trips, `runDigest` stability, and full vs compact pull shapes.
 */
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';

import { findCategoryRequests } from '../catalogue/categories';
import { CATEGORY_TOOLS } from '../catalogue/category-tools.generated';
import { fileDigest, runDigest } from '../setup/digest';
import { devtuneSetupFile, devtuneSetupNames } from '../setup/link';
import { resolveSetup } from '../setup/resolve';
import { SETUP_MAX_COMPETITORS } from '../setup/rules';
import { templateContent } from '../setup/template';
import type { DevtuneSetup, DevtuneSetupList } from './devtune-setups';
import { UsageError } from './errors';
import {
  refused,
  savedSetup,
  SETUPS,
  setupList,
  stubFetch,
} from './fake-devtune';
import { fakeHost } from './fake-host';
import { main } from './main';
import { templateFill } from './push-fill';
import { pushRequest } from './push-payload';
import {
  createCliContext,
  DEVTUNE_ENV,
  hex64,
  NEXTJS_ENV,
  gitRepoFixture,
} from './test-utils/cli-harness';

const COPY_ID = '1a000000-0000-4000-8000-000000000002';
const BOARD = CATEGORY_TOOLS['error-tracking']!;
const OTHERS = BOARD.filter((k) => k !== 'sentry');
const ERRORS = findCategoryRequests('error-tracking')!;
const ERRORS_REQUESTS = Object.fromEntries(
  ERRORS.prompts.map((p) => [p.intent, p.text]),
);

const LIST: DevtuneSetupList = {
  jobs: [],
  catalogue: {
    common_jobs: [{ slug: 'error-tracking' }, { slug: 'ci' }],
    environments: [{ id: 'env-1', slug: 'nextjs' }],
    agents: [
      { agent: 'codex', models: ['gpt-6.1-sol'], included_in_plan: true },
    ],
  },
};

const linked = (
  competitors: string[],
  extra: Partial<DevtuneSetup> = {},
): DevtuneSetup => ({
  id: 'setup-1',
  slug: 'error-tracking',
  name: 'Error tracking',
  kind: 'common',
  common_job: 'error-tracking',
  snapshot_digest: hex64('a'),
  requests: {},
  tools: competitors.map((tool_key) => ({
    tool_key,
    display_name: tool_key,
    brand_domain: null,
    signals: null,
  })),
  own_tool_key: null,
  competitor_tool_keys: competitors,
  environments: [{ id: 'env-1', slug: 'nextjs' }],
  agent_models: [{ agent: 'codex', model: 'gpt-6.1-sol' }],
  building_blocks: null,
  ...extra,
});

const OWN = {
  key: 'acme-errors',
  name: 'Acme Errors',
  signals: { packages: { npm: ['@acme/errors'] } },
};
const BASE_FILE = {
  from: 'error-tracking',
  tools: { own: OWN, competitors: ['clerk'] },
  stacks: ['nextjs'],
  agents: ['codex'],
};

describe('pushRequest payloads, request overrides, and check/files round-trips', () => {
  it('enforces competitor cap, shapes new/linked copies, guards public common jobs & unheld catalogue entries', () => {
    const seven = BOARD.slice(0, SETUP_MAX_COMPETITORS + 1);
    for (const current of [null, linked(BOARD.slice(0, 2))])
      expect(() =>
        pushRequest(
          { from: 'error-tracking', tools: { competitors: [...seven] } },
          current,
          LIST,
          'errors.yaml',
        ),
      ).toThrow(UsageError);
    expect(
      pushRequest(
        { from: 'error-tracking', tools: { competitors: [...BOARD] } },
        linked([...BOARD]),
        LIST,
        'errors.yaml',
      ).body.competitor_tool_keys,
    ).toEqual(BOARD);

    expect(
      pushRequest(
        { ...BASE_FILE, tools: { ...BASE_FILE.tools, others: BOARD } },
        null,
        LIST,
        'errors.yaml',
      ).body,
    ).toMatchObject({
      line: ERRORS.name,
      common_job: 'error-tracking',
      own_tool_key: OWN.key,
      competitor_tool_keys: ['clerk'],
      snapshot_digest: null,
    });

    const pub = linked(['sentry']);
    expect(() => pushRequest(BASE_FILE, pub, LIST, 'errors.yaml')).toThrow(
      /common job itself/i,
    );
    expect(
      pushRequest(
        { ...BASE_FILE, tools: { own: 'sentry' } },
        pub,
        LIST,
        'errors.yaml',
      ).body,
    ).not.toHaveProperty('line');

    for (const key of ['sentry', 'clerk']) {
      for (const field of ['own', 'competitors'] as const) {
        const tools =
          field === 'own'
            ? { own: { ...OWN, key, name: key } }
            : { competitors: [{ ...OWN, key, name: key }] };
        expect(() =>
          pushRequest({ ...BASE_FILE, tools }, null, LIST, 'errors.yaml'),
        ).toThrow(new RegExp(`tools\\.${field}.*${key}`));
      }
    }
    const heldClerk = linked([], {
      kind: 'copy',
      tools: [
        {
          tool_key: 'clerk',
          display_name: 'Clerk',
          brand_domain: null,
          signals: OWN.signals,
        },
      ],
    });
    expect(
      pushRequest(
        {
          ...BASE_FILE,
          tools: { own: { ...OWN, key: 'clerk', name: 'Clerk' } },
        },
        heldClerk,
        LIST,
        'errors.yaml',
      ).body.tools,
    ).toContainEqual(
      expect.objectContaining({ tool_key: 'clerk', display_name: 'Clerk' }),
    );

    const current = linked(['sentry'], {
      kind: 'copy',
      name: 'Errors for our app',
      requests: ERRORS_REQUESTS,
      snapshot_digest: hex64('b'),
      own_tool_key: 'old-errors',
      tools: [
        ...linked(['sentry']).tools,
        {
          tool_key: 'old-errors',
          display_name: 'Old Errors',
          brand_domain: null,
          signals: { packages: { npm: ['@acme/old-errors'] } },
        },
        {
          tool_key: 'hidden',
          display_name: 'Hidden',
          brand_domain: null,
          signals: { packages: {} },
        },
      ],
    });
    const pushed = pushRequest(
      templateFill(
        { ...BASE_FILE, synced: { file: hex64('a'), setup: hex64('a') } },
        current,
      ).file,
      current,
      LIST,
      'errors.yaml',
    );
    expect(pushed.body).toMatchObject({
      line: current.name,
      job: current.id,
      snapshot_digest: hex64('a'),
    });
    for (const tool_key of ['sentry', 'old-errors', 'hidden'])
      expect(pushed.body.tools).toContainEqual(
        expect.objectContaining({ tool_key }),
      );
  });

  it('handles request overrides, omissions, improve/line-only edits, and use/check/check.files round-trips', () => {
    expect(
      pushRequest(
        { ...BASE_FILE, requests: { add: 'Custom add.', hosted: null } },
        null,
        LIST,
        'errors.yaml',
      ).body.requests,
    ).toEqual({
      add: 'Custom add.',
      recommend: ERRORS_REQUESTS.recommend,
      hosted: 'omitted',
    });
    expect(
      pushRequest(
        { ...BASE_FILE, requests: { recommend: null } },
        null,
        LIST,
        'errors.yaml',
      ).body.requests,
    ).toEqual({
      add: ERRORS_REQUESTS.add,
      recommend: 'omitted',
      hosted: ERRORS_REQUESTS.hosted ?? null,
    });

    const ci = findCategoryRequests('ci')!;
    const pubCi = Object.fromEntries(ci.prompts.map((p) => [p.intent, p.text]));
    const ciCopy = linked([], {
      kind: 'copy',
      name: ci.name,
      slug: 'job-ci-copy',
      common_job: 'ci',
      requests: pubCi,
    });
    const pushCi = (
      reqs: Record<string, string | null>,
      held: DevtuneSetup | null,
      extra: Record<string, unknown> = {},
    ) =>
      pushRequest(
        { ...BASE_FILE, from: 'ci', requests: reqs, ...extra },
        held,
        LIST,
        'ci.yaml',
      ).body;
    const imp = 'Improve the checks for the app and its workers.';
    expect(pushCi({}, null).requests).not.toHaveProperty('improve');
    expect(pushCi({ improve: imp }, null).requests).toMatchObject({
      improve: imp,
    });
    expect(pushCi({ improve: null }, null).requests).toMatchObject({
      improve: 'omitted',
    });
    expect(
      pushCi(
        { improve: imp },
        { ...ciCopy, requests: { ...pubCi, improve: imp } },
      ).requests,
    ).not.toHaveProperty('improve');
    expect(
      pushCi({}, { ...ciCopy, requests: { ...pubCi, improve: imp } }).requests,
    ).toMatchObject({ improve: pubCi.improve });
    expect(pushCi({ add: null }, ciCopy)).toMatchObject({
      line: ci.name,
      requests: { add: 'omitted' },
    });
    expect(pushCi({}, ciCopy, { job: 'Run CI for workers' })).toMatchObject({
      line: 'Run CI for workers',
    });

    const USE = 'Add error tracking to this app with Sentry.';
    const COMMAND = 'npm run check:sentry';
    const TOOLS = { own: 'sentry', others: OTHERS };
    const held = (more: Partial<DevtuneSetup> = {}): DevtuneSetup =>
      linked([], {
        tools: linked(BOARD).tools,
        own_tool_key: 'sentry',
        requests: ERRORS_REQUESTS,
        ...more,
      });
    const file = {
      from: 'error-tracking',
      tools: TOOLS,
      requests: { use: USE },
      check: { command: COMMAND, timeout: 120 },
      stacks: ['nextjs'],
      agents: ['codex'],
    };
    const { body } = pushRequest(file, null, LIST, 'agentpicks/acme.yaml');
    expect(body.check).toEqual({
      default: true,
      command: COMMAND,
      timeout: 120,
    });
    expect(
      devtuneSetupFile(
        held({
          requests: { ...ERRORS_REQUESTS, use: USE },
          check: body.check as DevtuneSetup['check'],
        }),
      ),
    ).toMatchObject({
      file: {
        requests: { use: USE },
        check: { command: COMMAND, timeout: 120 },
      },
    });
    expect(devtuneSetupFile(held(), { check: file.check })).toMatchObject({
      file: { check: file.check },
    });
    expect(
      devtuneSetupFile(
        held({ check: { default: true, command: null, timeout: null } }),
        { check: file.check },
      ),
    ).not.toHaveProperty('file.check');

    const dropped = pushRequest(
      { from: 'error-tracking', tools: TOOLS, stacks: ['nextjs'] },
      held({
        requests: { ...ERRORS_REQUESTS, use: USE },
        check: { default: false, command: COMMAND, timeout: 120 },
      }),
      LIST,
      'agentpicks/acme.yaml',
    ).body;
    expect(dropped.requests).toEqual({ use: 'omitted' });
    expect(dropped.check).toEqual({
      default: true,
      command: null,
      timeout: null,
    });

    const listed = {
      ...file,
      check: { ...file.check, files: ['smoke.js', 'test/helpers.js'] },
    };
    const listedBody = pushRequest(
      listed,
      null,
      LIST,
      'agentpicks/acme.yaml',
    ).body;
    expect(
      devtuneSetupFile(
        held({ check: listedBody.check as DevtuneSetup['check'] }),
      ),
    ).toMatchObject({ file: { check: listed.check } });
    const withRemoteFiles = held({
      check: {
        default: true,
        command: COMMAND,
        timeout: 120,
        files: ['smoke.js'],
      },
    });
    expect(
      pushRequest(
        { ...file, check: { command: COMMAND, timeout: 60 } },
        withRemoteFiles,
        LIST,
        'agentpicks/acme.yaml',
      ).body.check,
    ).toEqual({ default: true, command: COMMAND, timeout: 60 });
    expect(
      pushRequest(
        { ...file, check: { ...file.check, files: [] } },
        withRemoteFiles,
        LIST,
        'agentpicks/acme.yaml',
      ).body.check,
    ).toEqual({ default: true, command: COMMAND, timeout: 120, files: [] });
  });
});

describe('common-job template fill, refusals, and full pull', () => {
  const repo = gitRepoFixture('agentpicks-push-template-');
  const setupPath = () => repo.path('agentpicks/errors.yaml');
  const write = (file: object) => writeFileSync(setupPath(), stringify(file));
  const text = () => readFileSync(setupPath(), 'utf8');
  const puts = (calls: ReturnType<typeof stubFetch>) =>
    calls.filter((c) => c.method === 'PUT').map((c) => JSON.parse(c.body!));
  const cli = async (argv: string[]) => {
    const ctx = createCliContext({
      io: fakeHost({ env: DEVTUNE_ENV }),
      cwd: repo.dir(),
      stdinIsTerminal: true,
    });
    return {
      code: await main(argv, ctx),
      lines: ctx.lines,
      errors: ctx.errors,
    };
  };
  const copySetup = (digest = hex64('b')) => ({
    id: COPY_ID,
    slug: 'error-tracking-copy',
    name: 'Error tracking',
    kind: 'copy' as const,
    common_job: 'error-tracking',
    snapshot_digest: digest,
    requests: Object.fromEntries(
      ['add', 'recommend', 'hosted', 'improve'].map((i) => [
        i,
        ERRORS.prompts.find((p) => p.intent === i)?.text ?? null,
      ]),
    ),
    tools: BOARD.map((tool_key) => ({
      tool_key,
      display_name: tool_key === 'sentry' ? 'Sentry' : tool_key,
      brand_domain: tool_key === 'sentry' ? 'sentry.io' : null,
      signals: null,
    })),
    own_tool_key: 'sentry',
    competitor_tool_keys: [],
    environments: [NEXTJS_ENV],
    agent_models: [{ agent: 'codex', model: 'gpt-6.2-sol' }],
    building_blocks: null,
  });
  const SEEDED = {
    from: 'error-tracking',
    ...templateContent('error-tracking'),
    tools: { own: 'sentry', others: OTHERS },
    stacks: ['nextjs'],
    agents: ['codex'],
  };
  const OLDER = {
    from: 'error-tracking',
    tools: { own: 'sentry' },
    stacks: ['nextjs'],
    agents: ['codex'],
  };

  it('fills older compact files on link/in-sync/save, drops omitted tools, preserves custom job lines, and leaves file untouched on refusal', async () => {
    const [dropped, ...kept] = OTHERS;
    write({ ...SEEDED, tools: { own: 'sentry', others: kept } });
    const cDrop = stubFetch({
      [`GET ${SETUPS}`]: [setupList([])],
      [`PUT ${SETUPS}`]: [
        savedSetup(COPY_ID, 'error-tracking-copy', hex64('c')),
      ],
    });
    expect((await cli(['push', 'errors'])).code).toBe(0);
    expect(puts(cDrop)[0].tools).not.toContainEqual({ tool_key: dropped });

    for (const file of [SEEDED, OLDER]) {
      write(file);
      const c = stubFetch({ [`GET ${SETUPS}`]: [setupList([copySetup()])] });
      expect((await cli(['push', 'errors'])).code).toBe(0);
      expect(puts(c)).toEqual([]);
      expect(parse(text())).toMatchObject({
        ...SEEDED,
        id: COPY_ID,
        synced: { setup: hex64('b') },
      });
    }

    write({
      ...OLDER,
      id: COPY_ID,
      synced: { setup: hex64('b'), file: fileDigest(OLDER) },
    });
    const cSync = stubFetch({ [`GET ${SETUPS}`]: [setupList([copySetup()])] });
    expect((await cli(['push', 'errors'])).code).toBe(0);
    expect(puts(cSync)).toEqual([]);
    expect(parse(text())).toMatchObject({
      ...SEEDED,
      synced: { setup: hex64('b'), file: fileDigest(SEEDED) },
    });

    write({
      ...OLDER,
      tools: { own: 'bugsnag', competitors: ['sentry'] },
      id: COPY_ID,
      synced: { setup: hex64('b'), file: hex64('f') },
    });
    stubFetch({
      [`GET ${SETUPS}`]: [setupList([copySetup()])],
      [`PUT ${SETUPS}`]: [
        savedSetup(COPY_ID, 'error-tracking-copy', hex64('c')),
      ],
    });
    expect((await cli(['push', 'errors'])).code).toBe(0);
    expect(parse(text()).tools).toEqual({
      own: 'bugsnag',
      competitors: ['sentry'],
      others: BOARD.filter((k) => k !== 'bugsnag' && k !== 'sentry'),
    });
    expect((await cli(['validate', 'errors'])).code).toBe(0);

    // Refuses invalid template/kind combinations without modifying file or sending PUT
    for (const [file, setup] of [
      [
        { ...SEEDED, job: 'Error tracking for the API' },
        { ...copySetup(), kind: 'common' as const, name: ERRORS.name },
      ],
      [{ ...SEEDED, from: 'transactional-email' }, copySetup()],
      [SEEDED, { ...copySetup(), kind: 'own' as const, common_job: null }],
    ] as const) {
      write({
        ...file,
        id: COPY_ID,
        synced: { setup: hex64('b'), file: hex64('f') },
      });
      const before = text();
      const c = stubFetch({ [`GET ${SETUPS}`]: [setupList([setup])] });
      expect((await cli(['push', 'errors'])).code).toBe(1);
      expect(puts(c)).toEqual([]);
      expect(text()).toBe(before);
    }

    write(OLDER);
    const beforeRef = text();
    stubFetch({
      [`GET ${SETUPS}`]: [setupList([])],
      [`PUT ${SETUPS}`]: [refused(403, 'agent_not_in_plan', 'No Codex.')],
    });
    expect((await cli(['push', 'errors'])).code).toBe(1);
    expect(text()).toBe(beforeRef);
  });

  it('keeps runDigest stable across template fill, resolves older-copy subset as custom, and pulls full files without mtime churn', async () => {
    const withOthers = { ...OLDER, tools: { ...OLDER.tools, others: OTHERS } };
    expect(runDigest(withOthers)).toBe(runDigest(OLDER));
    expect(runDigest(withOthers, 'use')).toBe(runDigest(OLDER, 'use'));
    expect(runDigest({ ...OLDER, ...templateContent('error-tracking') })).toBe(
      runDigest(OLDER),
    );
    expect(
      runDigest({
        ...OLDER,
        tools: { ...OLDER.tools, others: OTHERS.slice(1) },
      }),
    ).not.toBe(runDigest(OLDER));

    const olderCopy = { ...copySetup(), tools: copySetup().tools.slice(0, -1) };
    expect(devtuneSetupNames([olderCopy]).get(COPY_ID)).toBe('error-tracking');
    const pulled = devtuneSetupFile(olderCopy);
    if (!('file' in pulled)) throw new Error(pulled.problem);
    const resolved = resolveSetup(
      'error-tracking',
      pulled.file,
      olderCopy.tools,
    );
    expect('setup' in resolved && resolved.setup.category).toBeNull();

    const held = {
      ...copySetup(),
      requests: {
        ...copySetup().requests,
        use: 'Add error tracking to this app with Sentry.',
      },
    };
    stubFetch({ [`GET ${SETUPS}`]: [setupList([held])] });
    expect((await cli(['pull', 'error-tracking'])).code).toBe(0);
    const pulledPath = repo.path('agentpicks/error-tracking.yaml');
    const fixedTime = new Date('2026-01-01T00:00:00Z');
    utimesSync(pulledPath, fixedTime, fixedTime);
    stubFetch({ [`GET ${SETUPS}`]: [setupList([held])] });
    expect((await cli(['pull', 'error-tracking'])).lines[0]).toContain(
      'in sync',
    );
    const pushCalls = stubFetch({ [`GET ${SETUPS}`]: [setupList([held])] });
    expect((await cli(['push', 'error-tracking'])).lines[0]).toContain(
      'nothing to push',
    );
    expect(puts(pushCalls)).toEqual([]);
    expect(statSync(pulledPath).mtimeMs).toBe(fixedTime.getTime());
    const compact = devtuneSetupFile(held);
    expect(
      'file' in compact && runDigest(parse(readFileSync(pulledPath, 'utf8'))),
    ).toBe('file' in compact && runDigest(compact.file));
  });
});
