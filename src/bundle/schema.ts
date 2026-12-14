/**
 * ABOUTME: The format of a self-run bundle, the directory `agentpicks run` writes for one run and
 * DevTune ingests: `manifest.json` (the run's context), `redactions.json` (what redaction removed)
 * and `artifacts/<name>` for each artifact the run captured, already redacted. A `use` run's manifest also carries
 * its success check. The schemas parse both JSON files; the server imports them to read an upload.
 */
import { z } from 'zod';

import { REQUEST_INTENTS } from '../catalogue/prompt-intents';
import { bundleCheckFrom015 } from '../names-0-15';
import { AGENT_KINDS } from '../run/agent-kind';
import { RUN_ARTIFACTS } from '../run/sandbox-run';
import {
  WORKING_CALL_LABEL_MAX,
  WORKING_CALL_UNMEASURED,
  liveCallSchema,
  TEST_KEY_NAME_MAX,
  TEST_KEYS_MAX,
} from '../run/test-keys';
import { CHECK_FILE_PATH_MAX, CHECK_FILE_PATTERN } from '../setup/rules';

/**
 * Whether a remote address holds only its host and path: no `@` before the host (userinfo), no
 * query or fragment, and no `transport::` helper prefix.
 */
export function isHostAndPath(url: string): boolean {
  if (/[?#]/.test(url) || url.includes('::')) return false;
  const authority = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/]*)/.exec(url)?.[1];
  return !(authority ?? url.split(':')[0]!).includes('@');
}

/** The bundle format's version; a reader refuses one it does not know. */
export const BUNDLE_VERSION = 1;

/** Where each part of a bundle lives, relative to its directory. */
export const BUNDLE_PATHS = {
  manifest: 'manifest.json',
  redactions: 'redactions.json',
  artifacts: 'artifacts',
} as const;

const artifactName = z.enum(RUN_ARTIFACTS);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/** One captured artifact as written to `artifacts/<name>`: its size and SHA-256 after redaction. */
export const bundleArtifactSchema = z.object({
  name: artifactName,
  bytes: z.number().int().nonnegative(),
  sha256,
  /** Byte counts after redaction, before and after whole-line trimming for upload. Older readers ignore this field. */
  truncation: z
    .object({
      originalBytes: z.number().int().nonnegative(),
      keptBytes: z.number().int().nonnegative(),
    })
    .optional(),
});

/** A `use` run's success check status after the agent, as spec 49 §3.3 names each case. */
export const CHECK_STATUSES = [
  'passed',
  'failed',
  'timed_out',
  'baseline_failed',
  'not_configured',
  'check_edited',
  'needs_key',
  'error',
] as const;

export type CheckStatus = (typeof CHECK_STATUSES)[number];

/** The most check files a check_edited record names: the files a setup lists, with room for its default check's. */
export const EDITED_FILES_MAX = 50;

/** The longest reason an error check records. */
export const CHECK_REASON_MAX = 300;

/** A customer's command's result in one phase: `not_found` is exit 127, its program missing. */
const commandStatus = z.enum(['passed', 'failed', 'timed_out', 'not_found']);

/** The most live calls a manifest lists beside the one that met the working call and the first relay failure. */
export const BUNDLE_LIVE_CALLS_MAX = 500;

/**
 * A use run's working call as it was graded (spec 53 §4.2, `gradeWorkingCall`): the setup's line, with its defaults
 * filled, and `met`, true when a live call the working call counts matched it, false when none did, and null (Unmeasured)
 * with why (the unmeasured field): a key the setup names wasn't set where the run ran (`unsetKeys`, of which `storedKeys`
 * are stored in DevTune), the relay failed, or the check the working call counts didn't run.
 */
export const bundleWorkingCallSchema = z
  .object({
    label: z.string().min(1).max(WORKING_CALL_LABEL_MAX),
    host: z.string().min(1).max(253),
    method: z.string().min(1).max(16).nullable(),
    path_prefix: z.string().min(1).max(500).nullable(),
    status: z.union([z.literal('2xx'), z.int().min(100).max(599)]),
    counts: z.enum(['run', 'check']),
    met: z.boolean().nullable(),
    unmeasured: z.enum(WORKING_CALL_UNMEASURED).nullable(),
    unsetKeys: z
      .array(z.string().min(1).max(TEST_KEY_NAME_MAX))
      .max(TEST_KEYS_MAX),
    /** Of unsetKeys, those the setup names as stored in DevTune, which a self-run can't add; absent with none. */
    storedKeys: z
      .array(z.string().min(1).max(TEST_KEY_NAME_MAX))
      .max(TEST_KEYS_MAX)
      .optional(),
  })
  .refine((line) => (line.met === null) === (line.unmeasured !== null), {
    message: 'an Unmeasured working call says why, and only it does',
  });

export type BundleWorkingCall = z.infer<typeof bundleWorkingCallSchema>;

/**
 * A `use` run's success check (spec 49 §3.2), in the shape of its `agent_pick_run_checks` row (`successCheckRecord`):
 * what ran (`source`, the digest of its default steps and command, and the runner version), the test app's own check
 * before the agent started (`baselineStatus`) under its time limit, the customer's command before and after the agent
 * (`customBaselineStatus`, which never decides the run, and `customStatus`) under its own, the status after the agent
 * exited, and the exit code and duration of the step it was decided on. A failure kind says why a failed check, or one
 * that hit a credential wall, failed; no other status has one. A check_edited check also names the check files the
 * agent changed (`editedFiles`) when the run recorded any; a bundle from before runs recorded them has none.
 */
export const bundleCheckSchema = z
  .object({
    source: z.enum(['default', 'custom', 'both']),
    /** SHA-256 of the default steps and the command (`successCheckDigest`); null when it ran neither. */
    commandDigest: sha256.nullable(),
    // Every value fits its agent_pick_run_checks column, so a check upload accepted is never refused at analysis.
    version: z.string().max(100).regex(/\S/),
    /** The default steps' time limit, in seconds; null when they did not run. */
    timeLimitSec: z.int32().positive().nullable(),
    baselineStatus: z.enum(['passed', 'failed', 'timed_out']).nullable(),
    /** The command's results and time limit, in seconds; null without a command. */
    customStatus: commandStatus.nullable(),
    customBaselineStatus: commandStatus.nullable(),
    customTimeLimitSec: z.int32().positive().nullable(),
    status: z.enum(CHECK_STATUSES),
    exitCode: z.int32().nullable(),
    durationMs: z.int32().nonnegative().nullable(),
    failureKind: z.enum(['build', 'typecheck', 'custom', 'other']).nullable(),
    /** The working call, graded; absent when the setup has none, and from an agentpicks before 0.15.0. */
    workingCall: bundleWorkingCallSchema.optional(),
    /** The check files the agent edited, deleted or created, as paths from the test app's root; only on check_edited. */
    editedFiles: z
      .array(
        z
          .string()
          .max(CHECK_FILE_PATH_MAX)
          .regex(new RegExp(CHECK_FILE_PATTERN)),
      )
      .min(1)
      .max(EDITED_FILES_MAX)
      .optional(),
    /**
     * Why an error check couldn't run, when the run recorded one (`runVerifiedCheck`); a reader that doesn't know the
     * field drops it and reads the error as before.
     */
    reason: z.string().min(1).max(CHECK_REASON_MAX).optional(),
  })
  .refine(
    (check) =>
      (check.failureKind !== null) ===
      (check.status === 'failed' || check.status === 'needs_key'),
    {
      message:
        'a failure kind goes with a failed or needs_key check, and only with one',
    },
  )
  .refine((check) => check.reason === undefined || check.status === 'error', {
    message: 'a reason goes only with an error check',
  });

export type BundleCheck = z.infer<typeof bundleCheckSchema>;

/** A bundle's check as a manifest holds it, from this agentpicks or from 0.15.0 (`bundleCheckFrom015`). */
export const bundleCheckInputSchema = z.preprocess(
  bundleCheckFrom015,
  bundleCheckSchema,
);

/**
 * A run's context (spec 46 §3.7), as the customer's machine reports it; nothing in it is
 * verified, so it is never published. It names the starter (`stack`) or the customer's
 * repository (`repository`) the run tested, never both.
 */
export const bundleManifestSchema = z
  .object({
    bundleVersion: z.literal(BUNDLE_VERSION),
    /** Generated by the runner for this run. */
    runId: z.uuid(),
    runner: z.object({
      name: z.literal('@devtune/agentpicks'),
      version: z.string().min(1),
    }),
    agent: z.object({
      kind: z.enum(AGENT_KINDS),
      /** The version the sandbox ran: the one installed on the host, or the pin of an agent with no npm release. */
      version: z.string().min(1),
      /** The model the agent was asked for; `default` is the agent's own default. */
      model: z.string().min(1),
    }),
    /** `process.platform` and `process.arch` of the machine that ran it. */
    host: z.object({ os: z.string().min(1), arch: z.string().min(1) }),
    sandbox: z.object({
      provider: z.literal('docker'),
      /** The id (`sha256:…`) of the image the container ran. */
      imageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      /** The address the container reached the internet from; null when it could not be read. */
      egressIp: z.union([z.ipv4(), z.ipv6()]).nullable(),
    }),
    /** The committed starter the project was laid down from (`--stack`). */
    stack: z
      .object({
        slug: z.string().min(1),
        starter: z.string().min(1),
        /** SHA-256 of the starter's committed files and lockfiles, as uploaded to the sandbox. */
        lockDigest: sha256,
      })
      .optional(),
    /** The customer's repository the project was copied from (`--repo`), at the commit tested. */
    repository: z
      .object({
        /** The `origin` remote, or the first remote, as host and path; null with none or one not read with confidence. */
        remoteUrl: z
          .string()
          .min(1)
          .refine(isHostAndPath, {
            message: 'a remote URL is its host and path alone',
          })
          .nullable(),
        /** The full commit id, which is also the baseline the diff is taken against. */
        commit: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
      })
      .optional(),
    request: z.object({
      category: z.string().min(1),
      intent: z.enum(REQUEST_INTENTS),
      /** The exact prompt the agent received. */
      prompt: z.string().min(1),
    }),
    /** A `use` run's success check; absent when none ran (`--no-check`), and on every other run. */
    check: bundleCheckInputSchema.optional(),
    /**
     * A use run with test keys: the calls its relay forwarded to the keys' hosts, or failed to, in order, the first
     * `BUNDLE_LIVE_CALLS_MAX` and then any later call that met the working call or recorded a relay failure, so the
     * working call grades the same from these. Absent on a run without keys, and from an agentpicks before 0.15.0.
     */
    liveCalls: z
      .array(liveCallSchema)
      .max(BUNDLE_LIVE_CALLS_MAX + 2)
      .optional(),
    startedAt: z.iso.datetime({ offset: true }),
    finishedAt: z.iso.datetime({ offset: true }),
    artifacts: z.array(bundleArtifactSchema),
  })
  .refine((m) => (m.stack === undefined) !== (m.repository === undefined), {
    message: 'a manifest names a stack or a repository, not both',
  })
  .refine((m) => m.check === undefined || m.request.intent === 'use', {
    message: 'only a use run carries a success check',
  })
  .refine((m) => m.liveCalls === undefined || m.request.intent === 'use', {
    message: 'only a use run carries live calls',
  });

/** What redaction removed before the bundle was written: masked spans, per artifact. */
export const redactionSummarySchema = z.object({
  bundleVersion: z.literal(BUNDLE_VERSION),
  total: z.number().int().nonnegative(),
  byArtifact: z.partialRecord(artifactName, z.number().int().nonnegative()),
});

export type BundleArtifact = z.infer<typeof bundleArtifactSchema>;
export type BundleManifest = z.infer<typeof bundleManifestSchema>;
export type RedactionSummary = z.infer<typeof redactionSummarySchema>;
