/**
 * ABOUTME: Self-run agent credential resolution (env/settings passthrough, endpoint validation,
 * refresh-token/PII stripping, Keychain/missing/expiring refusals, JWT expiry) and DevTune
 * credential states across `run`, `upload`, `push`, `list`, `whoami`, and `logout`.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import type { AgentPlan } from './agent-plan';
import { jwtExpiry, resolveCredentials } from './credentials';
import { NO_PROJECT_HINT } from './devtune-login';
import type { HostAgent } from './discover';
import {
  AgentEndpointError,
  KeychainLoginError,
  LoginExpiringError,
  MissingCredentialsError,
} from './errors';
import {
  completed,
  created,
  SETUPS,
  setupList,
  stubFetch,
  TARGET,
  UPLOADS,
} from './fake-devtune';
import { FAKE_HOME, FAKE_NOW, fakeHost } from './fake-host';
import {
  CONNECTION,
  connection as sessionConnection,
  savedSession,
} from './fake-oauth';
import type { HostIo } from './host';
import { main } from './main';
import {
  ciCopySetup,
  CLAUDE_CMD,
  createCliContext,
  fakeSandboxProvider,
  TEST_KEY,
  gitRepoFixture,
  tempDirFixture,
} from './test-utils/cli-harness';

const NAMES: Record<HostAgent['kind'], string> = {
  claude_code: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  pi: 'Pi',
  antigravity: 'Antigravity CLI',
  muse_code: 'Muse Code',
};
const plan = (
  kind: HostAgent['kind'],
  provider: AgentPlan['provider'] = null,
): AgentPlan => ({
  agent: {
    kind,
    name: NAMES[kind],
    path: `/usr/local/bin/${kind}`,
    version: '1.0.0',
    sandboxVersion: '1.0.0',
    model: 'default',
    modelSource: "the agent's default",
  },
  model: 'm',
  provider,
  modelArg: 'm',
});
const CLAUDE_CREDS = `${FAKE_HOME}/.claude/.credentials.json`;
const CODEX_AUTH = `${FAKE_HOME}/.codex/auth.json`;
const MUSE_AUTH = `${FAKE_HOME}/.config/muse/auth.json`;
const HOUR = 3_600_000;
const jwt = (expMs: number) =>
  `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: expMs / 1000 })).toString('base64url')}.sig`;

describe('agent credentials (Claude Code, Codex, Muse Code, jwtExpiry)', () => {
  it('resolves env/settings keys, strips refresh tokens & PII, validates endpoints/expiry/keyrings, and parses JWT expiry', () => {
    const creds = resolveCredentials(
      plan('claude_code'),
      fakeHost({
        env: { ANTHROPIC_API_KEY: 'sk-ant-env-0000000000' },
        files: {
          [`${FAKE_HOME}/.claude/settings.json`]: JSON.stringify({
            env: {
              ANTHROPIC_AUTH_TOKEN: 'token-from-settings-000',
              ANTHROPIC_BASE_URL: 'http://gateway.internal:8317',
            },
          }),
        },
      }),
    );
    expect(creds.env).toEqual({
      ANTHROPIC_AUTH_TOKEN: 'token-from-settings-000',
      ANTHROPIC_API_KEY: 'sk-ant-env-0000000000',
      ANTHROPIC_BASE_URL: 'http://gateway.internal:8317',
    });
    expect(creds.secrets).toEqual([
      'token-from-settings-000',
      'sk-ant-env-0000000000',
    ]);

    for (const url of [
      'http://localhost:8317',
      'http://proxy.localhost:8317',
      'http://LOCALHOST.:8317',
      'http://127.0.0.2:8317',
      'http://127.1:8317',
      'http://[::1]:8317',
      'http://0.0.0.0:8317',
      'http://[::]:8317',
      'http://[::ffff:7f00:1]:8317',
      'http://[::ffff:127.0.0.1]:8317',
      'http://[::ffff:0:0]:8317',
    ]) {
      expect(() =>
        resolveCredentials(
          plan('claude_code'),
          fakeHost({
            env: { ANTHROPIC_API_KEY: 'key', ANTHROPIC_BASE_URL: url },
          }),
        ),
      ).toThrow(AgentEndpointError);
    }
    expect(
      resolveCredentials(
        plan('claude_code'),
        fakeHost({
          env: {
            ANTHROPIC_API_KEY: 'key',
            ANTHROPIC_BASE_URL: 'http://[::ffff:8000:1]:8317',
          },
        }),
      ).endpoints,
    ).toEqual([
      {
        name: 'ANTHROPIC_BASE_URL',
        url: 'http://[::ffff:8000:1]:8317',
        source: 'your environment',
      },
    ]);

    for (const url of ['not-a-url', 'ftp://gateway.internal'])
      expect(() =>
        resolveCredentials(
          plan('claude_code'),
          fakeHost({
            files: {
              [`${FAKE_HOME}/.claude/settings.json`]: JSON.stringify({
                env: { ANTHROPIC_API_KEY: 'key', ANTHROPIC_BASE_URL: url },
              }),
            },
          }),
        ),
      ).toThrow(AgentEndpointError);

    const secretUrlIo = fakeHost({
      env: {
        ANTHROPIC_API_KEY: 'key',
        ANTHROPIC_BASE_URL: 'http://user:private-url-password@localhost:8317',
      },
    });
    expect(() => resolveCredentials(plan('claude_code'), secretUrlIo)).toThrow(
      /localhost:8317/,
    );
    expect(() =>
      resolveCredentials(plan('claude_code'), secretUrlIo),
    ).not.toThrow(/private-url-password/);

    const fileCreds = resolveCredentials(
      plan('claude_code'),
      fakeHost({
        files: {
          [CLAUDE_CREDS]: JSON.stringify({
            claudeAiOauth: {
              accessToken: 'sk-ant-oat01-access',
              refreshToken: 'sk-ant-ort01-refresh',
              expiresAt: FAKE_NOW + 8 * HOUR,
              scopes: ['user:inference'],
            },
            mcpOAuth: { server: { accessToken: 'unrelated' } },
          }),
        },
      }),
    );
    expect(JSON.parse(fileCreds.files[0]!.content)).toEqual({
      claudeAiOauth: {
        accessToken: 'sk-ant-oat01-access',
        expiresAt: FAKE_NOW + 8 * HOUR,
        scopes: ['user:inference'],
      },
    });
    expect(fileCreds.secrets).toEqual(['sk-ant-oat01-access']);
    expect(() =>
      resolveCredentials(
        plan('claude_code'),
        fakeHost({
          files: {
            [CLAUDE_CREDS]: JSON.stringify({
              claudeAiOauth: {
                accessToken: 'sk-ant-oat01-access',
                expiresAt: FAKE_NOW + 10 * 60_000,
              },
            }),
          },
        }),
      ),
    ).toThrow(LoginExpiringError);
    expect(() =>
      resolveCredentials(
        plan('claude_code'),
        fakeHost({
          files: {
            [CLAUDE_CREDS]: JSON.stringify({
              claudeAiOauth: { accessToken: '', expiresAt: 0 },
            }),
          },
        }),
      ),
    ).toThrow(MissingCredentialsError);

    // Codex refresh_token blanked & keyring stores refused
    const access = jwt(FAKE_NOW + 24 * HOUR);
    const codex = resolveCredentials(
      plan('codex'),
      fakeHost({
        files: {
          [CODEX_AUTH]: JSON.stringify({
            auth_mode: 'chatgpt',
            OPENAI_API_KEY: null,
            tokens: {
              id_token: 'id-token-0000000000',
              access_token: access,
              refresh_token: 'refresh-token-0000000000',
              account_id: 'acct',
            },
            last_refresh: '2026-11-02T19:23:22Z',
          }),
        },
      }),
    );
    expect(JSON.parse(codex.files[0]!.content)).toMatchObject({
      tokens: { access_token: access, refresh_token: '' },
      last_refresh: new Date(FAKE_NOW).toISOString(),
    });
    expect(codex.secrets).toEqual([
      access,
      'id-token-0000000000',
      'refresh-token-0000000000',
    ]);
    for (const store of ['keyring', 'auto'])
      expect(() =>
        resolveCredentials(
          plan('codex'),
          fakeHost({
            files: {
              [`${FAKE_HOME}/.codex/config.toml`]: `cli_auth_credentials_store = "${store}"\n`,
            },
          }),
        ),
      ).toThrow(KeychainLoginError);

    // Muse Code strips PII & refresh tokens, respects XDG_CONFIG_HOME, refuses missing/darwin keychain
    const museLogin = (meta: Record<string, unknown> = {}) =>
      JSON.stringify({
        schema_version: 1,
        providers: {
          meta: {
            access_token: 'muse-access-token-0000000000',
            api_key: 'muse-api-key-0000000000',
            mechanism: 'login',
            obtained_via: 'device_code',
            user_email: 'dev@example.com',
            user_full_name: 'Dev Example',
            ...meta,
          },
        },
      });
    const muse = resolveCredentials(
      plan('muse_code'),
      fakeHost({ files: { [MUSE_AUTH]: museLogin() } }),
    );
    expect(JSON.parse(muse.files[0]!.content)).toEqual({
      schema_version: 1,
      providers: {
        meta: {
          access_token: 'muse-access-token-0000000000',
          mechanism: 'login',
          obtained_via: 'device_code',
        },
      },
    });
    const xdg = resolveCredentials(
      plan('muse_code'),
      fakeHost({
        env: { XDG_CONFIG_HOME: '/xdg' },
        files: {
          '/xdg/muse/auth.json': JSON.stringify({
            schema_version: 1,
            providers: {
              meta: {
                api_key: 'muse-api-key-0000000000',
                refresh_token: 'muse-refresh-0000000000',
                user_email: 'dev@example.com',
              },
            },
          }),
        },
      }),
    );
    expect(JSON.parse(xdg.files[0]!.content)).toEqual({
      schema_version: 1,
      providers: { meta: { api_key: 'muse-api-key-0000000000' } },
    });
    expect(() => resolveCredentials(plan('muse_code'), fakeHost())).toThrow(
      MissingCredentialsError,
    );
    expect(() =>
      resolveCredentials(
        plan('muse_code'),
        fakeHost({
          files: { [MUSE_AUTH]: museLogin({ access_token: '', api_key: '' }) },
        }),
      ),
    ).toThrow(MissingCredentialsError);
    expect(() =>
      resolveCredentials(plan('muse_code'), fakeHost({ platform: 'darwin' })),
    ).toThrow(KeychainLoginError);
    expect(jwtExpiry(jwt(FAKE_NOW))).toBe(FAKE_NOW);
    expect(jwtExpiry('not-a-jwt')).toBeNull();
  });
});

describe('DevTune credential states across CLI commands', () => {
  const OTHER = '99999999-2222-4333-8444-555555555555';
  const RUN_ID = '0f9d5a8e-5d1c-4b8e-9a43-3c1f0e6b7a21';
  const STATES = {
    none: {},
    'key only': {
      DEVTUNE_API_KEY: TARGET.apiKey,
      DEVTUNE_API_BASE_URL: TARGET.baseUrl,
    },
    'key + matching project id': {
      DEVTUNE_API_KEY: TARGET.apiKey,
      DEVTUNE_PROJECT_ID: TARGET.projectId,
      DEVTUNE_API_BASE_URL: TARGET.baseUrl,
    },
    'key + different project id': {
      DEVTUNE_API_KEY: TARGET.apiKey,
      DEVTUNE_PROJECT_ID: OTHER,
      DEVTUNE_API_BASE_URL: TARGET.baseUrl,
    },
    'saved sign-in': { DEVTUNE_API_BASE_URL: TARGET.baseUrl },
  } satisfies Record<string, Record<string, string>>;
  type State = keyof typeof STATES;

  const repo = gitRepoFixture('agentpicks-states-');
  const cfg = tempDirFixture('agentpicks-config-');
  const saved = () => cfg.path('agentpicks/credentials.json');
  beforeEach(() => {
    repo.write(
      'agentpicks/errors.yaml',
      'from: error-tracking\nstacks: [nextjs]\n',
    );
  });

  function host(state: State, env: Record<string, string> = {}): HostIo {
    if (state === 'saved sign-in') {
      mkdirSync(dirname(saved()), { recursive: true, mode: 0o700 });
      writeFileSync(
        saved(),
        JSON.stringify(savedSession(Date.now() + 3_600_000)),
        { mode: 0o600 },
      );
    }
    const io = fakeHost({
      commands: CLAUDE_CMD,
      env: {
        ANTHROPIC_API_KEY: TEST_KEY,
        XDG_CONFIG_HOME: cfg.dir(),
        ...STATES[state],
        ...env,
      },
    });
    return {
      ...io,
      readFile: (p) => {
        try {
          return readFileSync(p, 'utf8');
        } catch {
          return io.readFile(p);
        }
      },
    };
  }

  const cli = async (
    argv: string[],
    state: State,
    env: Record<string, string> = {},
  ) => {
    const ctx = createCliContext({
      io: host(state, env),
      cwd: repo.dir(),
      provider: fakeSandboxProvider().provider,
      stdinIsTerminal: true,
    });
    return {
      code: await main(argv, ctx),
      lines: ctx.lines,
      errors: ctx.errors,
      dockerCalls: ctx.dockerCalls,
    };
  };
  const devtune = (state: State = 'none') =>
    stubFetch({
      ...(state === 'saved sign-in'
        ? { [`GET ${CONNECTION}`]: [sessionConnection(), sessionConnection()] }
        : {}),
      [`GET ${SETUPS}`]: [
        setupList([ciCopySetup()]),
        setupList([ciCopySetup()]),
      ],
      [`POST ${UPLOADS}`]: [created(RUN_ID, [], {})],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
    });

  it('handles run, upload, push, list --json, whoami, and logout across all credential states without echoing keys', async () => {
    const cNone = devtune();
    const none = await cli(['run', 'errors'], 'none', {
      AGENTPICKS_REQUIRE_UPLOAD: '1',
    });
    expect(none.code).toBe(1);
    expect(none.dockerCalls).toEqual([]);
    expect(cNone).toEqual([]);

    for (const state of [
      'key only',
      'key + matching project id',
      'saved sign-in',
    ] as const) {
      const calls = devtune(state);
      expect((await cli(['run', 'errors'], state)).code).toBe(0);
      expect(
        calls.filter((c) => c.method === 'POST').map((c) => c.url),
      ).toEqual([UPLOADS, `${UPLOADS}/${RUN_ID}/complete`]);
    }
    devtune();
    const mismatch = await cli(['run', 'errors'], 'key + different project id');
    expect(mismatch.code).toBe(1);
    expect(mismatch.dockerCalls).toEqual([]);

    // Upload fallback on /connection 503, missing scopes, push signed-out, list --json
    expect((await cli(['run', 'errors', '--no-upload'], 'none')).code).toBe(0);
    const bundle = repo.path(
      'agentpicks-runs',
      readdirSync(repo.path('agentpicks-runs')).find(
        (n) => !n.startsWith('.'),
      )!,
    );
    const c503 = stubFetch({
      [`GET ${CONNECTION}`]: [{ status: 503, body: {} }],
      [`POST ${UPLOADS}`]: [created(RUN_ID, [], {})],
      [`POST ${UPLOADS}/${RUN_ID}/complete`]: [completed(RUN_ID)],
    });
    expect(
      (await cli(['upload', bundle], 'key + matching project id')).code,
    ).toBe(0);
    expect(c503.filter((c) => c.method === 'POST')).toHaveLength(2);
    stubFetch({
      [`POST ${UPLOADS}`]: [
        {
          status: 403,
          body: {
            error: 'forbidden',
            message: 'API key scope does not allow "agent_picks.run"',
          },
        },
      ],
    });
    expect(
      (await cli(['upload', bundle], 'key only')).errors.join('\n'),
    ).toContain('DEVTUNE_API_KEY');
    stubFetch({
      [`GET ${CONNECTION}`]: [
        sessionConnection(['project.read', 'visibility.read']),
      ],
    });
    expect(
      (await cli(['upload', bundle], 'saved sign-in')).errors[0],
    ).toContain('agent_picks.run');
    expect((await cli(['push', 'errors'], 'none')).code).toBe(1);

    devtune('key only');
    expect(
      JSON.parse((await cli(['list', '--json'], 'key only')).lines.join('\n')),
    ).toMatchObject({
      devtune: true,
      jobs: [
        expect.objectContaining({ name: 'errors', where: 'local' }),
        expect.objectContaining({
          name: 'ci',
          where: 'devtune',
          agents: ['claude-code'],
        }),
      ],
    });

    // whoami across states, never echoing keys, and logout
    expect((await cli(['whoami', '--json'], 'none')).code).toBe(1);
    devtune('saved sign-in');
    expect(
      JSON.parse(
        (await cli(['whoami', '--json'], 'saved sign-in')).lines.join('\n'),
      ),
    ).toMatchObject({
      signedIn: true,
      project: { id: TARGET.projectId, name: 'Acme' },
      from: 'saved sign-in',
      path: saved(),
    });
    stubFetch({
      [`GET ${CONNECTION}`]: [
        {
          status: 401,
          body: { error: 'unauthorized', message: 'Invalid API key' },
        },
      ],
    });
    expect((await cli(['whoami'], 'key only')).code).toBe(1);

    for (const [state, failure, project, exit] of [
      ['key only', 'fetch failed', 'unknown', 1],
      ['key + matching project id', 'fetch failed', TARGET.projectId, 0],
      ['key + matching project id', 503, TARGET.projectId, 0],
      ['key + matching project id', 404, TARGET.projectId, 0],
    ] as const) {
      stubFetch({
        [`GET ${CONNECTION}`]: [
          typeof failure === 'number'
            ? { status: failure, body: {} }
            : new TypeError(failure),
        ],
      });
      const r = await cli(['whoami'], state);
      expect(r.code).toBe(exit);
      expect(r.lines[1]).toBe(`Project:  ${project}`);
      if (exit) expect(r.errors[0]).toContain(NO_PROJECT_HINT);
    }

    for (const argv of [
      ['whoami', TARGET.apiKey],
      ['logout', TARGET.apiKey],
      ['list', TARGET.apiKey],
    ]) {
      const r = await cli(argv, 'key only');
      expect(r.code).toBe(1);
      expect([...r.lines, ...r.errors].join('\n')).not.toContain(TARGET.apiKey);
    }
    for (const argv of [['whoami'], ['whoami', '--json']]) {
      const r = await cli(argv, 'key only', {
        DEVTUNE_PROJECT_ID: TARGET.apiKey,
      });
      expect(r.code).toBe(1);
      expect([...r.lines, ...r.errors].join('\n')).not.toContain(TARGET.apiKey);
    }

    expect((await cli(['logout'], 'saved sign-in')).code).toBe(0);
    expect(existsSync(saved())).toBe(false);
    expect(existsSync(`${saved()}.lock`)).toBe(true);
    writeFileSync(saved(), 'not json', { mode: 0o600 });
    const lo2 = await cli(['logout'], 'key only');
    expect(lo2.code).toBe(0);
    expect(existsSync(saved())).toBe(false);
    expect(lo2.lines.at(-1)).toContain('DEVTUNE_API_KEY is still set');
  });
});
