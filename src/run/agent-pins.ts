/**
 * ABOUTME: An agent pin set: every pin a hosted run's agent install reads that moves when an agent releases. These are
 * the agent CLIs' and pnpm's lock (`agent-tools`: Claude Code and Codex), Pi's lock (`pi-tools`), OpenCode's version
 * and lock, and the Antigravity CLI's and Muse Code's release builds. A test records the set it was queued under, so
 * its runs keep installing that set. `CODE_AGENT_PINS` is this code's own set. `agentPinsSchema` parses a stored one.
 * `agentPinsHash` names a set by its content.
 */
import { createHash } from 'node:crypto';

import { z } from 'zod';

import { lockedStarter } from '../assets/locked-starter';
import type { AgentKind } from './agent-kind';
import { AGENT_NPM_PACKAGES } from './agent-version';
import { ANTIGRAVITY_LOCK } from './antigravity-lock';
import { MUSE_CODE_AARCH64_LOCK, MUSE_CODE_LOCK } from './muse-code-lock';
import { OPENCODE_VERSION } from './opencode';
import { OPENCODE_LOCK } from './opencode-lock';

/** A version as an install script checks it: three numbers, then an optional `-` or `+` suffix. */
const version = z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);

/** A release build as an install script downloads it: an https URL it single-quotes, and the size and SHA-256 it checks. */
const build = {
  url: z.string().regex(/^https:\/\/[^\s'"\\]+$/),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
};

/** A path `unpack` lays a locked entry down at: relative, on one line, and never above the directory it unpacks into. */
const path = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !/[\t\n\r]/.test(value) &&
      !value.startsWith('/') &&
      !value.split('/').includes('..'),
  );

const lockedEntry = z.union([
  z.strictObject({
    path,
    kind: z.literal('file'),
    executable: z.boolean(),
    text: z.string(),
  }),
  z.strictObject({
    path,
    kind: z.literal('file'),
    executable: z.boolean(),
    base64: z.base64(),
  }),
  z.strictObject({ path, kind: z.literal('dir') }),
  z.strictObject({ path, kind: z.literal('link'), target: z.string() }),
]);

const lock = z.strictObject({
  files: z.array(lockedEntry),
  locks: z.array(lockedEntry),
});

/**
 * A pin set as it is stored. Parsing rebuilds every object in this schema's key order, which is the order of the
 * code's lock constants. That way a set read back from jsonb, which reorders keys, fingerprints as it did when queued.
 * Strict, so a set that pins something this code would not install is refused rather than half-installed.
 */
export const agentPinsSchema = z.strictObject({
  agentTools: lock,
  piTools: lock,
  opencode: z.strictObject({ version, lock }),
  antigravity: z.strictObject({
    version,
    ...build,
    aarch64: z.strictObject(build),
  }),
  museCode: z.strictObject({ version, ...build }),
  museCodeAarch64: z.strictObject(build),
});

export type AgentPins = z.infer<typeof agentPinsSchema>;

/**
 * This code's pins. A run installs them when its test recorded no pin set, and every self-run does. The two npm locks
 * load from `starters.pack.gz` only when read, so importing this loads nothing.
 */
export const CODE_AGENT_PINS: AgentPins = {
  get agentTools() {
    return lockedStarter('agent-tools');
  },
  get piTools() {
    return lockedStarter('pi-tools');
  },
  opencode: { version: OPENCODE_VERSION, lock: OPENCODE_LOCK },
  antigravity: ANTIGRAVITY_LOCK,
  museCode: MUSE_CODE_LOCK,
  museCodeAarch64: MUSE_CODE_AARCH64_LOCK,
};

/**
 * A set's name: the SHA-256 of its JSON with every object's keys sorted, so the same content has the same name however
 * it was stored or read back.
 */
export function agentPinsHash(pins: AgentPins): string {
  return createHash('sha256')
    .update(JSON.stringify(sortedKeys(pins)))
    .digest('hex');
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (!value || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, sortedKeys(record[key])]),
  );
}

/** The version of each agent a set installs, as its locks and builds name them. */
export function agentPinVersions(pins: AgentPins): Record<AgentKind, string> {
  return {
    claude_code: lockedVersion(
      pins.agentTools,
      AGENT_NPM_PACKAGES.claude_code.package,
    ),
    codex: lockedVersion(pins.agentTools, AGENT_NPM_PACKAGES.codex.package),
    opencode: pins.opencode.version,
    pi: lockedVersion(pins.piTools, AGENT_NPM_PACKAGES.pi.package),
    muse_code: pins.museCode.version,
    antigravity: pins.antigravity.version,
  };
}

const packageLockSchema = z.object({
  packages: z.record(z.string(), z.object({ version: z.string().optional() })),
});

/** The version of the npm package `name` that a lock's package-lock.json resolves. */
function lockedVersion(locked: AgentPins['agentTools'], name: string): string {
  const file = locked.files.find(
    (entry) => entry.kind === 'file' && entry.path === 'package-lock.json',
  );
  const text =
    file && 'text' in file
      ? file.text
      : file && 'base64' in file
        ? Buffer.from(file.base64, 'base64').toString('utf8')
        : null;
  const resolved = text
    ? packageLockSchema.parse(JSON.parse(text)).packages[`node_modules/${name}`]
        ?.version
    : undefined;
  if (!resolved) throw new Error(`The lock resolves no version of ${name}`);
  return resolved;
}
