/**
 * ABOUTME: Browser OAuth PKCE S256 sign-in, loopback callback hardening, and session refresh errors.
 */
import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SignInError } from './errors';
import { stubFetch, TARGET } from './fake-devtune';
import {
  CLIENT_ID,
  CONNECTION,
  consentBrowser,
  discovery,
  get,
  ISSUER,
  REGISTER,
  savedSession,
  signInReplies,
  TOKEN,
} from './fake-oauth';
import {
  browserLogin,
  callback,
  refreshSession,
  type OAuthSession,
} from './oauth';

afterEach(() => vi.unstubAllGlobals());

function signIn(
  browser: ReturnType<typeof consentBrowser>,
  save: (session: OAuthSession) => Promise<void> = async () => {},
) {
  const notified: string[] = [];
  const login = browserLogin({
    baseUrl: TARGET.baseUrl,
    notify: (url) => notified.push(url),
    openBrowser: browser.open,
    browserUnavailable: () => notified.push('no browser'),
    save,
  });
  return { login, notified };
}

describe('browserLogin', () => {
  it('completes PKCE S256 sign-in, saves session after connection check, and renders clean browser HTML', async () => {
    const calls = stubFetch(signInReplies());
    const browser = consentBrowser();
    const saved: OAuthSession[] = [];
    const { login, notified } = signIn(browser, async (s) => {
      saved.push(s);
    });
    const scopes = [
      'agent_picks.run',
      'visibility.read',
      'actions.write',
      'project.read',
    ];
    expect(await login).toEqual({
      project: { id: TARGET.projectId, name: 'Acme' },
      scopes,
    });

    const { authorize, status, html } = await browser.visit;
    expect(notified).toEqual([authorize.href]);
    expect(authorize.origin + authorize.pathname).toBe(
      `${ISSUER}/oauth/authorize`,
    );
    const params = Object.fromEntries(authorize.searchParams);
    expect(params).toMatchObject({
      response_type: 'code',
      client_id: CLIENT_ID,
      scope: 'email offline_access',
      code_challenge_method: 'S256',
      resource: TARGET.baseUrl,
    });
    expect(new URL(params.redirect_uri!).hostname).toBe('127.0.0.1');

    expect(
      JSON.parse(calls.find((c) => c.url === REGISTER)!.body!),
    ).toMatchObject({
      redirect_uris: [params.redirect_uri],
      token_endpoint_auth_method: 'none',
      application_type: 'native',
      grant_types: ['authorization_code', 'refresh_token'],
    });
    const exchange = new URLSearchParams(
      calls.find((c) => c.url === TOKEN)!.body!,
    );
    expect(exchange.get('grant_type')).toBe('authorization_code');
    expect(exchange.get('code')).toBe('single-use-code');
    expect(exchange.get('redirect_uri')).toBe(params.redirect_uri);
    expect(exchange.get('client_secret')).toBeNull();
    expect(
      createHash('sha256')
        .update(exchange.get('code_verifier')!)
        .digest('base64url'),
    ).toBe(params.code_challenge);
    expect(calls.find((c) => c.url === CONNECTION)!.headers.Authorization).toBe(
      'Bearer access-one',
    );
    expect(saved).toEqual([
      {
        type: 'oauth',
        baseUrl: TARGET.baseUrl,
        issuer: ISSUER,
        tokenEndpoint: TOKEN,
        clientId: CLIENT_ID,
        projectId: TARGET.projectId,
        accessToken: 'access-one',
        refreshToken: 'refresh-one',
        expiresAt: expect.any(Number),
        scopes,
      },
    ]);
    expect(status).toBe(200);
    expect(html).toContain("You're signed in");
    expect(html).not.toMatch(/single-use-code|access-one|refresh-one/);
  });

  it('handles token/connection failures without leaking payloads, consent denial, and untrusted discovery', async () => {
    for (const key of [`POST ${TOKEN}`, `GET ${CONNECTION}`]) {
      stubFetch({
        ...signInReplies(),
        [key]: [{ status: 500, body: { error: 'private MUST NOT PRINT' } }],
      });
      const browser = consentBrowser();
      const save = vi.fn();
      const { login } = signIn(browser, save);
      const err = await login.then(
        () => null,
        (e: Error) => e,
      );
      expect(err?.message).not.toContain('MUST NOT PRINT');
      expect(save).not.toHaveBeenCalled();
      const { status, html } = await browser.visit;
      expect(status).toBe(400);
      expect(html).not.toMatch(
        /You're signed in|single-use-code|access-one|MUST NOT PRINT/,
      );
    }

    const denyCalls = stubFetch(signInReplies());
    const denyBrowser = consentBrowser({ deny: true });
    const save = vi.fn();
    await expect(signIn(denyBrowser, save).login).rejects.toThrow(
      'Sign-in was not approved. Run agentpicks login to try again.',
    );
    expect(denyCalls.map((c) => c.url)).not.toContain(TOKEN);
    expect(save).not.toHaveBeenCalled();
    expect((await denyBrowser.visit).html).toContain(
      'Sign-in was not approved',
    );

    const discCalls = stubFetch(
      discovery({ token_endpoint: 'https://unexpected.example/token' }),
    );
    await expect(signIn(consentBrowser()).login).rejects.toThrow(
      'OAuth discovery returned an untrusted endpoint.',
    );
    expect(discCalls.map((c) => c.url)).not.toContain(REGISTER);
  });
});

describe('callback & refreshSession', () => {
  it('hardens loopback callback against forged state, duplicate codes, wrong path/method/host, and replay', async () => {
    const listener = await callback('random-state');
    try {
      for (const [query, path, method, host] of [
        ['state=forged&code=x', '', 'GET', undefined],
        ['state=random-state&code=x&code=y', '', 'GET', undefined],
        ['state=random-state&code=x', '/other', 'GET', undefined],
        ['state=random-state&code=x', '', 'POST', undefined],
        ['state=random-state&code=x', '', 'GET', 'evil.example'],
      ] as const) {
        const url = new URL(listener.url);
        if (path) url.pathname = path;
        url.search = query;
        const ans = await get(url, { method, host });
        expect(ans.status).toBe(400);
        expect(ans.headers['cache-control']).toBe('no-store');
      }
      const pending = get(
        new URL(`${listener.url}?state=random-state&code=approved`),
      );
      expect(await listener.received).toEqual({
        code: 'approved',
        issuer: undefined,
      });
      await listener.complete(true);
      const ans = await pending;
      expect(ans.status).toBe(200);
      expect(ans.headers['referrer-policy']).toBe('no-referrer');
      expect(ans.headers['x-content-type-options']).toBe('nosniff');
      expect(ans.html).not.toMatch(/random-state|approved|<script/);
      const css = ans.html.match(/<style>([\s\S]*?)<\/style>/)![1]!;
      expect(ans.headers['content-security-policy']).toBe(
        `default-src 'none'; style-src 'sha256-${createHash('sha256').update(css).digest('base64')}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      );
      expect(
        (await get(new URL(`${listener.url}?state=random-state&code=approved`)))
          .status,
      ).toBe(400);
    } finally {
      listener.close();
    }
  });

  it('renews sessions and classifies revoked, transient, network, gateway, timeout, and truncated errors', async () => {
    const calls = stubFetch({
      [`POST ${TOKEN}`]: [
        {
          status: 200,
          body: {
            access_token: 'access-two',
            expires_in: 60,
            token_type: 'Bearer',
          },
        },
      ],
    });
    expect(await refreshSession(savedSession(0))).toMatchObject({
      accessToken: 'access-two',
      refreshToken: 'refresh-one',
    });
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.body!))).toEqual({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: 'refresh-one',
      resource: TARGET.baseUrl,
    });

    for (const status of [400, 401, 403]) {
      stubFetch({
        [`POST ${TOKEN}`]: [
          { status, body: { error_description: 'refresh-one MUST NOT PRINT' } },
        ],
      });
      await expect(refreshSession(savedSession(0))).rejects.toThrow(
        new SignInError(
          'Your DevTune sign-in has expired or was revoked. Run agentpicks login again.',
        ),
      );
    }

    for (const status of [503, 408, 425, 429]) {
      stubFetch({ [`POST ${TOKEN}`]: [{ status, body: {} }] });
      await expect(refreshSession(savedSession(0))).rejects.toThrow(
        new SignInError(
          `A sign-in request to DevTune failed (${status}). Try again later.`,
          { transient: true },
        ),
      );
    }

    for (const code of [
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'UND_ERR_CONNECT_TIMEOUT',
      'ERR_SSL_WRONG_VERSION_NUMBER',
    ]) {
      stubFetch({
        [`POST ${TOKEN}`]: [new TypeError('fetch failed', { cause: { code } })],
      });
      expect(
        await refreshSession(savedSession(0)).catch((e) => e),
      ).toMatchObject({ transient: true });
    }

    const UNKNOWN = new SignInError(
      "DevTune's answer to renewing the sign-in didn't arrive, so whether it was renewed is unknown. Run agentpicks login.",
    );
    for (const reply of [
      new DOMException('timed out', 'TimeoutError'),
      new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
      { status: 502, body: {} },
      { status: 504, body: {} },
    ]) {
      stubFetch({ [`POST ${TOKEN}`]: [reply] });
      const err = await refreshSession(savedSession(0)).catch((e) => e);
      expect(err).toEqual(UNKNOWN);
      expect(err).toMatchObject({ transient: false });
    }

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"access_'));
                controller.error(new Error('socket hang up'));
              },
            }),
            { status: 200 },
          ),
      ),
    );
    const cut = await refreshSession(savedSession(0)).catch((e) => e);
    expect(cut).toEqual(UNKNOWN);
    expect(cut).toMatchObject({ transient: false });
  });
});
