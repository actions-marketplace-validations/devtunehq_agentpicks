/**
 * ABOUTME: The sandbox interface a run needs: create a fresh machine or reattach to one by
 * id, run shell commands as root (waiting or detached), write and read files, and destroy
 * it. Providers implement this shape, and throw `SandboxSetupError` from `create` when what
 * they install for the run's setup fails.
 */
import type { Transform } from 'node:stream';

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface SandboxExecOptions {
  env?: Record<string, string>;
  timeoutSec?: number;
  /**
   * Aborting stops waiting for the command, and for anything the provider asks after it: the exec resolves -1. Only the
   * Docker provider honours it; another waits for the command as before.
   */
  signal?: AbortSignal;
}

export interface Sandbox {
  /** The provider's id for the sandbox, recorded on the run. */
  readonly id: string;
  /** Runs `command` with `bash -lc` as root and waits for it. */
  exec(
    command: string,
    options?: SandboxExecOptions,
  ): Promise<SandboxExecResult>;
  /**
   * Starts `command` with `bash -lc` as root and returns without waiting. `timeoutSec`
   * kills it even though nobody waits. The caller learns it finished from files it writes.
   */
  spawn(command: string, options?: SandboxExecOptions): Promise<void>;
  writeFile(path: string, content: string): Promise<void>;
  /** The file's text, or null when it does not exist. */
  readFile(path: string): Promise<string | null>;
  /**
   * Copies the directory `path` into the directory `into` of `target`, a sandbox from the same provider; true once
   * copied, false when the copy failed or outlasted `timeoutSec`. Its tar stream passes through `through` on the way.
   * Docker's runs nothing in this sandbox, which it leaves paused, and copies through the provider. A hosted
   * sandbox's (Agent37, Vercel, E2B) runs one fixed archive command in this sandbox, which stops the agent's session
   * first, and copies through the worker: what comes back is untrusted bytes, so `through` must be a `TreeFilter`
   * with caps for a stream the agent's sandbox wrote, without which it copies nothing, and the tree is held in memory,
   * never stored.
   */
  copyTreeTo?(
    path: string,
    target: Sandbox,
    into: string,
    timeoutSec: number,
    through?: Transform,
  ): Promise<boolean>;
  destroy(): Promise<void>;
  /**
   * Replaces the network policy the sandbox was created with, live, without a restart. Only a provider whose firewall
   * forwards requests has it; a sandbox without it never takes a policy.
   */
  updateNetworkPolicy?(policy: SandboxNetworkPolicy): Promise<void>;
}

/**
 * A firewall policy outside the sandbox (spec 53 §2.2): every request to a listed host goes to its `url` instead, and
 * every other host is reached directly, as with no policy.
 */
export interface SandboxNetworkPolicy {
  forward: { host: string; url: string }[];
}

export interface SandboxCreateOptions {
  /** The provider stops the sandbox after this long even if `destroy` is never called. */
  timeoutMin: number;
  /**
   * The policy the sandbox starts with, in place before anything runs in it. Only a provider whose sandboxes have
   * `updateNetworkPolicy` honours it; the caller checks the sandbox it gets back.
   */
  networkPolicy?: SandboxNetworkPolicy;
  /** True for a success check's own sandbox, apart from the agent's; a provider that starts the run's stages names it so. */
  check?: boolean;
}

export interface SandboxProvider {
  readonly name: string;
  create(options: SandboxCreateOptions): Promise<Sandbox>;
  /** Reattaches to a sandbox by id; null when it no longer exists. */
  get(id: string): Promise<Sandbox | null>;
}

/**
 * Thrown by `create` when the provider installs part of the run's setup before the sandbox starts (a self-run's
 * agent image build) and that install fails: the run fails at `setup`, as the same install inside the sandbox does.
 */
export class SandboxSetupError extends Error {
  override readonly name = 'SandboxSetupError';
}
