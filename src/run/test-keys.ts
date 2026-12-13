/**
 * ABOUTME: Test keys and the working call (spec 53), shared by the self-run relay and DevTune's hosted relay: which
 * variable names a key may use, which hosts it may name, a key and a working call as a setup holds them, a live call
 * as the relay records it, and how a run's live calls grade its working call (§4.2). No Node built-in, so every
 * workspace that reads a setup's schema can import it; the placeholder, swap and scrub, which handle a key's value,
 * are `test-key-swap.ts`'s.
 */
import { z } from 'zod';

/** How a key sits in its header: `Bearer {key}`, `Basic base64({user}:{password})` with the key in either part, or the bare key. */
export const TEST_KEY_FORMS = ['bearer', 'basic', 'bare'] as const;
export type TestKeyForm = (typeof TEST_KEY_FORMS)[number];

/** The most keys one setup attaches, as DevTune's `agent_pick_test_key_names_valid` takes them. */
export const TEST_KEYS_MAX = 10;
/** The most API hosts one key names. */
export const TEST_KEY_HOSTS_MAX = 5;
/** The longest variable name a key may use. */
export const TEST_KEY_NAME_MAX = 64;
/** The longest working call label. */
export const WORKING_CALL_LABEL_MAX = 120;
/** The longest path prefix a working call names. */
export const WORKING_CALL_PATH_MAX = 200;
/** The methods a working call may name. */
export const WORKING_CALL_METHODS = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
] as const;
export type WorkingCallMethod = (typeof WORKING_CALL_METHODS)[number];
/** The longest header name a key goes in. */
export const TEST_KEY_HEADER_MAX = 64;
/** The header a key goes in unless it names another. */
export const DEFAULT_TEST_KEY_HEADER = 'Authorization';

/**
 * The shape of a key's variable name: a capital, then up to 63 capitals, digits and underscores. The same set as
 * DevTune's `public.agent_pick_test_key_name_valid` (apps/web/supabase/schemas/099-agent-picks.sql), which these
 * three exports mirror as data.
 */
export const TEST_KEY_NAME_PATTERN = '^[A-Z][A-Z0-9_]{0,63}$';

/**
 * Prefixes a key's variable may not start with: the runner's own, the agents' credentials, endpoints and settings,
 * their homes, and Node and npm settings run-agent.sh and check.sh set.
 */
export const RESERVED_TEST_KEY_PREFIXES = [
  'AGENT_PICKS_',
  'AGENTPICKS_',
  'ANTHROPIC_',
  'CLAUDE_CODE_',
  'OPENAI_',
  'CODEX_',
  'GEMINI_',
  'GOOGLE_GEMINI_',
  'AGY_',
  'OPENCODE_',
  'PI_CODING_AGENT_',
  'XDG_',
  'NODE_',
  'NPM_CONFIG_',
] as const;

/**
 * Variables a key may not use: the proxy and CA variables run-agent.sh and check.sh set, what every process reads,
 * the runner's own settings, and the agents' settings and credentials no prefix covers.
 */
export const RESERVED_TEST_KEY_NAMES = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  'PIP_CERT',
  'AWS_CA_BUNDLE',
  'CARGO_HTTP_CAINFO',
  'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH',
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'TERM',
  'CI',
  'DEBIAN_FRONTEND',
  'COREPACK_ENABLE_DOWNLOAD_PROMPT',
  'NEXT_TELEMETRY_DISABLED',
  'IS_SANDBOX',
  'DISABLE_AUTOUPDATER',
  'MAX_TURNS',
  'EARLY_STOP_GRACE',
  'WATCH',
  'CLAUDE_CONFIG_DIR',
  'META_API_KEY',
] as const;

const keyNamePattern = new RegExp(TEST_KEY_NAME_PATTERN);
const reservedNames: ReadonlySet<string> = new Set(RESERVED_TEST_KEY_NAMES);

/** Why a key's variable name is refused, or null for one a key may use. */
export function testKeyNameProblem(name: string): string | null {
  if (!keyNamePattern.test(name))
    return `Name the variable with capitals, digits and underscores, starting with a capital, such as ACME_API_KEY, up to ${TEST_KEY_NAME_MAX} characters.`;
  if (
    reservedNames.has(name) ||
    RESERVED_TEST_KEY_PREFIXES.some((prefix) => name.startsWith(prefix))
  )
    return `${name} is a variable the runner or the agent itself uses. Name the key another variable, such as ACME_API_KEY.`;
  return null;
}

/**
 * Endings only a private network resolves, and the names RFC 6761 reserves. The same set as DevTune's
 * `public.agent_pick_test_key_host_valid`, which this and TEST_KEY_HOST_PATTERN mirror.
 */
export const TEST_KEY_INTERNAL_SUFFIXES = [
  'localhost',
  'local',
  'localdomain',
  'internal',
  'intranet',
  'lan',
  'home',
  'corp',
  'private',
  'test',
  'example',
  'invalid',
  'arpa',
] as const;

/** A lowercase DNS name of two labels or more whose last label starts with a letter, so no IPv4 literal passes. */
export const TEST_KEY_HOST_PATTERN =
  '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$';
const dnsName = new RegExp(TEST_KEY_HOST_PATTERN);

/**
 * DevTune's own domains, served by the app the hosted relay runs in, and the pattern of its Vercel deployments: a key
 * host there would send the sandbox's own calls to DevTune through the relay. The same list as DevTune's
 * `public.agent_pick_test_key_host_valid`.
 */
const DEVTUNE_DOMAINS = ['devtune.ai', 'agentpicks.com'];
const DEVTUNE_DEPLOYMENT = /^devtuneai(-[a-z0-9-]+-plgeek)?\.vercel\.app$/;

/** Why a key's API host is refused, or null for a public DNS name such as `api.acme.com`. */
export function testKeyHostProblem(host: string): string | null {
  if (host.length > 253 || !dnsName.test(host))
    return `Give ${host} as a DNS name such as api.acme.com, in lower case, without a scheme, port, path or IP address.`;
  if (TEST_KEY_INTERNAL_SUFFIXES.some((suffix) => host.endsWith(`.${suffix}`)))
    return `${host} names a host only a private network resolves. Give the API's public host, such as api.acme.com.`;
  if (
    DEVTUNE_DEPLOYMENT.test(host) ||
    DEVTUNE_DOMAINS.some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    )
  )
    return `${host} is DevTune's own host. Give your API's host, such as api.acme.com.`;
  return null;
}

/**
 * Header names a key may not go in, compared without case: they frame or route the request rather than carry a
 * credential. The same set as DevTune's `public.agent_pick_test_key_header_valid`, with the prefixes the sandbox
 * firewall adds (RESERVED_TEST_KEY_HEADER_PREFIXES).
 */
export const RESERVED_TEST_KEY_HEADERS = [
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
  'proxy-connection',
  'forwarded',
] as const;
export const RESERVED_TEST_KEY_HEADER_PREFIXES = [
  'vercel-',
  'x-forwarded-',
] as const;
const reservedHeaders: ReadonlySet<string> = new Set(RESERVED_TEST_KEY_HEADERS);

/** A key's variable name, wherever one is given. */
export const testKeyNameSchema = z.string().superRefine((name, ctx) => {
  const problem = testKeyNameProblem(name);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});
const keyNameSchema = testKeyNameSchema;

/** The test keys a setup attaches by name, as DevTune's saves take them: up to TEST_KEYS_MAX, each once. */
export const testKeyNamesSchema = z
  .array(testKeyNameSchema)
  .max(TEST_KEYS_MAX, { message: `Attach up to ${TEST_KEYS_MAX} keys.` })
  .refine((names) => new Set(names).size === names.length, {
    message: 'Name each key once.',
  });

/** A key's API host, wherever one is given: trimmed, lower-cased, and a public DNS name. */
export const testKeyHostSchema = z
  .string()
  .trim()
  .toLowerCase()
  .superRefine((host, ctx) => {
    const problem = testKeyHostProblem(host);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

/** The header a key goes in, wherever one is given: an HTTP field name that carries a credential. */
export const testKeyHeaderSchema = z
  .string()
  .regex(
    new RegExp(`^[A-Za-z0-9!#$%&'*+.^_\`|~-]{1,${TEST_KEY_HEADER_MAX}}$`),
    {
      message: `Name the header as the API spells it, such as Authorization, up to ${TEST_KEY_HEADER_MAX} characters.`,
    },
  )
  .refine(
    (name) =>
      !reservedHeaders.has(name.toLowerCase()) &&
      !RESERVED_TEST_KEY_HEADER_PREFIXES.some((prefix) =>
        name.toLowerCase().startsWith(prefix),
      ),
    {
      message:
        'A key goes in a header that carries a credential, such as Authorization.',
    },
  );
const headerNameSchema = testKeyHeaderSchema;

/**
 * A key a setup attaches, as a setup file names it: the variable the agent reads it from, the header it goes in
 * (`Authorization` by default) and its form (`bearer` by default), and the 1 to 5 API hosts the relay adds it for.
 * Never its value.
 */
export const testKeySchema = z
  .object({
    name: keyNameSchema.describe(
      'The variable the agent reads the key from, such as ACME_API_KEY. A run reads the key from this variable where it runs, and the agent sees a placeholder in it.',
    ),
    header: headerNameSchema
      .optional()
      .describe(
        `The header the API reads the key from. Default ${DEFAULT_TEST_KEY_HEADER}.`,
      ),
    form: z
      .enum(TEST_KEY_FORMS, {
        error: `Use a form: ${TEST_KEY_FORMS.join(', ')}.`,
      })
      .optional()
      .describe(
        'How the key sits in the header: bearer (Bearer <key>), basic (Basic auth with the key as the user or the password) or bare (the key alone). Default bearer.',
      ),
    hosts: z
      .array(testKeyHostSchema)
      .min(1, { message: 'Name the API host the key is for.' })
      .max(TEST_KEY_HOSTS_MAX, {
        message: `Name up to ${TEST_KEY_HOSTS_MAX} hosts.`,
      })
      .refine((hosts) => new Set(hosts).size === hosts.length, {
        message: 'Name each host once.',
      })
      .describe(
        `The API hosts the key is added for, 1 to ${TEST_KEY_HOSTS_MAX} public DNS names such as api.acme.com.`,
      ),
  })
  .strict();

export type TestKeyEntry = z.infer<typeof testKeySchema>;

/**
 * A key a setup file attaches by name alone: one stored in DevTune, whose header and hosts DevTune holds. Hosted runs
 * add it; a self-run has no value or hosts for it, so its working call reads Unmeasured.
 */
export const storedTestKeySchema = testKeyNameSchema.describe(
  'A test key stored in DevTune, by its variable name alone, such as ACME_API_KEY. Hosted tests add it; a self-run needs the key defined in the file, with its hosts, to add it.',
);

/** A setup file's `check.keys` entry: a key defined in the file, or one stored in DevTune, by name. */
export const setupTestKeySchema = z.union([testKeySchema, storedTestKeySchema]);
export type SetupTestKeyEntry = z.infer<typeof setupTestKeySchema>;

/** A `check.keys` entry's variable name, whichever form it takes. */
export const testKeyEntryName = (entry: SetupTestKeyEntry) =>
  typeof entry === 'string' ? entry : entry.name;

/** A key with its defaults filled: what a relay needs, its value apart. */
export interface TestKey {
  name: string;
  header: string;
  form: TestKeyForm;
  hosts: string[];
}

/** A setup file's key with its header and form defaults filled. */
export function testKey(entry: TestKeyEntry): TestKey {
  return {
    name: entry.name,
    header: entry.header ?? DEFAULT_TEST_KEY_HEADER,
    form: entry.form ?? 'bearer',
    hosts: entry.hosts,
  };
}

/** A control character, which neither a label nor a path may hold, as DevTune's `[[:cntrl:]]` refuses. */
const CONTROL = /\p{Cc}/u;

/**
 * The live request that proves the job is done (§4.1): a host of the setup's keys, optionally a method and a path
 * prefix, a status (`2xx` by default, or one code), and which calls count: the run's (the agent's and the check's,
 * the default) or the check's only. The label is shown on screens and never sent to the agent.
 */
export const workingCallSchema = z
  .object({
    label: z
      .string()
      .trim()
      .min(1, { message: 'Label the working call, such as "An email sends".' })
      .max(WORKING_CALL_LABEL_MAX, {
        message: `Keep the label to ${WORKING_CALL_LABEL_MAX} characters.`,
      })
      .refine((label) => !CONTROL.test(label), {
        message: 'Write the label as one line.',
      })
      .describe(
        `Plain words, up to ${WORKING_CALL_LABEL_MAX} characters, such as "An email sends". Shown with results; never sent to the agent.`,
      ),
    host: testKeyHostSchema.describe(
      "The API host the call goes to, one of the keys' hosts. A host no key covers can't be met, so the working call reads Unmeasured.",
    ),
    method: z
      .enum(WORKING_CALL_METHODS, {
        error: `Give an HTTP method: ${WORKING_CALL_METHODS.join(', ')}.`,
      })
      .optional()
      .describe('The HTTP method, such as POST. Any method by default.'),
    path_prefix: z
      .string()
      .max(WORKING_CALL_PATH_MAX, {
        message: `Keep the path to ${WORKING_CALL_PATH_MAX} characters.`,
      })
      .regex(/^\/[^?#\s]*$/, {
        message:
          'Give a path starting with /, such as /emails, without a query.',
      })
      .refine((path) => !CONTROL.test(path), {
        message:
          'Give a path starting with /, such as /emails, without a query.',
      })
      .optional()
      .describe(
        'The start of the request path, such as /emails. Any path by default.',
      ),
    status: z
      .union([z.literal('2xx'), z.int().min(100).max(599)], {
        error: 'Give 2xx or one status code, such as 201.',
      })
      .optional()
      .describe('2xx, the default, or one status code, such as 201.'),
    counts: z
      .enum(['run', 'check'], { error: 'Use run or check.' })
      .optional()
      .describe(
        "Which calls count: run (the agent's own calls or the check's, the default) or check (the check's only, so the code the agent left makes the call; needs a check command that makes it).",
      ),
  })
  .strict();

export type WorkingCallEntry = z.infer<typeof workingCallSchema>;

/** A working call with its defaults filled, as a run grades it and DevTune stores it. */
export type WorkingCall = {
  label: string;
  host: string;
  method: WorkingCallMethod | null;
  path_prefix: string | null;
  status: '2xx' | number;
  counts: 'run' | 'check';
};

/** A setup file's working call with its defaults filled. */
export function workingCall(entry: WorkingCallEntry): WorkingCall {
  return {
    label: entry.label,
    host: entry.host,
    method: entry.method ?? null,
    path_prefix: entry.path_prefix ?? null,
    status: entry.status ?? '2xx',
    counts: entry.counts ?? 'run',
  };
}

/**
 * A working call as DevTune's saves take it: a job file's, which may also give a method or path prefix as null for
 * none. `savedWorkingCallSchema` reads it with its defaults filled.
 */
export const savedWorkingCallInputSchema = workingCallSchema.extend({
  method: workingCallSchema.shape.method
    .unwrap()
    .nullable()
    .optional()
    .describe('The HTTP method, such as POST; null or absent for any.'),
  path_prefix: workingCallSchema.shape.path_prefix
    .unwrap()
    .nullable()
    .optional()
    .describe(
      'The start of the request path, such as /emails, without a query; null or absent for any.',
    ),
});

/**
 * A working call as DevTune's saves take it and its reads return it, its defaults filled, as DevTune's
 * `public.agent_pick_working_call_valid` holds it once its null fields are left out.
 */
export const savedWorkingCallSchema = savedWorkingCallInputSchema.transform(
  (line): WorkingCall =>
    workingCall({
      ...line,
      method: line.method ?? undefined,
      path_prefix: line.path_prefix ?? undefined,
    }),
);

/** The relay's phases a call can be recorded in: the setup and baseline check, the agent, the check after it. */
export const LIVE_CALL_PHASES = ['setup', 'agent', 'check'] as const;
export type LiveCallPhase = (typeof LIVE_CALL_PHASES)[number];

/**
 * One request the relay forwarded, or failed to (§1, §2.3 step 6): its phase, method, host, path without its query,
 * the upstream status or, when the relay itself failed, `relayError` naming how, whether a key went in, and when. No
 * header, body or query. A failure before the request was read (a TLS handshake the client refused) has no method or
 * path.
 */
export const liveCallSchema = z
  .object({
    phase: z.enum(LIVE_CALL_PHASES),
    method: z.string().min(1).max(16).nullable(),
    host: z.string().min(1).max(253),
    path: z.string().max(500).nullable(),
    status: z.int().min(100).max(599).nullable(),
    relayError: z.string().min(1).max(40).nullable(),
    keyAdded: z.boolean(),
    at: z.iso.datetime({ offset: true }),
  })
  .refine((call) => (call.status === null) !== (call.relayError === null), {
    message: 'a live call has an upstream status or a relay error, not both',
  });

export type LiveCall = z.infer<typeof liveCallSchema>;

/** The phases whose calls a working call counts: the agent's and the check's, or the check's only. */
export function workingCallPhases(
  counts: WorkingCall['counts'],
): LiveCallPhase[] {
  return counts === 'check' ? ['check'] : ['agent', 'check'];
}

/**
 * Whether one call matches every field of the working call. A call the relay failed never matches, and neither does one
 * it added no key to: the working call proves a call made with the customer's key worked.
 */
export function meetsWorkingCall(
  call: Pick<LiveCall, 'method' | 'host' | 'path' | 'status' | 'keyAdded'>,
  line: Pick<WorkingCall, 'host' | 'method' | 'path_prefix' | 'status'>,
): boolean {
  if (call.status === null || !call.keyAdded) return false;
  if (call.host.toLowerCase() !== line.host.toLowerCase()) return false;
  if (line.method && call.method?.toUpperCase() !== line.method.toUpperCase())
    return false;
  if (line.path_prefix && !(call.path ?? '').startsWith(line.path_prefix))
    return false;
  return line.status === '2xx'
    ? call.status >= 200 && call.status <= 299
    : call.status === line.status;
}

/**
 * Whether a run met its working call (§4.2), from the live calls of its last sandbox: true when a call in `phases`
 * that carried a key matches every field; otherwise null, read as Unmeasured, when the relay recorded any
 * `relayError`, since a relay failure is never counted as the agent's; otherwise false.
 */
export function workingCallMet(
  calls: readonly Pick<
    LiveCall,
    'phase' | 'method' | 'host' | 'path' | 'status' | 'relayError' | 'keyAdded'
  >[],
  line: Pick<WorkingCall, 'host' | 'method' | 'path_prefix' | 'status'>,
  phases: readonly LiveCallPhase[],
): boolean | null {
  if (
    calls.some(
      (call) => phases.includes(call.phase) && meetsWorkingCall(call, line),
    )
  )
    return true;
  return calls.some((call) => call.relayError !== null) ? null : false;
}

/** Why a graded working call reads Unmeasured: a key the setup names wasn't set, the relay failed, or the check it counts didn't run. */
export const WORKING_CALL_UNMEASURED = [
  'key_not_set',
  'working_call_host_unkeyed',
  'relay_failed',
  'check_not_run',
] as const;
export type WorkingCallUnmeasured = (typeof WORKING_CALL_UNMEASURED)[number];

/**
 * A run's working call, graded (§4.2): met when a call it counts, carrying a key, matches it. Otherwise Unmeasured
 * (null), with why, when a key the setup names wasn't set (`unsetKeys`), since the relay couldn't add it; when none of
 * the run's keys covers the working call's host (`keyHosts`, when given), since the relay forwards no call to it; when the
 * relay recorded a failure; or when the working call counts the check's calls and the check after the agent didn't run or
 * couldn't (`checkRan` false). Not met only when every phase it counts ran and the relay vouches for its calls.
 */
export function gradeWorkingCall(input: {
  calls: Parameters<typeof workingCallMet>[0];
  line: Pick<
    WorkingCall,
    'host' | 'method' | 'path_prefix' | 'status' | 'counts'
  >;
  unsetKeys: readonly string[];
  /** The hosts of the keys the run relays; absent, the working call's host isn't checked. */
  keyHosts?: readonly string[];
  checkRan: boolean;
}): { met: boolean | null; unmeasured: WorkingCallUnmeasured | null } {
  const unmeasured = (why: WorkingCallUnmeasured) => ({
    met: null,
    unmeasured: why,
  });
  if (input.unsetKeys.length) return unmeasured('key_not_set');
  if (input.keyHosts && !input.keyHosts.includes(input.line.host))
    return unmeasured('working_call_host_unkeyed');
  const phases = workingCallPhases(input.line.counts);
  const met = workingCallMet(input.calls, input.line, phases);
  if (met === true) return { met, unmeasured: null };
  if (met === null) return unmeasured('relay_failed');
  return phases.includes('check') && !input.checkRan
    ? unmeasured('check_not_run')
    : { met, unmeasured: null };
}
