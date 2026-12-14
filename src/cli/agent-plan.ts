/**
 * ABOUTME: Turns the chosen agent and model into what a run launches: the model id the job
 * carries, the provider an OpenCode or Pi run calls, and the model argument run-agent.sh takes.
 * OpenCode and Pi need a provider and a named model; Claude Code, Codex, the Antigravity CLI and
 * Muse Code take the model as given, `default` included. `planAgents` also checks each binary
 * agent's version against its vendor's published build before a run starts anything.
 */
import { OPENCODE_MODELS } from '../run/opencode-models';
import { checkSandboxVersions } from './agent-releases';
import { chooseAgent, type HostAgent } from './discover';
import { AgentModelError } from './errors';
import type { HostIo } from './host';

export interface AgentPlan {
  agent: HostAgent;
  /** The model the job records: the agent's id for it, or `default`. */
  model: string;
  /** The API an OpenCode or Pi run calls, which decides the key it needs. */
  provider: 'anthropic' | 'openai' | null;
  /** The model as run-agent.sh passes it to the agent's CLI. */
  modelArg: string;
}

const PROVIDERS = ['anthropic', 'openai'] as const;

/** A model OpenCode and Pi runs can call, from the pinned OpenCode catalogue the sandbox runs with. */
export const MODEL_EXAMPLE =
  OPENCODE_MODELS.anthropic.models['claude-sonnet-5-5'].canonical_model_id;

export function planAgent(agent: HostAgent): AgentPlan {
  if (
    agent.kind === 'claude_code' ||
    agent.kind === 'codex' ||
    agent.kind === 'antigravity' ||
    agent.kind === 'muse_code'
  )
    return { agent, model: agent.model, provider: null, modelArg: agent.model };
  const [provider, model] = splitModel(agent);
  return {
    agent,
    model,
    provider,
    modelArg: agent.kind === 'opencode' ? `${provider}/${model}` : model,
  };
}

/**
 * Each agent a run chooses (`chooseAgent`), planned. A binary agent's version other than its pin installs only from a
 * build its vendor publishes a SHA-256 for, so it is looked up and recorded here, before any sandbox starts.
 */
export async function planAgents(
  choices: { agent?: string; model?: string }[],
  io: HostIo,
): Promise<AgentPlan[]> {
  const plans = choices.map((choice) => planAgent(chooseAgent(io, choice)));
  await checkSandboxVersions(
    plans.map(({ agent }) => agent),
    { env: io.env },
  );
  return plans;
}

function splitModel(agent: HostAgent): ['anthropic' | 'openai', string] {
  const slash = agent.model.indexOf('/');
  const provider = slash > 0 ? agent.model.slice(0, slash) : '';
  const model = agent.model.slice(slash + 1);
  if (agent.model === 'default')
    throw new AgentModelError(
      `${agent.name} needs a provider and model, and none is set. ${modelFix(agent)}`,
    );
  if (slash <= 0 || !model)
    throw new AgentModelError(
      `${agent.name} takes its model as <provider>/<model>, and ${agent.model} (from ${agent.modelSource}) isn't in that form. ${modelFix(agent)}`,
    );
  if (!(PROVIDERS as readonly string[]).includes(provider))
    throw new AgentModelError(
      `${agent.name} runs here call Anthropic or OpenAI directly, not ${provider}. ${modelFix(agent)}`,
    );
  return [provider as 'anthropic' | 'openai', model];
}

/**
 * How to fix OpenCode's or Pi's model. A model `--model` gave is fixed by the flag, which overrides the config;
 * otherwise by the setting (OpenCode's `model`, Pi's `defaultProvider` and `defaultModel`), as JSON properties to paste
 * into the config file the model came from, else the first one `configuredModel` checks, with `--model` for one run.
 */
export function modelFix(agent: HostAgent): string {
  const oneRun = `--model ${MODEL_EXAMPLE}`;
  const paths = agent.modelConfigPaths ?? [];
  const file = paths.includes(agent.modelSource) ? agent.modelSource : paths[0];
  if (agent.modelSource === '--model' || !file)
    return `Choose one with --model, such as ${oneRun}.`;
  const [provider, model] = MODEL_EXAMPLE.split('/');
  const setting =
    agent.kind === 'pi'
      ? `"defaultProvider": "${provider}", "defaultModel": "${model}"`
      : `"model": "${MODEL_EXAMPLE}"`;
  return `Set ${setting} in ${file}, or pass ${oneRun} for one run.`;
}
