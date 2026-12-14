/**
 * ABOUTME: What `run --from <common job>` runs with when --stack and --repo, or --agent and --model, are left out: the
 * template's default stack, Express, or else the first stack `catalogue <common job>` lists; and the first agent here
 * that `run` would launch, in the order `doctor` checks them. With none ready, it refuses as `run --agent` would for
 * the first one installed, whose refusal names the fix. Gives the line the run prints to say what it chose.
 */
import { findCategoryRequests } from '../catalogue/categories';
import { setupEnvironments } from '../catalogue/environments';
import { categoryPlan, type RunArgs, type RunPlan } from './args';
import { chooseAgent, discoverAgents } from './discover';
import type { HostIo } from './host';
import { runRefusal } from './init-detect';
import { agentpicksInvocation } from './invocation';
import { SELF_RUN_AGENTS } from './self-run-agents';

/** The stack a template runs in when `--from` names no stack or repository, where the template runs in it. */
const DEFAULT_STACK = 'express';

/** The stack `run --from <category>` uses without --stack or --repo; undefined for a category the catalogue lacks. */
export function defaultStack(category: string): string | undefined {
  if (!findCategoryRequests(category)) return undefined;
  const stacks = setupEnvironments(category).map((env) => env.slug);
  return stacks.includes(DEFAULT_STACK) ? DEFAULT_STACK : stacks[0];
}

/**
 * The `--agent` name of the first agent installed here that `run` would launch, in `SELF_RUN_AGENTS` order as `doctor`
 * lists them. With none installed, `chooseAgent`'s refusal; with none ready, the first one's own refusal.
 */
export async function firstReadyAgent(io: HostIo): Promise<string> {
  const { agents } = discoverAgents(io);
  // With no agent installed, chooseAgent refuses as `run` always has, naming the agents to install.
  if (agents.length === 0) chooseAgent(io, {});
  let first: Error | null = null;
  for (const agent of agents) {
    const refusal = await runRefusal(agent, io);
    if (!refusal)
      return SELF_RUN_AGENTS.find((a) => a.kind === agent.kind)!.aliases[0]!;
    first ??= refusal;
  }
  throw first!;
}

/**
 * The plan for `run --from …` with the stack and agent filled in where the flags left them out, and the line that
 * says which it chose and how to choose another; null when nothing was filled in. The template and stack are checked
 * before the agent is chosen, as with every flag given. With `--model` and no `--agent`, the agent stays
 * unset, so `run` refuses several installed agents as before rather than give one of them another's model.
 */
export async function quickTryPlan(
  args: RunArgs,
  cwd: string,
  io: HostIo,
): Promise<{ plan: RunPlan; chose: string | null }> {
  const stack =
    args.stack === undefined && args.repo === undefined
      ? defaultStack(args.category)
      : undefined;
  const plan = categoryPlan(
    stack === undefined ? args : { ...args, stack },
    cwd,
  );
  const agent =
    args.agent === undefined && args.model === undefined
      ? await firstReadyAgent(io)
      : undefined;
  if (agent !== undefined) plan.agents = [{ agent }];
  if (stack === undefined && agent === undefined) return { plan, chose: null };
  const invocation = agentpicksInvocation(io.env);
  const stacks = `${invocation} catalogue ${args.category}`;
  const ready = 'the first agent ready here';
  const chose =
    stack !== undefined && agent !== undefined
      ? `Runs with --stack ${stack} and --agent ${agent}, ${ready}. Pass --stack or --agent to choose another; ${stacks} lists the stacks and ${invocation} doctor the agents.`
      : stack !== undefined
        ? `Runs with --stack ${stack}. Pass --stack to choose another; ${stacks} lists them.`
        : `Runs with --agent ${agent}, ${ready}. Pass --agent to choose another; ${invocation} doctor lists the agents.`;
  return { plan, chose };
}
