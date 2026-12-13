/**
 * ABOUTME: A self-run's after-check in a fresh verifier sandbox the agent never touched: a second sandbox from the same
 * image is set up as the run's was, the agent's sandbox is paused and its work tree copied in by the provider, with
 * nothing run in the agent's sandbox, which is then destroyed. In the verifier an unprivileged user imports the tree;
 * its dependencies are reinstalled from the agent's lockfiles, running none of its code, by a user that user can't
 * write over, refused when one resolves outside the public registry; and that user runs the check's steps, while root runs the check and reports
 * its result on the command's output. With test keys, the verifier trusts the run's relay before its setup and,
 * once the agent's sandbox is gone and the dependencies are installed, is routed through it as the agent's sandbox
 * was, so the check's calls are the only ones the relay credits to the check. The verifier is destroyed on every
 * path. What can't be checked this way reads Unmeasured, with why. A hosted run's after phase takes the same steps on
 * its own provider, as durable steps, from the pieces exported here (`@devtune/agentpicks/verifier`).
 */

import { lockedStarter } from '../assets/locked-starter';
import {
  successCheckAssets,
  successCheckCommand,
} from '../assets/success-check';
import {
  CHECK_USER,
  checkStepEnv,
  IMPORT_TREE_COMMAND,
  MANIFESTS_PRESENT_COMMAND,
  PREPARE_VERIFIER_COMMAND,
  REINSTALL_FAILURES,
  reinstallCommand,
  UV_LOCK_JSON_COMMAND,
  VERIFIED_CHECK_COMMAND,
  VERIFY_ROOT,
} from '../assets/verifier-scripts';
import { entryBytes } from '../locks/locked-files';
import type { Sandbox, SandboxProvider } from '../sandbox/provider';
import {
  reinstallPlan,
  type ReinstallDecision,
  type ReinstallPlan,
  type TreeManifests,
} from './dependency-sources';
import { SETUP_TIMEOUT_SEC } from './limits';
import {
  setupCommand,
  uploadRunInputs,
  type SandboxRunJob,
} from './sandbox-run';
import {
  checkCommandOptions,
  definitionLimits,
  readCheckResult,
  type CheckPhaseRead,
  type SuccessCheckDefinition,
} from './success-check';
import { TreeFilter, type UntrustedTree } from './tree-filter';

/** The app directory, in the agent's sandbox and the verifier alike. */
export const AGENT_APP = '/work/app';
/** How long copying the agent's tree into the verifier may take. */
export const COPY_TIMEOUT_SEC = 300;
/** How long the reinstall of the agent's dependencies may take in the verifier. */
export const REINSTALL_TIMEOUT_SEC = 600;

/** Why a verified check reads Unmeasured, in each state that ends it before the check runs. */
export const VERIFIER_UNMEASURED = {
  moved: "the agent's files couldn't be moved to the check's own sandbox.",
  started: "the check's own sandbox couldn't be set up.",
  reinstall: (step: string | undefined) =>
    `reinstalling the agent's dependencies failed${step ? ` (${step})` : ''}.`,
  routed:
    "the check's own sandbox couldn't go through the relay that adds your test keys.",
} as const;

/** A self-run's relay as its verifier uses it, for a run with test keys. */
export interface VerifierRelay {
  /** The test keys by name, each set to the placeholder the agent saw, for the check's steps. */
  keys: Record<string, string>;
  /** Readies the verifier before its setup, so the certificate bundle setup builds trusts the relay. */
  trust(verifier: Sandbox): Promise<void>;
  /** Makes the relay the verifier's only way out and starts the check's phase; throws when it can't do either. */
  route(verifier: Sandbox): Promise<void>;
}

/**
 * The after phase's read, null when it wrote no result (which reads `error`), and why it reads Unmeasured when the
 * check couldn't run at all (null when it ran).
 */
export interface VerifiedCheck {
  read: CheckPhaseRead | null;
  unmeasured: string | null;
}

/** The minutes a verifier lives at most: its setup, the copy, the reinstall and the after phase to its kill deadline. */
export function verifierMinutes(definition: SuccessCheckDefinition): number {
  const { timeoutSec } = successCheckCommand(
    'after',
    definition.timeLimitSec,
    definition.custom?.timeLimitSec,
  );
  return Math.ceil(
    (SETUP_TIMEOUT_SEC +
      COPY_TIMEOUT_SEC +
      REINSTALL_TIMEOUT_SEC +
      timeoutSec) /
      60,
  );
}

const unmeasured = (reason: string): VerifiedCheck => ({
  read: null,
  unmeasured: reason,
});

/**
 * Runs the after phase of `definition` for the agent's sandbox `agentBox` in a verifier from `provider`, set up as
 * `job`'s sandbox was. `agentBox` is destroyed once its tree is copied, or the verifier failed to start; the run
 * destroys it again in its own cleanup, which is a no-op then. The tree passes only through the provider into the
 * verifier, which is destroyed before this returns. A sandbox that can't be destroyed throws, which fails the run.
 * `relay` is the run's, for a run with test keys: the check reads Unmeasured, without running, when it can't route
 * the verifier.
 */
export async function runVerifiedCheck({
  agentBox,
  provider,
  job,
  definition,
  stage = () => {},
  relay,
}: {
  agentBox: Sandbox;
  provider: SandboxProvider;
  job: SandboxRunJob;
  definition: SuccessCheckDefinition;
  /** Names the copy, the reinstall and the check's run for the person running it, after the provider's own. */
  stage?: (text: string) => void;
  relay?: VerifierRelay;
}): Promise<VerifiedCheck> {
  let verifier: Sandbox;
  try {
    verifier = await provider.create({
      timeoutMin: verifierMinutes(definition),
      check: true,
    });
  } catch {
    await agentBox.destroy();
    return unmeasured(VERIFIER_UNMEASURED.started);
  }
  try {
    const ready = await prepareVerifier(verifier, job, relay);
    if (ready) stage("Copying the agent's files for the check");
    const filter = verifierTreeFilter(definition);
    const copied = ready && (await copyTree(agentBox, verifier, filter));
    await agentBox.destroy();
    if (!ready) return unmeasured(VERIFIER_UNMEASURED.started);
    if (!copied) return unmeasured(VERIFIER_UNMEASURED.moved);
    return await checkInVerifier(
      verifier,
      definition,
      filter.pythonPackages(),
      verifierStarterLock(job),
      stage,
      relay,
    );
  } finally {
    await verifier.destroy();
  }
}

/** Sets the verifier up as the run's sandbox was, then takes root's files back; false when it can't. */
async function prepareVerifier(
  verifier: Sandbox,
  job: SandboxRunJob,
  relay: VerifierRelay | undefined,
): Promise<boolean> {
  try {
    await relay?.trust(verifier);
    await uploadRunInputs(verifier, job, '');
    const setup = await verifier.exec(setupCommand(job), {
      timeoutSec: SETUP_TIMEOUT_SEC,
    });
    return (
      setup.exitCode === 0 &&
      (await verifier.exec(PREPARE_VERIFIER_COMMAND)).exitCode === 0
    );
  } catch {
    // The verifier went away during its setup.
    return false;
  }
}

/**
 * Copies the agent's tree into root's directory in the verifier through `filter`, which leaves its dependency and
 * build directories out; false when the agent's sandbox can't give it or the filter can't read it.
 */
async function copyTree(
  agentBox: Sandbox,
  verifier: Sandbox,
  filter: TreeFilter,
): Promise<boolean> {
  if (!agentBox.copyTreeTo) return false;
  try {
    return await agentBox.copyTreeTo(
      AGENT_APP,
      verifier,
      VERIFY_ROOT,
      COPY_TIMEOUT_SEC,
      filter,
    );
  } catch {
    // The agent's sandbox went away before the copy.
    return false;
  }
}

/**
 * The filter the agent's tree passes through on its way into the verifier: the definition's hashed files pass
 * wherever they are. `untrusted` caps a stream the agent's own sandbox wrote, as a hosted copy reads.
 */
export function verifierTreeFilter(
  definition: SuccessCheckDefinition,
  untrusted: UntrustedTree | null = null,
): TreeFilter {
  return new TreeFilter(
    'app',
    definition.dependsOn.map((dependency) => dependency.path),
    untrusted,
  );
}

/**
 * The test app's own hashed Python lock, which its setup installs the .venv from; null for one without, and for the
 * customer's repository.
 */
export function verifierStarterLock(job: SandboxRunJob): string | null {
  if (job.repository) return null;
  const lock = lockedStarter(job.environment.starter).locks.find(
    (entry) => entry.path === 'requirements.lock',
  );
  return lock?.kind === 'file' ? entryBytes(lock).toString('utf8') : null;
}

/**
 * Decides the reinstall from the imported tree, reading nothing in it runs: `pythonPackages` is what the copy read of
 * the agent's .venv, `starterLock` the test app's own Python lock (`verifierStarterLock`).
 */
export async function planReinstall(
  verifier: Sandbox,
  pythonPackages: string | null,
  starterLock: string | null,
): Promise<ReinstallDecision> {
  return reinstallPlan(
    await readManifests(verifier, pythonPackages),
    starterLock,
  );
}

/** Whether `plan` reinstalls anything. */
export function reinstalls(plan: ReinstallPlan): boolean {
  return Boolean(plan.node || plan.gems?.length || plan.python);
}

/** Why the check reads Unmeasured when the reinstall exited `exitCode`, naming the step that failed when it can. */
export function reinstallUnmeasured(exitCode: number): string {
  return VERIFIER_UNMEASURED.reinstall(REINSTALL_FAILURES[exitCode]);
}

/**
 * The after phase's files in the verifier, its steps run by the step user in `stepEnv` (`checkStepEnv` of the
 * reinstall's plan), and the kill deadline its command runs under.
 */
export function verifiedCheckAssets(
  definition: SuccessCheckDefinition,
  stepEnv: Record<string, string>,
) {
  const [limits, custom] = definitionLimits(definition);
  return {
    assets: successCheckAssets(definition, 'after', limits, custom, {
      user: CHECK_USER,
      env: stepEnv,
    }),
    timeoutSec: successCheckCommand('after', limits.limitSec, custom?.limitSec)
      .timeoutSec,
  };
}

/**
 * Imports the tree, decides and runs the reinstall, then runs the after phase in the set-up verifier holding the
 * copied tree. `pythonPackages` is what the copy read of the agent's .venv; `starterLock` is the test app's own Python
 * lock, null for the customer's repository. With `relay`, the verifier is routed through it, off the network the
 * reinstall used, just before the check runs. A verifier that fails mid-check gives no result, as a check that wrote
 * none.
 */
async function checkInVerifier(
  verifier: Sandbox,
  definition: SuccessCheckDefinition,
  pythonPackages: string | null,
  starterLock: string | null,
  stage: (text: string) => void,
  relay: VerifierRelay | undefined,
): Promise<VerifiedCheck> {
  try {
    const imported = await verifier.exec(IMPORT_TREE_COMMAND);
    if (imported.exitCode !== 0) return unmeasured(VERIFIER_UNMEASURED.moved);
    const decision = await planReinstall(verifier, pythonPackages, starterLock);
    if ('refused' in decision) return unmeasured(decision.refused);
    const { plan } = decision;
    if (reinstalls(plan)) stage("Reinstalling the agent's dependencies");
    const installed = await verifier.exec(reinstallCommand(plan), {
      timeoutSec: REINSTALL_TIMEOUT_SEC,
    });
    if (installed.exitCode !== 0)
      return unmeasured(reinstallUnmeasured(installed.exitCode));
    stage('Checking what the agent left');
    const { assets, timeoutSec } = verifiedCheckAssets(
      definition,
      checkStepEnv(plan),
    );
    for (const asset of assets)
      await verifier.writeFile(asset.path, asset.content);
    if (relay) {
      try {
        await relay.route(verifier);
      } catch {
        return unmeasured(VERIFIER_UNMEASURED.routed);
      }
    }
    const ran = await verifier.exec(
      VERIFIED_CHECK_COMMAND,
      checkCommandOptions('after', timeoutSec, relay?.keys ?? {}),
    );
    return {
      read: ran.stdout.trim()
        ? await readCheckResult(verifier, 'after', ran.stdout)
        : null,
      unmeasured: null,
    };
  } catch {
    return { read: null, unmeasured: null };
  }
}

/** What the reinstall is decided from, read from the imported tree before anything in it runs. */
async function readManifests(
  verifier: Sandbox,
  pythonPackages: string | null,
): Promise<TreeManifests> {
  const listed = await verifier.exec(MANIFESTS_PRESENT_COMMAND);
  const names = listed.stdout.split('\n').filter(Boolean);
  const present = new Set(names);
  const text = async (name: string) =>
    present.has(name) ? verifier.readFile(`${AGENT_APP}/${name}`) : null;
  // npm ci reads npm-shrinkwrap.json over package-lock.json.
  const shrinkwrap = await text('npm-shrinkwrap.json');
  const packageLock =
    shrinkwrap === null ? await text('package-lock.json') : null;
  return {
    packageJson: await text('package.json'),
    npmLock:
      shrinkwrap !== null
        ? { name: 'npm-shrinkwrap.json', text: shrinkwrap }
        : packageLock !== null
          ? { name: 'package-lock.json', text: packageLock }
          : null,
    npmrc: await text('.npmrc'),
    pnpmLock: await text('pnpm-lock.yaml'),
    pnpmWorkspace: await text('pnpm-workspace.yaml'),
    yarnLock: await text('yarn.lock'),
    yarnrc: await text('.yarnrc'),
    yarnrcYml: await text('.yarnrc.yml'),
    bunLock:
      ['bun.lock', 'bun.lockb'].find((name) => present.has(name)) ?? null,
    gemfile: present.has('Gemfile'),
    gemfileLock: await text('Gemfile.lock'),
    bundleConfig: await text('.bundle/config'),
    uvLock: present.has('uv.lock')
      ? (await verifier.exec(UV_LOCK_JSON_COMMAND)).stdout.trim()
      : null,
    requirements: await text('requirements.txt'),
    pythonPackages,
    linked: names
      .filter((name) => name.startsWith('link:'))
      .map((name) => name.slice('link:'.length)),
  };
}
