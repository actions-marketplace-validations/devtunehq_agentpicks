/**
 * ABOUTME: What a hosted run's after phase shares with a self-run's to check the agent's work in a fresh verifier
 * sandbox: the tree filter with its caps for a stream the agent's sandbox wrote, the copy through the worker, the
 * verifier's commands, the reinstall decision and the check's files, and the reasons a check reads Unmeasured.
 */
export {
  AGENT_APP,
  COPY_TIMEOUT_SEC,
  REINSTALL_TIMEOUT_SEC,
  VERIFIER_UNMEASURED,
  planReinstall,
  reinstallUnmeasured,
  reinstalls,
  runVerifiedCheck,
  type VerifiedCheck,
  type VerifierRelay,
  verifiedCheckAssets,
  verifierMinutes,
  verifierStarterLock,
  verifierTreeFilter,
} from './run/verified-check';
export {
  HOSTED_TREE_LIMITS,
  TreeFilter,
  type UntrustedTree,
} from './run/tree-filter';
export {
  HOSTED_ARCHIVE_BYTES,
  bytesWithin,
  copyTreeThroughWorker,
  hasTreeBytes,
  type TreeBytes,
} from './sandbox/hosted-copy';
export {
  IMPORT_TREE_COMMAND,
  PREPARE_VERIFIER_COMMAND,
  REINSTALL_FAILURES,
  VERIFIED_CHECK_COMMAND,
  VERIFY_ROOT,
  checkStepEnv,
  reinstallCommand,
} from './assets/verifier-scripts';
export type { ReinstallPlan } from './run/dependency-sources';
