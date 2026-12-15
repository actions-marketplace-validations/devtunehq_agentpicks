/**
 * ABOUTME: `try [<common job>]` is the Quickstart run, `run --from` of the common job named or error-tracking.
 * `try --guided` lets a terminal user choose a common job or a local file and review one local run before the runner
 * starts its sandbox.
 */
import { CATEGORY_REQUESTS } from '../catalogue/categories';
import { formatProblem, readSetupFiles, setupsRoot } from '../setup/files';
import { DEFAULT_OUT_DIR, parseTryArgs, type RunPlan } from './args';
import { devtuneConfigured } from './devtune-login';
import { localDoctorChecks } from './doctor';
import { UsageError } from './errors';
import { agentpicksInvocation } from './invocation';
import type { CliContext } from './main';
import { quickTryPlan } from './quick-try';
import { oneLine } from './results';
import { runOrTry, runPlan, templateSetupStep } from './run-command';
import { askLine, planSetupRun } from './run-setup';
import { SELF_RUN_AGENTS } from './self-run-agents';
import { inCi } from './terminal-text';

export async function tryCommand(
  argv: string[],
  ctx: CliContext,
): Promise<number> {
  if (!argv.includes('--guided'))
    return runOrTry(
      { kind: 'category', args: parseTryArgs(argv, ctx.io.env), tried: true },
      ctx,
    );

  const { env } = ctx.io;
  const invocation = agentpicksInvocation(env);
  if (argv.some((arg) => arg !== '--guided' && arg !== '--no-upload'))
    throw new UsageError(
      `Use ${invocation} try --guided on its own or with --no-upload. For run flags or JSON, omit --guided.`,
    );
  if (!ctx.interactive || inCi(env))
    throw new UsageError(
      `Guided choice needs an interactive terminal outside CI. Use ${invocation} try without --guided to run the error tracking common job.`,
    );
  if (
    env.AGENTPICKS_REQUIRE_UPLOAD &&
    !env.AGENTPICKS_NO_UPLOAD &&
    !argv.includes('--no-upload')
  )
    throw new UsageError(
      `AGENTPICKS_REQUIRE_UPLOAD asks for an upload. To keep the run here, use ${invocation} try --guided --no-upload.`,
    );

  const choice = await chooseJob(ctx);
  if (!choice) return 0;
  const agent = await readyAgent(
    ctx,
    'file' in choice ? choice.file.setup.agents : null,
  );
  if (!agent) return 1;
  const flags = { agent, runs: 1, upload: false, out: DEFAULT_OUT_DIR };
  let plan: RunPlan;
  if ('category' in choice) {
    plan = (
      await quickTryPlan(
        { ...flags, category: choice.category },
        ctx.cwd,
        ctx.io,
      )
    ).plan;
  } else {
    plan = await planSetupRun(
      choice.file,
      { ...flags, stack: choice.file.setup.stacks?.[0]?.slug },
      ctx,
    );
  }
  ctx.out(`Add request: ${oneLine(plan.tests[0]!.prompt)}`);
  return runPlan(plan, ctx, {
    guided: true,
    verbose: false,
    signedOut: !devtuneConfigured(ctx.io),
    kept:
      'category' in choice
        ? `This common job stays local. ${templateSetupStep(choice.category, env, devtuneConfigured(ctx.io))}, then run that job to upload its results.`
        : undefined,
  });
}

async function chooseJob(ctx: CliContext) {
  const files = readSetupFiles(setupsRoot(ctx.cwd));
  const choices = [
    ...CATEGORY_REQUESTS.map(({ name, slug }) => ({
      label: `Common job: ${name}`,
      category: slug,
    })),
    ...files.map((file) => ({
      label: `Local job: ${oneLine(file.name)}  ${file.setup ? oneLine(file.setup.job) : 'invalid'}`,
      file,
    })),
  ];
  choices.forEach(({ label }, i) => ctx.out(`  ${i + 1}  ${label}`));
  const answer = (
    await (ctx.ask ?? askLine)(
      `Choose a job to preview (1-${choices.length}, Enter to cancel): `,
    )
  ).trim();
  if (!answer) return null;
  const choice = /^\d+$/.test(answer) ? choices[Number(answer) - 1] : undefined;
  if (!choice)
    throw new UsageError(
      `Choose a number from 1 to ${choices.length}. Run ${agentpicksInvocation(ctx.io.env)} try --guided again.`,
    );
  if ('category' in choice) return choice;
  const { file } = choice;
  if (file.setup) return { file: { ...file, setup: file.setup } };
  for (const problem of file.problems)
    ctx.err(formatProblem(file.path, problem, ctx.cwd));
  throw new UsageError('Fix the job file or choose a different job.');
}

async function readyAgent(ctx: CliContext, requested: string[] | null) {
  ctx.out('Checking Node.js, Docker and coding agents…');
  const { checks, agents } = await localDoctorChecks(ctx);
  const allowed = requested ?? agents.readyAgents;
  const agent = allowed.find((name) => agents.readyAgents.includes(name));
  for (const check of checks) {
    const imageProblem =
      check.check === 'sandbox-image' && check.status !== 'ok';
    const prerequisite =
      imageProblem || ['node', 'docker', 'docker-disk'].includes(check.check);
    if (!prerequisite && !(check.check === 'agent' && !agent)) continue;
    ctx.out(check.summary);
    // The preview already prints Docker's disk requirement when doctor couldn't measure it.
    if (
      check.fix &&
      (imageProblem || check.status === 'fail' || check.check === 'agent')
    )
      ctx.out(check.fix);
  }
  for (const definition of SELF_RUN_AGENTS) {
    if (
      requested?.includes(definition.aliases[0]!) &&
      !agent &&
      !ctx.io.which(definition.command)
    )
      ctx.out(
        `Install ${definition.name} and put ${definition.command} on PATH, then run ${agentpicksInvocation(ctx.io.env)} doctor.`,
      );
  }
  if (checks.some((check) => check.status === 'fail')) return null;

  if (!agent)
    throw new UsageError(
      `None of this job's agents (${allowed.join(', ')}) is ready. Follow the steps above or choose another job.`,
    );
  return agent;
}
