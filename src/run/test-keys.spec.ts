/**
 * ABOUTME: Shared test-key rules (spec 53): name/host validation, placeholder shapes, JS/Python swap & scrub parity,
 * working-call matching/grading/capping, and relay refusal splitting on keyed checks.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { RELAY_ADDON_PY, RELAY_KEYS_PY } from '../assets/relay-addon';
import { bundleLiveCalls } from '../cli/self-run';
import { newerFieldsNote, setupFileSchema } from '../setup/schema';
import {
  type CheckPhaseRead,
  successCheckOutcome,
  withRelayRefusals,
} from './success-check';
import {
  scrubTestKeys,
  swapTestKey,
  testKeyPlaceholder,
} from './test-key-swap';
import {
  gradeWorkingCall,
  type LiveCall,
  meetsWorkingCall,
  RESERVED_TEST_KEY_NAMES,
  RESERVED_TEST_KEY_PREFIXES,
  testKeyHostProblem,
  testKeyNameProblem,
  workingCall,
  workingCallMet,
  workingCallPhases,
} from './test-keys';

const KEY = 'sk_test_51HxYzAbCdEfGhIjKlMnOpQr';
const PLACEHOLDER = testKeyPlaceholder(KEY);
const DOLLAR_KEY = 'a$&b$$c_zYxWvUtSrQpOnMlKjIhG';
const DOLLAR_PLACEHOLDER = testKeyPlaceholder(DOLLAR_KEY);
const ODD_KEY = 'fake/with+chars=';
const ODD_PLACEHOLDER = testKeyPlaceholder(ODD_KEY);
const JSON_KEY = 'sk_test_q"w\\e/r&t+y=u12';
const JSON_PLACEHOLDER = 'sk_test_Pl4ceh0lderXyZ1';

const call = (over: Partial<LiveCall> = {}): LiveCall => ({
  phase: 'agent',
  method: 'POST',
  host: 'api.acme.com',
  path: '/emails',
  status: 201,
  relayError: null,
  keyAdded: true,
  at: '2026-12-10T12:00:00.000Z',
  ...over,
});
const b64 = (s: string) => Buffer.from(s).toString('base64');
const b64u = (s: string) => Buffer.from(s).toString('base64url');

type Form = 'bearer' | 'basic' | 'bare';
const SWAPS: [string, string, Form, string, string][] = [
  [KEY, PLACEHOLDER, 'bearer', `Bearer ${PLACEHOLDER}`, `Bearer ${KEY}`],
  [KEY, PLACEHOLDER, 'bearer', `bearer  ${PLACEHOLDER}`, `bearer  ${KEY}`],
  [KEY, PLACEHOLDER, 'bare', PLACEHOLDER, KEY],
  [
    KEY,
    PLACEHOLDER,
    'basic',
    `Basic ${b64(`${PLACEHOLDER}:`)}`,
    `Basic ${b64(`${KEY}:`)}`,
  ],
  [
    KEY,
    PLACEHOLDER,
    'basic',
    `Basic ${b64(`acct_123:${PLACEHOLDER}`)}`,
    `Basic ${b64(`acct_123:${KEY}`)}`,
  ],
  [
    KEY,
    PLACEHOLDER,
    'bearer',
    'Bearer something-else',
    'Bearer something-else',
  ],
  [KEY, PLACEHOLDER, 'bare', `Bearer ${PLACEHOLDER}`, `Bearer ${PLACEHOLDER}`],
  [KEY, PLACEHOLDER, 'basic', `Bearer ${PLACEHOLDER}`, `Bearer ${PLACEHOLDER}`],
  [DOLLAR_KEY, DOLLAR_PLACEHOLDER, 'bare', DOLLAR_PLACEHOLDER, DOLLAR_KEY],
  [
    DOLLAR_KEY,
    DOLLAR_PLACEHOLDER,
    'basic',
    `Basic ${b64(`u:${DOLLAR_PLACEHOLDER}`)}`,
    `Basic ${b64(`u:${DOLLAR_KEY}`)}`,
  ],
];
const SCRUBS: [string, string, string, string][] = [
  [KEY, PLACEHOLDER, `{"key":"${KEY}"}`, `{"key":"${PLACEHOLDER}"}`],
  [
    KEY,
    PLACEHOLDER,
    `{"auth":"Basic ${b64(`acct:${KEY}`)}"}`,
    `{"auth":"Basic ${b64(`acct:${PLACEHOLDER}`)}"}`,
  ],
  [
    KEY,
    PLACEHOLDER,
    `token=${b64u(`x${KEY}yz`)}`,
    `token=${b64u(`x${PLACEHOLDER}yz`)}`,
  ],
  [
    KEY,
    PLACEHOLDER,
    `blob ${b64(KEY).replace(/=+$/, '')} end`,
    `blob ${b64(PLACEHOLDER).replace(/=+$/, '')} end`,
  ],
  [KEY, PLACEHOLDER, `aaa${b64(`q${KEY}`)}`, `aaa${b64(`q${PLACEHOLDER}`)}`],
  [KEY, PLACEHOLDER, 'nothing here', 'nothing here'],
  [
    ODD_KEY,
    ODD_PLACEHOLDER,
    'a=fake%2Fwith%2Bchars%3D&b=fake%2fwith%2bchars%3d&c=fake/with%2Bchars%3d',
    `a=${ODD_PLACEHOLDER}&b=${ODD_PLACEHOLDER}&c=${ODD_PLACEHOLDER}`,
  ],
  [
    DOLLAR_KEY,
    DOLLAR_PLACEHOLDER,
    `x ${DOLLAR_KEY} y`,
    `x ${DOLLAR_PLACEHOLDER} y`,
  ],
  [
    DOLLAR_KEY,
    DOLLAR_PLACEHOLDER,
    `Basic ${b64(`u:${DOLLAR_KEY}`)}`,
    `Basic ${b64(`u:${DOLLAR_PLACEHOLDER}`)}`,
  ],
  [
    JSON_KEY,
    JSON_PLACEHOLDER,
    JSON.stringify({ key: JSON_KEY, authorization: `Bearer ${JSON_KEY}` }),
    JSON.stringify({
      key: JSON_PLACEHOLDER,
      authorization: `Bearer ${JSON_PLACEHOLDER}`,
    }),
  ],
  [
    JSON_KEY,
    JSON_PLACEHOLDER,
    JSON.stringify({ key: JSON_KEY }).replaceAll('/', '\\/'),
    JSON.stringify({ key: JSON_PLACEHOLDER }),
  ],
  [
    JSON_KEY,
    JSON_PLACEHOLDER,
    JSON.stringify({ key: JSON_KEY })
      .replace('&', '\\u0026')
      .replace('+', '\\u002B'),
    JSON.stringify({ key: JSON_PLACEHOLDER }),
  ],
  [
    JSON_KEY,
    JSON_PLACEHOLDER,
    JSON.stringify({
      authorization: `Basic ${b64(`u??:${JSON_KEY}`)}`,
    }).replaceAll('/', '\\/'),
    JSON.stringify({
      authorization: `Basic ${b64(`u??:${JSON_PLACEHOLDER}`)}`,
    }).replaceAll('/', '\\/'),
  ],
];

describe('test keys, JS/Python relay parity, and working-call grading', () => {
  it('validates names, hosts, schema version notes, placeholders, and JS swap/scrub', () => {
    for (const n of [
      ...RESERVED_TEST_KEY_NAMES,
      ...RESERVED_TEST_KEY_PREFIXES.map((p) => `${p}KEY`),
    ])
      expect(testKeyNameProblem(n), n).toMatch(/runner or the agent/);
    for (const n of [
      'ACME_API_KEY',
      'STRIPE_SECRET_KEY',
      'WATCHER',
      `A${'B'.repeat(63)}`,
    ])
      expect(testKeyNameProblem(n), n).toBeNull();
    for (const n of ['acme_key', '_ACME', `A${'B'.repeat(64)}`])
      expect(testKeyNameProblem(n), n).toMatch(/capitals/);

    for (const h of [
      'api.acme.com',
      'acme-api.vercel.app',
      'notdevtune.ai',
      'devtuneai-clone.vercel.app',
    ])
      expect(testKeyHostProblem(h), h).toBeNull();
    for (const h of [
      '10.0.0.5',
      'localhost',
      'api.acme.internal',
      'printer.local',
      'https://api.acme.com',
      'api.acme.com:8443',
    ])
      expect(testKeyHostProblem(h), h).not.toBeNull();
    for (const h of [
      'devtune.ai',
      'api.devtune.ai',
      'agentpicks.com',
      'devtuneai.vercel.app',
      'devtuneai-git-feat-spec53-plgeek.vercel.app',
    ])
      expect(testKeyHostProblem(h), h).toMatch(/DevTune's own host/);

    const baseJob = {
      job: 'Send email',
      requests: { add: 'Add email sending to this app' },
    };
    const keys = [{ name: 'ACME_API_KEY', hosts: ['api.acme.com'] }];
    const line = { label: 'An email sends', host: 'api.acme.com' };
    expect(
      setupFileSchema.safeParse({
        ...baseJob,
        check: { keys, working_call: line },
      }).success,
    ).toBe(true);
    expect(
      setupFileSchema.safeParse({
        ...baseJob,
        check: { keys: [{ name: 'OPENAI_API_KEY', hosts: ['api.acme.com'] }] },
      }).success,
    ).toBe(false);
    for (const [check, needs] of [
      [{ keys }, '0.15.0'],
      [{ keys, working_call: line }, '0.16.0'],
      [{ keys, finish_line: line }, '0.15.0'],
    ] as const) {
      const written = { ...baseJob, check };
      expect(
        newerFieldsNote(setupFileSchema.parse(written), '0.15.0', written),
      ).toBe(`needs agentpicks ${needs} or later to run`);
    }

    expect(PLACEHOLDER).toMatch(/^sk_test_[A-Za-z0-9]{24}$/);
    expect(PLACEHOLDER).not.toBe(KEY);
    expect(testKeyPlaceholder('re_123456789abcdefgh')).toMatch(
      /^re_[A-Za-z0-9]{17}$/,
    );
    expect(testKeyPlaceholder('abcdefghijklmnop')).toHaveLength(16);
    expect(testKeyPlaceholder(null)).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(testKeyPlaceholder('key_abc').startsWith('key_')).toBe(false);
    expect(DOLLAR_PLACEHOLDER.startsWith('a$&b$$c_')).toBe(true);

    for (const [k, p, f, v, sent] of SWAPS)
      expect(
        swapTestKey(v, { form: f, placeholder: p, key: k }).value,
        `${f} ${v}`,
      ).toBe(sent);
    for (const [k, p, sent, seen] of SCRUBS)
      expect(scrubTestKeys(sent, [{ key: k, placeholder: p }]), sent).toBe(
        seen,
      );
  });

  const python = spawnSync('python3', ['--version']).status === 0;
  it.skipIf(!python)(
    'matches Python relay swap and scrub on every case',
    () => {
      const program = `${RELAY_KEYS_PY}
import json, sys
cases = json.load(sys.stdin)
swaps = [swap(v, {"placeholder": p, "value": k, "form": f})[0] for k, p, f, v, _ in cases["swaps"]]
scrubs = [scrub_with(s.encode(), [(k, p)]).decode() for k, p, s, _ in cases["scrubs"]]
print(json.dumps({"swaps": swaps, "scrubs": scrubs}))
`;
      const out = JSON.parse(
        execFileSync('python3', ['-I', '-c', program], {
          input: JSON.stringify({ swaps: SWAPS, scrubs: SCRUBS }),
          encoding: 'utf8',
        }),
      );
      expect(out.swaps).toEqual(SWAPS.map(([, , , , sent]) => sent));
      expect(out.scrubs).toEqual(SCRUBS.map(([, , , seen]) => seen));
    },
  );

  it.skipIf(!python)(
    'scrubs the key from the reason phrase in the Python relay addon',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'agentpicks-addon-'));
      // A stand-in for mitmproxy, which a host's python3 lacks: the hook reads only what the flow below carries.
      const program = `import json, sys, types
from types import SimpleNamespace as NS
http = types.ModuleType("mitmproxy.http")
sys.modules["mitmproxy"] = types.ModuleType("mitmproxy")
sys.modules["mitmproxy"].http = sys.modules["mitmproxy.http"] = http
json.dump({"keys": [{"value": ${JSON.stringify(KEY)}, "placeholder": ${JSON.stringify(PLACEHOLDER)}, "hosts": ["api.stripe.com"]}], "maxCalls": 10, "calls": ${JSON.stringify(join(root, 'calls'))}}, open(${JSON.stringify(join(root, 'config.json'))}, "w"))
${RELAY_ADDON_PY.replace('ROOT = "/run/agentpicks-relay"', `ROOT = ${JSON.stringify(root)}`)}
response = NS(status_code=200, raw_content=b"", headers=None, trailers=None, data=NS(reason=sys.stdin.read().encode()))
Relay()._response(NS(response=response, websocket=None, metadata={}, error=None))
print(response.data.reason.decode())
`;
      try {
        const reason = execFileSync('python3', ['-I', '-c', program], {
          input: `Bearer ${KEY}`,
          encoding: 'utf8',
        }).trim();
        expect(reason).toBe(`Bearer ${PLACEHOLDER}`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('grades working calls, preserves matches past bundle cap, and splits check relay refusals', () => {
    const line = workingCall({
      label: 'An email sends',
      host: 'api.acme.com',
      method: 'POST',
      path_prefix: '/emails',
    });
    expect(workingCallMet([call()], line, ['agent', 'check'])).toBe(true);
    expect(workingCallMet([call()], line, workingCallPhases('check'))).toBe(
      false,
    );
    for (const bad of [
      { status: 401 },
      { method: 'GET' },
      { path: '/domains' },
      { keyAdded: false },
    ])
      expect(workingCallMet([call(bad)], line, ['agent'])).toBe(false);
    expect(meetsWorkingCall(call({ keyAdded: false }), line)).toBe(false);
    expect(
      workingCallMet([call({ status: 202 })], { ...line, status: 201 }, [
        'agent',
      ]),
    ).toBe(false);

    const grade = (
      calls: LiveCall[],
      over: {
        counts?: 'run' | 'check';
        unsetKeys?: string[];
        keyHosts?: string[];
        checkRan?: boolean;
      } = {},
    ) =>
      gradeWorkingCall({
        calls,
        line: { ...line, counts: over.counts ?? 'run' },
        unsetKeys: over.unsetKeys ?? [],
        ...(over.keyHosts ? { keyHosts: over.keyHosts } : {}),
        checkRan: over.checkRan ?? true,
      });

    expect(grade([call()])).toEqual({ met: true, unmeasured: null });
    expect(grade([call()], { unsetKeys: ['ACME_API_KEY'] })).toEqual({
      met: null,
      unmeasured: 'key_not_set',
    });
    expect(grade([], { keyHosts: ['api.old.com'] })).toEqual({
      met: null,
      unmeasured: 'working_call_host_unkeyed',
    });
    expect(grade([call({ status: null, relayError: 'dns_failed' })])).toEqual({
      met: null,
      unmeasured: 'relay_failed',
    });
    expect(grade([call()], { counts: 'check', checkRan: false })).toEqual({
      met: null,
      unmeasured: 'check_not_run',
    });
    expect(grade([call({ status: 500 })], { checkRan: false })).toEqual({
      met: null,
      unmeasured: 'check_not_run',
    });
    expect(grade([call()], { checkRan: false })).toEqual({
      met: true,
      unmeasured: null,
    });
    expect(grade([call({ status: 500 })])).toEqual({
      met: false,
      unmeasured: null,
    });

    const late = [
      ...Array.from({ length: 600 }, () => call({ status: 500 })),
      call({ status: null, relayError: 'timeout' }),
      call(),
    ];
    const kept = bundleLiveCalls(late, line);
    expect(kept).toHaveLength(502);
    expect(workingCallMet(kept, line, ['agent'])).toBe(true);
    expect(
      workingCallMet(bundleLiveCalls(late.slice(0, 601), line), line, [
        'agent',
      ]),
    ).toBeNull();

    // Relay refusal splitting between default steps and custom command
    const passed: CheckPhaseRead = {
      result: {
        status: 'passed',
        custom: {
          status: 'passed',
          exitCode: 0,
          durationMs: 10,
          outputStart: 0,
        },
        customRefused: [],
      },
      outputTail: '',
      missingNames: [],
    };
    const failedCustom: CheckPhaseRead = {
      result: {
        status: 'passed',
        custom: {
          status: 'failed',
          exitCode: 1,
          durationMs: 10,
          outputStart: 0,
        },
        customRefused: [],
      },
      outputTail: '',
      missingNames: [],
      customFailingStep: { missingNames: [], incomplete: false },
    };
    const refusal = call({ phase: 'check', status: 401 });
    expect(
      successCheckOutcome({
        configured: true,
        ran: { default: false, custom: true },
        baseline: passed,
        after: withRelayRefusals(failedCustom, [refusal]),
        change: { patch: '', whole: true },
        brandDomains: ['api.acme.com'],
      }).status,
    ).toBe('needs_key');
    expect(
      withRelayRefusals(failedCustom, [
        refusal,
        refusal,
        call({ phase: 'agent', status: 403 }),
      ])?.result.customRefused,
    ).toEqual([{ host: 'api.acme.com', status: 401 }]);

    const defaultFailed: CheckPhaseRead = {
      result: {
        status: 'failed',
        exitCode: 1,
        failedStep: 'build',
        failedOutputStart: 0,
        refused: [],
        custom: {
          status: 'passed',
          exitCode: 0,
          durationMs: 10,
          outputStart: 0,
        },
        customRefused: [],
        customStartedAt: Date.parse('2026-12-10T12:00:05.000Z'),
      },
      outputTail: '',
      missingNames: [],
      failingStep: { missingNames: [], incomplete: false },
    };
    const merged = withRelayRefusals(defaultFailed, [
      call({ phase: 'check', status: 401, at: '2026-12-10T12:00:01.000Z' }),
      call({
        phase: 'check',
        status: 403,
        host: 'eu.acme.com',
        at: '2026-12-10T12:00:09.000Z',
      }),
    ]);
    expect(merged?.result.refused).toEqual([
      { host: 'api.acme.com', status: 401 },
    ]);
    expect(merged?.result.customRefused).toEqual([
      { host: 'eu.acme.com', status: 403 },
    ]);
    expect(
      successCheckOutcome({
        configured: true,
        ran: { default: true, custom: true },
        baseline: passed,
        after: merged,
        change: { patch: '', whole: true },
        brandDomains: ['api.acme.com'],
      }).status,
    ).toBe('needs_key');
  });
});
