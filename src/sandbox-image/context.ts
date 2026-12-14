/**
 * ABOUTME: The build context of the published sandbox image, one per architecture: the shipped Dockerfile's base, then
 * the runtimes install (setup.sh's trust-store edits, Node, Python, a checksum-pinned mitmproxy binary and pnpm from
 * the agent-tools lock) as one layer per stage, ordered from least to most often changed, with no agent CLI and no
 * mitmproxy CA: each agent's own image installs its CLI. Its recipe hash is the sha256 of the context, which the
 * release labels the image with and a local build of the same recipe can compute.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { z } from 'zod';

import {
  forArchitecture,
  type SandboxArchitecture,
} from '../assets/architecture';
import { lockedStarter } from '../assets/locked-starter';
import { SANDBOX_ROOT } from '../assets/script';
import { agentImageInstallScript, SETUP_SH } from '../assets/static-scripts';
import { type LockedEntry, packEntries } from '../locks/locked-files';

/**
 * The whole runtimes install as one script: setup.sh's install steps with no agent, then the mitmproxy step, then the
 * removal of the agent CLIs' links (`UNLINK_MISSING_TOOLS`). The stages run it in slices; the image keeps it at this
 * path, as a single-step build of it leaves it.
 */
export const SANDBOX_IMAGE_INSTALL_SH = `${SANDBOX_ROOT}/install-runtimes.sh`;

/**
 * The one install step agentpicks built the sandbox image with before it built it in stages. BuildKit describes that
 * step's cache record by it, so `cleanup` and `doctor` still find the record a local build of that recipe left.
 */
export const SINGLE_STEP_SANDBOX_IMAGE_RUN = `bash ${SANDBOX_IMAGE_INSTALL_SH} && rm -rf ~/.npm`;

/** Where the build copies each stage's script; the stage removes the directory, so no stage script stays in the image. */
const STAGE_DIR = '/tmp/agentpicks-image';

/**
 * The install's stages in build order, from least to most often changed, each its own image layer: with a build cache,
 * a change to one stage rebuilds that stage and the ones after it, and reuses the layers before it.
 */
export const SANDBOX_IMAGE_STAGES = [
  'trust',
  'node',
  'python',
  'mitmproxy',
  'tools',
] as const;
export type SandboxImageStage = (typeof SANDBOX_IMAGE_STAGES)[number];

/**
 * A stage's `RUN` command, which also removes its script, and for the tools stage npm's cache. BuildKit describes the
 * stage's cache record by it, and no other build runs it.
 */
export function sandboxImageStageRun(stage: SandboxImageStage): string {
  return `bash ${STAGE_DIR}/${stage}.sh && rm -rf ${STAGE_DIR}${stage === 'tools' ? ' ~/.npm' : ''}`;
}

/**
 * The image's tools lock (`imageToolsLock`) and the whole install script, as the context holds them. The lock keeps the
 * agent tools' file name, so the tools stage's `COPY` reads as it did when the image held the agents, and `cleanup`
 * finds the build cache of either.
 */
const TOOLS_LOCK = `root${SANDBOX_ROOT}/agent-tools.tsv`;
const INSTALL = `root${SANDBOX_IMAGE_INSTALL_SH}`;

/** A step the stages add to the base Dockerfile: a `COPY` of its sources and destination, or a stage's `RUN`. */
export type SandboxImageStep = { copy: string } | { run: string };

/**
 * The steps the stages add to the base Dockerfile, in build order: each stage's script copied in, then run, with the
 * tools lock and the whole install script copied in before the tools stage. Each is its own build cache record, built
 * on the one before it, so together they are the build cache a local build of this recipe leaves beyond the base
 * Dockerfile's.
 */
export const SANDBOX_IMAGE_STEPS: readonly SandboxImageStep[] =
  SANDBOX_IMAGE_STAGES.flatMap((stage) => [
    ...(stage === 'tools'
      ? [{ copy: `${TOOLS_LOCK} ${INSTALL} ${SANDBOX_ROOT}/` }]
      : []),
    { copy: `stages/${stage}.sh ${STAGE_DIR}/` },
    { run: sandboxImageStageRun(stage) },
  ]);

/** The mitmproxy release setup.sh downloads, and each architecture's tarball checksum (mitmproxy publishes none). */
export const MITMPROXY_VERSION = '12.2.3';
const MITMPROXY_SHA256: Record<SandboxArchitecture, string> = {
  x86_64: '2e95286b618fa6fd33e5e62a78c2e5112571d85f42ec2bac29b97ee242bdb5c5',
  aarch64: 'b358643a6c4f4b39e33d985350f660b724fece95687d7daa899ef0c4e211f681',
};

export interface SandboxImageContext {
  architecture: SandboxArchitecture;
  /** Each file of the context, by its path inside it. */
  files: { path: string; content: string }[];
  /** `sha256:<hex>` over every file's path and content. */
  recipe: string;
}

/**
 * mitmproxy's binaries into `$S/bin`, where setup.sh puts them, checksum-checked with setup.sh's `fetch`. Its CA is
 * generated per run, never here.
 */
function mitmproxyStep(architecture: SandboxArchitecture): string {
  const url = `https://downloads.mitmproxy.org/${MITMPROXY_VERSION}/mitmproxy-${MITMPROXY_VERSION}-linux-${architecture}.tar.gz`;
  return [
    `fetch "${url}" /tmp/mitmproxy.tgz \\`,
    `  ${MITMPROXY_SHA256[architecture]}`,
    'tar -xzf /tmp/mitmproxy.tgz -C $S/bin',
    'rm -f /tmp/mitmproxy.tgz',
    '',
  ].join('\n');
}

/** The index of `marker` in `text`, which must hold it exactly once. */
function onlyIndex(text: string, marker: string): number {
  const at = text.indexOf(marker);
  if (at < 0 || text.includes(marker, at + 1))
    throw new Error(
      `the sandbox image's install script doesn't hold ${JSON.stringify(marker)} exactly once`,
    );
  return at;
}

/**
 * The shell state the install script has set by the time its later stages start, restated at the top of each: errexit,
 * `S` and its directory. The trust stage, setup.sh's own opening, sets each of them.
 */
export const STAGE_PRELUDE = `#!/usr/bin/env bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
S=${SANDBOX_ROOT}
cd $S
`;

/**
 * setup.sh's install steps (`agentImageInstallScript`) cut into stages, in their own order, at three points: after the
 * trust store (setup.sh's install-start marker), before Python (its python-build-standalone comment) and after the
 * runtimes' profile script is sourced. Each stage after the first gets `STAGE_PRELUDE`, and every stage after Node also
 * gets Node's `fetch` definition; the agent tools find npm on the PATH the login shell running them reads from that
 * profile script. Throws when a cut point or `fetch` isn't found exactly once or the cuts are out of order, so a
 * changed setup.sh fails the build instead of splitting wrong.
 */
export function installStages(install: string): Record<
  Exclude<SandboxImageStage, 'mitmproxy'>,
  string
> & {
  fetch: string;
} {
  const trustEnd =
    onlyIndex(install, 't0=$(date +%s)\n') + 't0=$(date +%s)\n'.length;
  const pythonStart = onlyIndex(install, '# python-build-standalone');
  const profile = '\n. /etc/profile.d/zz-agent-picks-runtimes.sh\n';
  const pythonEnd = onlyIndex(install, profile) + profile.length;
  if (!(trustEnd <= pythonStart && pythonStart < pythonEnd))
    throw new Error("the sandbox image's install script is out of order");
  const node = install.slice(trustEnd, pythonStart);
  const fetch = /^fetch\(\) \{\n(?:  .*\n)+\}\n/m.exec(node)?.[0];
  if (!fetch || install.indexOf(fetch) !== install.lastIndexOf(fetch))
    throw new Error(
      "the sandbox image's install script doesn't define fetch exactly once",
    );
  return {
    trust: install.slice(0, trustEnd),
    node,
    python: install.slice(pythonStart, pythonEnd),
    tools: install.slice(pythonEnd),
    fetch,
  };
}

/** The one package of the agent tools' lock the sandbox image installs: `--repo` installs and success checks run it. */
const IMAGE_TOOL = 'pnpm';

/** The fields of the agent tools' package.json and package-lock.json that `imageToolsLock` reads; the rest stay. */
const toolsPackageJson = z.looseObject({
  dependencies: z.record(z.string(), z.string()),
});
const toolsPackageLock = z.looseObject({
  packages: z.record(
    z.string(),
    z.looseObject({
      dependencies: z.record(z.string(), z.string()).optional(),
      optionalDependencies: z.record(z.string(), z.string()).optional(),
      peerDependencies: z.record(z.string(), z.string()).optional(),
    }),
  ),
});

/** `entry`'s JSON with `edit` applied, written as npm writes it. */
function editJson<T>(
  entry: LockedEntry,
  schema: z.ZodType<T>,
  edit: (parsed: T) => unknown,
): LockedEntry {
  if (entry.kind !== 'file' || !('text' in entry))
    throw new Error(`the agent tools' ${entry.path} isn't a text file`);
  return {
    ...entry,
    text: `${JSON.stringify(edit(schema.parse(JSON.parse(entry.text))), null, 2)}\n`,
  };
}

/**
 * The agent tools' committed lock (`files`, the `agent-tools` starter's) cut to pnpm (`IMAGE_TOOL`): its package.json
 * and package-lock.json name only pnpm, at the version and integrity the lock pins, so `npm ci` still installs it
 * without resolving a version and installs no agent CLI. Throws when the lock names no pnpm, or gives pnpm dependencies
 * of its own, which the cut would leave out.
 */
export function imageToolsLock(
  files: LockedEntry[] = lockedStarter('agent-tools').files,
): LockedEntry[] {
  const lockKey = `node_modules/${IMAGE_TOOL}`;
  return files.map((entry) => {
    if (entry.path === 'package.json')
      return editJson(entry, toolsPackageJson, (pkg) => {
        const version = pkg.dependencies[IMAGE_TOOL];
        if (!version)
          throw new Error(
            `the agent tools' package.json names no ${IMAGE_TOOL}`,
          );
        return { ...pkg, dependencies: { [IMAGE_TOOL]: version } };
      });
    if (entry.path === 'package-lock.json')
      return editJson(entry, toolsPackageLock, (lock) => {
        const root = lock.packages[''];
        const version = root?.dependencies?.[IMAGE_TOOL];
        const tool = lock.packages[lockKey];
        if (!root || !version || !tool)
          throw new Error(
            `the agent tools' package-lock.json doesn't lock ${IMAGE_TOOL}`,
          );
        if (
          tool.dependencies ||
          tool.optionalDependencies ||
          tool.peerDependencies
        )
          throw new Error(
            `the agent tools' package-lock.json gives ${IMAGE_TOOL} dependencies, which the sandbox image's lock leaves out`,
          );
        return {
          ...lock,
          packages: {
            '': { ...root, dependencies: { [IMAGE_TOOL]: version } },
            [lockKey]: tool,
          },
        };
      });
    return entry;
  });
}

/**
 * Run after setup.sh's tools install, which links each agent CLI's command onto PATH whether or not its lock installed
 * it: removes the links in Node's bin directory that point at nothing, so with `imageToolsLock` no command names an
 * agent CLI the image doesn't hold.
 */
export const UNLINK_MISSING_TOOLS = `# The tools lock holds only pnpm, so the agent CLIs' links point at nothing: remove them.
for f in $S/node/bin/*; do [ -e "$f" ] || rm -f "$f"; done
`;

/**
 * The context for `architecture`, from the base Dockerfile shipped in the package (`docker/Dockerfile`). Its install is
 * setup.sh's own install steps as an agent image runs them (`agentImageInstallScript`), with no agent, then the
 * mitmproxy step, run as `SANDBOX_IMAGE_STAGES`: each stage's script is copied in and run in its own layer, mitmproxy
 * before the tools, whose lock is copied in just before them with the whole install script, so the image holds the
 * files a single-step build of the same install leaves. The lock is the agent tools' cut to pnpm (`imageToolsLock`),
 * and the links setup.sh's tools install makes to the agent CLIs it then doesn't install are removed after it
 * (`UNLINK_MISSING_TOOLS`).
 */
export function sandboxImageContext(
  baseDockerfile: string,
  architecture: SandboxArchitecture,
): SandboxImageContext {
  const runtimes = forArchitecture(
    agentImageInstallScript(SETUP_SH),
    architecture,
  );
  const cut = installStages(runtimes);
  const mitmproxy = mitmproxyStep(architecture);
  const later = (body: string, fetch: boolean) =>
    `${STAGE_PRELUDE}${fetch ? cut.fetch : ''}${body}`;
  const stages: Record<SandboxImageStage, string> = {
    trust: cut.trust,
    node: later(cut.node, false),
    python: later(cut.python, true),
    mitmproxy: later(mitmproxy, true),
    tools: later(cut.tools + UNLINK_MISSING_TOOLS, true),
  };
  const steps = SANDBOX_IMAGE_STEPS.map((step) =>
    'copy' in step ? `COPY ${step.copy}` : `RUN ["bash", "-lc", "${step.run}"]`,
  );
  const files = [
    {
      path: 'Dockerfile',
      content: `${baseDockerfile.trimEnd()}\n\n${steps.join('\n')}\n`,
    },
    { path: INSTALL, content: runtimes + mitmproxy + UNLINK_MISSING_TOOLS },
    { path: TOOLS_LOCK, content: packEntries(imageToolsLock()) },
    ...SANDBOX_IMAGE_STAGES.map((stage) => ({
      path: `stages/${stage}.sh`,
      content: stages[stage],
    })),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { architecture, files, recipe: recipeHash(files) };
}

/** `sha256:<hex>` over each file's path and content, in the order given. */
export function recipeHash(files: SandboxImageContext['files']): string {
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${file.path}\0${file.content}\0`);
  return `sha256:${hash.digest('hex')}`;
}

/** Writes `context`'s files under `dir`, which should be empty. */
export function writeSandboxImageContext(
  dir: string,
  context: SandboxImageContext,
): void {
  for (const file of context.files) {
    const path = join(dir, file.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file.content);
  }
}
