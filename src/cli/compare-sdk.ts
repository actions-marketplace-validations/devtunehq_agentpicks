/** ABOUTME: Compare one local integration check across pinned npm releases and an optional baseline snapshot. */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { checkSdk, SdkCheckError } from '../run/sdk-check';
import {
  digest,
  readInput,
  sdkCandidate,
  SdkInputError,
  sdkName,
  sdkRelease,
  type SdkPackage,
} from '../run/sdk-package';
import {
  DOCKER_SANDBOX_MIN_FREE_BYTES,
  DockerAddressPoolError,
  DockerDiskSpaceError,
  DockerRequiredError,
} from '../sandbox/docker';
import { UnsupportedArchitectureError } from '../sandbox/platform';
import { PACKAGE_NAME_MAX_LENGTH } from '../setup/rules';
import { parseArgsError, UsageError } from './errors';
import { RUNNER } from './help';
import type { CliContext } from './main';
import { docker } from './run-command';
import { ensureSandboxImage } from './sandbox-image';
import { jsonText } from './terminal-text';

function options(argv: string[], ctx: CliContext) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      tokens: true,
      options: {
        package: { type: 'string' },
        baseline: { type: 'string' },
        release: { type: 'string' },
        candidate: { type: 'string' },
        check: { type: 'string' },
        json: { type: 'boolean' },
      },
    });
  } catch (error) {
    throw parseArgsError(error, 'compare-sdk', undefined, ctx.io.env);
  }
  const {
    package: name,
    baseline,
    release,
    candidate,
    check,
    json,
  } = parsed.values;
  if (
    !name ||
    name.length > PACKAGE_NAME_MAX_LENGTH ||
    !sdkName.test(name) ||
    !baseline ||
    !check ||
    (!release && !candidate) ||
    release === '' ||
    candidate === '' ||
    parsed.tokens.length !== Object.keys(parsed.values).length
  )
    throw new UsageError(
      'Pass --package <npm-name>, --baseline <dir>, --check <file.mjs> and --release <dir> or --candidate <file.tgz> or both, each once.',
    );
  return { name, baseline, release, candidate, check, json };
}

// Docker errors can include raw daemon, image builder or container output.
function dockerAdvice(error: unknown) {
  if (error instanceof DockerRequiredError)
    return 'Check that Docker is installed and the daemon is running.';
  if (error instanceof DockerDiskSpaceError)
    return `Docker needs at least ${DOCKER_SANDBOX_MIN_FREE_BYTES / 1e9} GB of free disk space.`;
  if (error instanceof UnsupportedArchitectureError)
    return 'Use a Docker host with an x86_64 or arm64 processor.';
  if (error instanceof DockerAddressPoolError)
    return (
      'Docker has no free network address pool. ' +
      DockerAddressPoolError.remedy
    );
  return null;
}

export async function compareSdkCommand(argv: string[], ctx: CliContext) {
  const args = options(argv, ctx);
  const stop = new AbortController();
  const cancel = () => stop.abort();
  const rows: {
    arm: string;
    version: string;
    integrity: string;
    lockSha256: string;
    image: string;
    passed: boolean;
  }[] = [];
  let checkSha256: string | undefined;
  let stage = 'check';
  let reason: string | undefined;
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    const check = new TextDecoder('utf-8', { fatal: true }).decode(
      readInput(resolve(ctx.cwd, args.check), 1_000_000),
    );
    checkSha256 = digest(check);
    stage = 'baseline';
    const baseline = await sdkRelease(
      resolve(ctx.cwd, args.baseline),
      args.name,
    );
    const arms: [string, SdkPackage][] = [['baseline', baseline]];
    if (args.release) {
      stage = 'release';
      const release = await sdkRelease(
        resolve(ctx.cwd, args.release),
        args.name,
      );
      if (release.pin.version === baseline.pin.version)
        throw new SdkInputError('Choose a different release version');
      arms.push([stage, release]);
    }
    if (args.candidate) {
      stage = 'candidate';
      arms.push([
        stage,
        await sdkCandidate(resolve(ctx.cwd, args.candidate), baseline),
      ]);
    }
    stage = 'Docker';
    const access = docker(ctx);
    await access.version();
    stage = 'Docker platform';
    const platform = await access.platform();
    stage = 'Docker sandbox image';
    const image = await ensureSandboxImage({
      version: RUNNER.version,
      platform,
      dockerfileDir: ctx.dockerfileDir,
      readFile: ctx.io.readFile,
      env: ctx.io.env,
      run: access.run,
      build: access.build,
      signal: stop.signal,
      notice: () =>
        ctx.err('Could not pull the sandbox image. Building it locally.'),
    });
    const provider = access.provider(image.tag, {});
    for (const [arm, sdk] of arms) {
      stage = `${arm} Docker setup`;
      stop.signal.throwIfAborted();
      const box = await provider.create({ timeoutMin: 13, check: true });
      try {
        stage = arm;
        const result = await checkSdk(box, sdk, check, stop.signal, access.run);
        if (rows[0] && rows[0].image !== result.image)
          throw new SdkCheckError('Sandbox images differ');
        rows.push({
          arm,
          version: sdk.pin.version,
          integrity: sdk.integrity,
          lockSha256: sdk.pin.lockDigest,
          ...result,
        });
      } finally {
        await box.destroy();
      }
    }
    stop.signal.throwIfAborted();
  } catch (error) {
    const advice = dockerAdvice(error);
    const message =
      error instanceof SdkInputError || error instanceof SdkCheckError
        ? error.message
        : (advice ?? 'Could not complete verification');
    reason = stop.signal.aborted ? 'Cancelled' : stage + ' — ' + message;
    if (args.json && advice && !stop.signal.aborted) ctx.err(reason);
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
  const passed = reason ? null : rows.every((row) => row.passed);
  const report = {
    package: args.name,
    runner: RUNNER.version,
    checkSha256,
    rows,
    passed,
    unmeasured: reason,
  };
  if (args.json) ctx.out(jsonText(report, ctx.io.env));
  else {
    for (const row of rows)
      ctx.out(
        `${row.arm} ${args.name}@${row.version} ${row.passed ? 'passed' : 'failed'} ${row.integrity}`,
      );
    ctx.out(
      reason
        ? 'Unmeasured — ' + reason
        : passed
          ? 'Integration check passed'
          : 'Integration check failed',
    );
  }
  if (stop.signal.aborted) return 130;
  if (passed === null) return 2;
  return passed ? 0 : 1;
}
