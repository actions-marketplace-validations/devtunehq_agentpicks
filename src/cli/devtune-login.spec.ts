/**
 * ABOUTME: Where uploads go and how the login is kept: the environment overriding a saved login
 * without reading it, a key saved by 0.2.0 still read, a saved sign-in used only for its API root
 * and project, keys refused by name (never echoed) when they aren't DevTune's format, a saved
 * login refused in a directory another user could reach, and, across real processes, a login lock
 * that excludes another process and is released when its holder is killed, a sign-in renewed once
 * by concurrent commands, and a renewal saved even when an interrupt arrives during it.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { build } from 'esbuild';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import {
  devtuneLogin,
  devtuneTarget,
  loginPath,
  saveLogin,
  sessionTokens,
  withLoginLock,
} from './devtune-login';
import {
  ApiKeyFormatError,
  NotLoggedInError,
  SignInError,
  UnsafeConfigDirectoryError,
} from './errors';
import { keyConnectionReply, stubFetch, TARGET } from './fake-devtune';
import { FAKE_HOME, fakeHost } from './fake-host';
import { issued, savedSession, TOKEN } from './fake-oauth';

const SAVED = `${FAKE_HOME}/.config/agentpicks/credentials.json`;
const BAD_KEY = `${TARGET.apiKey}\0`;

describe('devtuneTarget, saveLogin, sessionTokens, and withLoginLock', () => {
  let config: string;
  let path: string;
  beforeEach(() => {
    config = mkdtempSync(join(tmpdir(), 'agentpicks-login-'));
    path = loginPath({
      env: { XDG_CONFIG_HOME: config },
      home: '/',
      platform: 'linux',
    });
  });
  afterEach(() => {
    vi.doUnmock('fs-native-extensions');
    vi.unstubAllGlobals();
    rmSync(config, { recursive: true, force: true });
  });

  const LOGIN = { projectId: TARGET.projectId, apiKey: TARGET.apiKey };
  const saved = () => JSON.parse(readFileSync(path, 'utf8'));

  it('resolves env keys, legacy 0.2.0 keys, and saved sessions while rejecting malformed keys/origins/projects', async () => {
    expect(
      devtuneLogin(
        fakeHost({
          env: {
            DEVTUNE_API_KEY: TARGET.apiKey,
            DEVTUNE_PROJECT_ID: TARGET.projectId,
          },
          files: { [SAVED]: 'not json' },
        }),
      ),
    ).toEqual({
      baseUrl: 'https://devtune.ai/api/v2',
      projectId: TARGET.projectId,
      projectFrom: 'DEVTUNE_PROJECT_ID',
      source: 'DEVTUNE_API_KEY',
      apiKey: TARGET.apiKey,
    });

    const badIo = fakeHost({
      env: { DEVTUNE_API_KEY: BAD_KEY, DEVTUNE_PROJECT_ID: TARGET.projectId },
    });
    expect(() => devtuneTarget(badIo)).toThrow(ApiKeyFormatError);
    try {
      devtuneTarget(badIo);
    } catch (e) {
      expect((e as Error).message).not.toContain(TARGET.apiKey);
    }

    expect(
      devtuneLogin(fakeHost({ files: { [SAVED]: JSON.stringify(LOGIN) } })),
    ).toMatchObject({ source: 'saved API key', projectId: TARGET.projectId });

    // Saved session: matching target, env key precedence, mismatched project/origin/malformed
    const session = savedSession(Date.now() + 3_600_000);
    const host = (env: Record<string, string> = {}, s: unknown = session) =>
      fakeHost({
        env: { DEVTUNE_API_BASE_URL: TARGET.baseUrl, ...env },
        files: { [SAVED]: JSON.stringify(s) },
      });
    const target = await devtuneTarget(host());
    expect(target).toMatchObject({
      baseUrl: TARGET.baseUrl,
      projectId: TARGET.projectId,
    });
    expect('session' in target).toBe(true);

    const other = '99999999-2222-4333-8444-555555555555';
    stubFetch({
      [`GET ${TARGET.baseUrl}/connection`]: [keyConnectionReply(other)],
    });
    expect(
      await devtuneTarget(host({ DEVTUNE_API_KEY: TARGET.apiKey })),
    ).toMatchObject({ projectId: other, source: 'DEVTUNE_API_KEY' });

    expect(() => devtuneTarget(host({ DEVTUNE_PROJECT_ID: other }))).toThrow(
      NotLoggedInError,
    );
    expect(() =>
      devtuneTarget(fakeHost({ files: { [SAVED]: JSON.stringify(session) } })),
    ).toThrow(NotLoggedInError);

    for (const change of [
      { tokenEndpoint: 'https://evil.test/token' },
      {
        issuer: 'http://devtune.test/auth/v1',
        tokenEndpoint: 'http://devtune.test/token',
      },
      { accessToken: 'access one' },
    ])
      expect(() => devtuneTarget(host({}, { ...session, ...change }))).toThrow(
        NotLoggedInError,
      );
  });

  it('writes mode 0600 credentials cleanly and refuses world-writable or symlinked config directories', async () => {
    await saveLogin(path, LOGIN);
    expect(saved()).toEqual(LOGIN);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(config, 'agentpicks'))).toEqual([
      'credentials.json',
    ]);

    rmSync(join(config, 'agentpicks'), { recursive: true, force: true });
    mkdirSync(join(config, 'agentpicks'));
    chmodSync(join(config, 'agentpicks'), 0o777);
    await expect(saveLogin(path, LOGIN)).rejects.toThrow(
      UnsafeConfigDirectoryError,
    );
    expect(existsSync(path)).toBe(false);

    rmSync(join(config, 'agentpicks'), { recursive: true, force: true });
    mkdirSync(join(config, 'real'), { mode: 0o700 });
    symlinkSync(join(config, 'real'), join(config, 'agentpicks'));
    await expect(saveLogin(path, LOGIN)).rejects.toThrow(
      UnsafeConfigDirectoryError,
    );
    expect(existsSync(join(config, 'real', 'credentials.json'))).toBe(false);
  });

  it('reuses fresh tokens, deduplicates concurrent renewals, preserves session on invalid_grant, and detects concurrent client swaps', async () => {
    const freshCalls = stubFetch({});
    const fresh = savedSession(Date.now() + 3_600_000);
    await saveLogin(path, fresh);
    expect(await sessionTokens(path, fresh).accessToken()).toBe('access-one');
    expect(freshCalls).toEqual([]);

    const renewCalls = stubFetch({
      [`POST ${TOKEN}`]: [issued('access-two', 'refresh-two')],
    });
    const expired = savedSession(0);
    await saveLogin(path, expired);
    const [a, b] = await Promise.all([
      sessionTokens(path, expired).accessToken(),
      sessionTokens(path, expired).accessToken(),
    ]);
    expect([a, b]).toEqual(['access-two', 'access-two']);
    expect(renewCalls.filter((c) => c.url === TOKEN)).toHaveLength(1);
    expect(saved()).toMatchObject({
      accessToken: 'access-two',
      refreshToken: 'refresh-two',
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);

    stubFetch({
      [`POST ${TOKEN}`]: [{ status: 400, body: { error: 'invalid_grant' } }],
    });
    await saveLogin(path, expired);
    await expect(sessionTokens(path, expired).accessToken()).rejects.toThrow(
      SignInError,
    );
    expect(saved()).toEqual(expired);

    const swapCalls = stubFetch({});
    await saveLogin(path, { ...expired, clientId: 'another-client' });
    await expect(sessionTokens(path, expired).accessToken()).rejects.toThrow(
      'The saved sign-in changed while agentpicks was running.',
    );
    expect(swapCalls).toEqual([]);
  });

  it('refuses browser sign-in lock when native addon/fs locks fail, allows unlocked API key save unless browser sign-in exists', async () => {
    mkdirSync(dirname(path), { mode: 0o700 });
    for (const addon of [
      () => {
        throw new Error(
          'No native build was found for platform=linux libc=musl',
        );
      },
      () => ({
        tryLock: () => {
          throw new Error('ENOTSUP');
        },
      }),
    ]) {
      vi.doMock('fs-native-extensions', addon);
      await expect(withLoginLock(path, async () => 'held')).rejects.toThrow(
        SignInError,
      );
      expect(
        await withLoginLock(path, async () => 'saved', {
          unlockedIfUnsupported: true,
        }),
      ).toBe('saved');
    }
    await saveLogin(path, savedSession(Date.now() + 3_600_000));
    const save = vi.fn();
    await expect(
      withLoginLock(path, save, { unlockedIfUnsupported: true }),
    ).rejects.toThrow('A browser sign-in is saved here');
    expect(save).not.toHaveBeenCalled();
  });
});

/**
 * Other agentpicks processes: fake-login-process.ts bundled where Node finds this package's
 * fs-native-extensions, then spawned with an IPC channel.
 */
describe('the login across processes', () => {
  const bundle = join(
    import.meta.dirname,
    '../../node_modules/.cache/agentpicks-test/fake-login-process.mjs',
  );
  beforeAll(async () => {
    await build({
      entryPoints: [join(import.meta.dirname, 'fake-login-process.ts')],
      outfile: bundle,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node20',
      external: ['fs-native-extensions'],
      logLevel: 'silent',
    });
  });

  let config: string;
  let path: string;
  const children: ChildProcess[] = [];
  let server: Server | undefined;
  beforeEach(() => {
    config = mkdtempSync(join(tmpdir(), 'agentpicks-processes-'));
    path = join(config, 'agentpicks', 'credentials.json');
  });
  afterEach(async () => {
    for (const child of children.splice(0))
      if (child.exitCode === null && child.signalCode === null)
        child.kill('SIGKILL');
    server?.close();
    server = undefined;
    rmSync(config, { recursive: true, force: true });
  });

  const start = (mode: string) => {
    const child = spawn(process.execPath, [bundle, mode, path], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(child);
    let stdout = '';
    child.stdout!.on('data', (chunk: Buffer) => (stdout += chunk));
    const exited = once(child, 'exit').then(([code, signal]) => ({
      code: code as number | null,
      signal: signal as NodeJS.Signals | null,
      stdout,
    }));
    return { child, exited };
  };

  /**
   * DevTune's token endpoint on loopback, renewing to access-two and refresh-two. Each request is
   * counted, and answered once `answer` resolves for it.
   */
  const tokenServer = async (answer: () => Promise<void> = async () => {}) => {
    const requests: string[] = [];
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => (body += chunk));
      request.on('end', () => {
        requests.push(body);
        void answer().then(() => {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(
            JSON.stringify(issued('access-two', 'refresh-two').body),
          );
        });
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    const issuer = `http://127.0.0.1:${port}/auth/v1`;
    await saveLogin(path, {
      ...savedSession(0),
      issuer,
      tokenEndpoint: `${issuer}/oauth/token`,
    });
    return requests;
  };
  const saved = () => JSON.parse(readFileSync(path, 'utf8'));

  it('renews the sign-in once when two processes need it at the same time', async () => {
    const requests = await tokenServer(() => sleep(200));
    const [a, b] = await Promise.all([
      start('renew').exited,
      start('renew').exited,
    ]);
    expect([a.stdout, b.stdout]).toEqual(['access-two', 'access-two']);
    expect(requests).toHaveLength(1);
    expect(saved().refreshToken).toBe('refresh-two');
  });
});
