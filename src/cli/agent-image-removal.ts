/**
 * ABOUTME: The label value that marks an agent's cached image, and the removal of an agent's images a newer build of
 * it superseded on the same sandbox image tag, which a run's agent image build makes (`ensureAgentImage`).
 */
import {
  DOCKER_SANDBOX_LABEL,
  docker,
  type DockerResult,
} from '../sandbox/docker';
import type { HostAgent } from './discover';

/** The label value that marks an agent's image among the labelled images. */
export const AGENT_IMAGE_LABEL_VALUE = 'agent';

/**
 * Removes `agent`'s cached images on the sandbox image `sandbox` (its tag, which names the runner version) other than
 * `keep`: those an earlier version of the agent, or the agent on an earlier build of `sandbox`, left, found by their
 * label and the tag `agentImageTag` gave them. Each is removed on its own, unforced, and only while no container,
 * running or stopped, was made from it, so Docker keeps one a run uses, and a later build or `cleanup` removes it once
 * unused. Returns the tags removed. A listing or check Docker doesn't answer removes nothing, and none of it fails the
 * run.
 */
export async function removeSupersededAgentImages(
  sandbox: string,
  agent: HostAgent['kind'],
  keep: string,
  run: (args: string[]) => Promise<DockerResult> = docker,
): Promise<string[]> {
  const ls = await run([
    'image',
    'ls',
    '--filter',
    `label=${DOCKER_SANDBOX_LABEL}=${AGENT_IMAGE_LABEL_VALUE}`,
    '--format',
    '{{.Repository}}:{{.Tag}}',
  ]);
  if (ls.exitCode !== 0) return [];
  const prefix = `${sandbox}-${agent}-`;
  const refs = new Set(ls.stdout.split('\n').map((line) => line.trim()));
  const removed: string[] = [];
  for (const ref of refs) {
    if (!ref.startsWith(prefix) || ref === keep) continue;
    // Checked just before its removal, which Docker also refuses, unforced, for an image a container uses.
    const users = await run([
      'ps',
      '--all',
      '--quiet',
      '--filter',
      `ancestor=${ref}`,
    ]);
    if (users.exitCode !== 0 || users.stdout.trim()) continue;
    if ((await run(['image', 'rm', ref])).exitCode === 0) removed.push(ref);
  }
  return removed;
}
