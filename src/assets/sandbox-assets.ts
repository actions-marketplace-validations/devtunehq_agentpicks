/**
 * ABOUTME: The files a run uploads into the sandbox before setup, built for one
 * environment, category and agent: the scripts, plus the committed starter and the agent tools
 * of an agent pin set (this code's unless a hosted run's test recorded another), packed for `unpack`. Also the files a self-run's agent image is built from, which install one
 * agent CLI on the sandbox image as setup.sh does.
 */
import type { EarlyStopPatterns } from '../catalogue/early-stop';
import type { EnvironmentDefinition } from '../catalogue/environments';
import { packEntries } from '../locks/locked-files';
import type { AgentKind } from '../run/agent-kind';
import { type AgentPins, CODE_AGENT_PINS } from '../run/agent-pins';
import {
  agentVersionInstallScript,
  agentVersionSetupScript,
} from '../run/agent-version';
import {
  RUN_ANTIGRAVITY_SH,
  antigravityRunScript,
  antigravitySetupScript,
  installAntigravityScript,
} from '../run/antigravity';
import {
  RUN_MUSE_SELF_RUN_SH,
  RUN_MUSE_SH,
  installMuseCodeScript,
  museCodeRunScript,
  museCodeSetupScript,
} from '../run/muse-code';
import {
  installOpencodeScript,
  opencodeRunScript,
  opencodeSetupScript,
} from '../run/opencode';
import { OPENCODE_MODELS_JSON } from '../run/opencode-models';
import { PI_RUN_SH, PI_SETUP_SH, piRunScript, piSetupScript } from '../run/pi';
import { forArchitecture, type SandboxArchitecture } from './architecture';
import { CAPTURE_SOURCES_PY } from './capture-sources';
import {
  buildMakeEnvScript,
  buildWatchPickScript,
} from './environment-scripts';
import { lockedStarter } from './locked-starter';
import {
  buildRepositoryMakeEnvScript,
  type SandboxRepository,
} from './repository-scripts';
import { SANDBOX_ROOT } from './script';
import {
  AGENT_SESSION_SH,
  agentLayerInstallScript,
  installedSetupScript,
  LOGGER_PY,
  RUN_AGENT_SH,
  SETUP_SH,
  STOP_AGENT_SH,
} from './static-scripts';

export interface SandboxAsset {
  path: string;
  content: string;
}

export interface SandboxAssetOptions {
  /** Install this version of the agent CLI over the pinned one (a self-run tests the customer's). */
  agentVersion?: string;
  /** Lay down this repository instead of the environment's starter (`agentpicks run --repo`). */
  repository?: SandboxRepository;
  /** The sandbox's CPU; x86_64 when absent. A self-run on an arm64 host sets aarch64. */
  architecture?: SandboxArchitecture;
  /** A self-run, whose agent reaches its provider on the customer's credentials: Muse Code then launches with no base URL. */
  selfRun?: boolean;
  /**
   * The sandbox starts from an image built from `agentImageAssets` for the same agent, version and architecture, on
   * the sandbox image, which together hold the runtimes, mitmproxy's binaries and the agent CLI: setup.sh skips
   * installing them. A self-run's sandbox does.
   */
  agentInstalled?: boolean;
  /** The agent pin set to install: the one a hosted run's test recorded. This code's (`CODE_AGENT_PINS`) when absent. */
  pins?: AgentPins;
}

/**
 * `signals` is the category's (or job's); the sandbox reads only its early-stop patterns.
 * Without options, a run's assets are the managed pipeline's, byte for byte.
 */
export function buildSandboxAssets(
  environment: EnvironmentDefinition,
  signals: { earlyStop: EarlyStopPatterns },
  agent?: AgentKind,
  {
    agentVersion,
    repository,
    architecture = 'x86_64',
    selfRun = false,
    agentInstalled = false,
    pins = CODE_AGENT_PINS,
  }: SandboxAssetOptions = {},
): SandboxAsset[] {
  // The customer's own files are copied as committed, never rewritten for the architecture.
  return x86_64Assets(
    environment,
    signals,
    agent,
    agentVersion,
    repository,
    selfRun,
    agentInstalled,
    pins,
  ).map((asset) =>
    asset.path === REPOSITORY_TSV
      ? asset
      : {
          path: asset.path,
          content: forArchitecture(asset.content, architecture, pins),
        },
  );
}

/** The script an agent image's build runs, from `agentImageAssets`. */
export const AGENT_IMAGE_INSTALL_SH = `${SANDBOX_ROOT}/install-agent.sh`;

/**
 * The files a self-run's agent image is built from, on the sandbox image: the agent's own files its install reads,
 * as a run uploads them, and `install-agent.sh`, which runs only the agent's own install steps of setup.sh on them
 * (`agentLayerInstallScript`): the sandbox image holds the runtimes and the agent tools. Launch-only files are left
 * out, so changing one rebuilds no image; a run uploads them. A sandbox started from the image takes
 * `agentInstalled` with the same agent, version and architecture. Nothing here names an environment, a repository,
 * a request or a credential.
 */
export function agentImageAssets(
  agent: AgentKind,
  {
    agentVersion,
    architecture = 'x86_64',
  }: Pick<SandboxAssetOptions, 'agentVersion' | 'architecture'>,
): SandboxAsset[] {
  return [
    ...agentFiles(agent, agentVersion, false, CODE_AGENT_PINS).filter(
      (file) => !file.launch,
    ),
    {
      path: AGENT_IMAGE_INSTALL_SH,
      content: agentLayerInstallScript(setupScript(agent, agentVersion)),
    },
  ].map((asset) => ({
    path: asset.path,
    content: forArchitecture(asset.content, architecture),
  }));
}

const REPOSITORY_TSV = `${SANDBOX_ROOT}/repository.tsv`;

function x86_64Assets(
  environment: EnvironmentDefinition,
  signals: { earlyStop: EarlyStopPatterns },
  agent: AgentKind | undefined,
  agentVersion: string | undefined,
  repository: SandboxRepository | undefined,
  selfRun: boolean,
  agentInstalled: boolean,
  pins: AgentPins,
): SandboxAsset[] {
  const setup = setupScript(agent, agentVersion);
  return [
    ...agentFiles(agent, agentVersion, selfRun, pins),
    {
      path: `${SANDBOX_ROOT}/setup.sh`,
      content: agentInstalled ? installedSetupScript(setup) : setup,
    },
    {
      path: `${SANDBOX_ROOT}/make-env.sh`,
      content: repository
        ? buildRepositoryMakeEnvScript(repository.install)
        : buildMakeEnvScript(environment),
    },
    {
      path: `${SANDBOX_ROOT}/run-agent.sh`,
      content:
        agent === 'opencode'
          ? opencodeRunScript(
              RUN_AGENT_SH,
              agentVersion ?? pins.opencode.version,
            )
          : agent === 'pi'
            ? piRunScript(RUN_AGENT_SH)
            : agent === 'muse_code'
              ? museCodeRunScript(RUN_AGENT_SH)
              : agent === 'antigravity'
                ? antigravityRunScript(RUN_AGENT_SH)
                : RUN_AGENT_SH,
    },
    { path: `${SANDBOX_ROOT}/agent-session.sh`, content: AGENT_SESSION_SH },
    { path: `${SANDBOX_ROOT}/stop-agent.sh`, content: STOP_AGENT_SH },
    { path: `${SANDBOX_ROOT}/logger.py`, content: LOGGER_PY },
    { path: `${SANDBOX_ROOT}/capture-sources.py`, content: CAPTURE_SOURCES_PY },
    agentToolsAsset(pins),
    ...(repository
      ? [{ path: REPOSITORY_TSV, content: repository.packed }]
      : starterFiles(environment)),
    {
      path: `${SANDBOX_ROOT}/watch-pick.sh`,
      content: buildWatchPickScript(signals.earlyStop),
    },
  ];
}

/** setup.sh for the agent: the shared script with the agent's own install, then the chosen version's. */
function setupScript(
  agent: AgentKind | undefined,
  agentVersion: string | undefined,
): string {
  const setup =
    agent === 'opencode'
      ? opencodeSetupScript(SETUP_SH)
      : agent === 'pi'
        ? piSetupScript(SETUP_SH)
        : agent === 'muse_code'
          ? museCodeSetupScript(SETUP_SH)
          : agent === 'antigravity'
            ? antigravitySetupScript(SETUP_SH)
            : SETUP_SH;
  return agent && agentVersion ? agentVersionSetupScript(setup) : setup;
}

/**
 * The agent's own files, which its install and its launch read, the install's from `pins`; `launch` marks the ones
 * only its launch reads.
 */
function agentFiles(
  agent: AgentKind | undefined,
  agentVersion: string | undefined,
  selfRun: boolean,
  pins: AgentPins,
): (SandboxAsset & { launch?: boolean })[] {
  return [
    ...(agent && agentVersion
      ? [
          {
            path: `${SANDBOX_ROOT}/install-agent-version.sh`,
            content: agentVersionInstallScript(agent, agentVersion),
          },
        ]
      : []),
    ...(agent === 'pi'
      ? [
          {
            path: `${SANDBOX_ROOT}/pi-tools.tsv`,
            content: packEntries(pins.piTools.files),
          },
          { path: `${SANDBOX_ROOT}/pi-setup.sh`, content: PI_SETUP_SH },
          {
            path: `${SANDBOX_ROOT}/run-pi.sh`,
            content: PI_RUN_SH,
            launch: true,
          },
        ]
      : []),
    ...(agent === 'muse_code'
      ? [
          {
            path: `${SANDBOX_ROOT}/install-muse-code.sh`,
            content: installMuseCodeScript(pins.museCode),
          },
          {
            path: `${SANDBOX_ROOT}/run-muse.sh`,
            content: selfRun ? RUN_MUSE_SELF_RUN_SH : RUN_MUSE_SH,
            launch: true,
          },
        ]
      : []),
    ...(agent === 'antigravity'
      ? [
          {
            path: `${SANDBOX_ROOT}/install-antigravity.sh`,
            content: installAntigravityScript(pins.antigravity),
          },
          {
            path: `${SANDBOX_ROOT}/run-antigravity.sh`,
            content: RUN_ANTIGRAVITY_SH,
            launch: true,
          },
        ]
      : []),
    ...(agent === 'opencode'
      ? [
          {
            path: `${SANDBOX_ROOT}/opencode-models.json`,
            content: OPENCODE_MODELS_JSON,
            launch: true,
          },
          {
            path: `${SANDBOX_ROOT}/install-opencode.sh`,
            content: installOpencodeScript(pins.opencode),
          },
          {
            path: `${SANDBOX_ROOT}/opencode-tools.tsv`,
            content: packEntries(pins.opencode.lock.files),
          },
        ]
      : []),
  ];
}

/** The agent CLIs' and pnpm's lock `pins` name, which every setup installs from. */
function agentToolsAsset(pins: AgentPins): SandboxAsset {
  return {
    path: `${SANDBOX_ROOT}/agent-tools.tsv`,
    content: packEntries(pins.agentTools.files),
  };
}

/** The environment's committed starter and its locks, packed for make-env.sh. */
function starterFiles(environment: EnvironmentDefinition): SandboxAsset[] {
  const starter = lockedStarter(environment.starter);
  return [
    {
      path: `${SANDBOX_ROOT}/starter.tsv`,
      content: packEntries(starter.files),
    },
    {
      path: `${SANDBOX_ROOT}/starter-locks.tsv`,
      content: packEntries(starter.locks),
    },
  ];
}
