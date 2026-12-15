/** ABOUTME: Safe CLI diagnostics for Docker setup. Docker errors and build logs can contain credentials. */
import {
  DockerAddressPoolError,
  DockerDiskSpaceError,
  DockerRequiredError,
} from '../sandbox/docker';
import { UnsupportedArchitectureError } from '../sandbox/platform';

export const builderAdvice =
  'Check that the builder loads images into the active Docker context. If you configured Depot and want to remove its Docker plugin, run depot configure-docker --uninstall. For Buildx, check docker buildx ls. To select the default builder, run docker buildx use default. Then retry.';

const advice = {
  version:
    'agentpicks requires Docker. Run docker version to check that Docker is installed and the daemon is reachable, then retry.',
  platform:
    'Run docker info and check the architecture and active Docker context, then retry.',
  architecture: 'Use a Docker host with an x86_64 or arm64 processor.',
  network:
    'Docker has no free network address pool. ' + DockerAddressPoolError.remedy,
  pin: "The package's images.json doesn't name the sandbox image by digest. Reinstall @devtune/agentpicks.",
  recipe:
    'Could not read the sandbox image recipe. Reinstall @devtune/agentpicks.',
  inspect:
    'Could not inspect the sandbox image. Check docker version and docker context ls, then retry.',
  build:
    "Could not complete docker build for the sandbox image. Check Docker's free disk space and the builder's network access, then retry.",
  verify:
    'Could not verify the sandbox image after docker build. ' + builderAdvice,
  cleanup:
    'Could not finish cleaning up older sandbox images. Check docker version and docker context ls, then retry.',
  setup:
    'Could not finish Docker setup. Check docker version and docker info, then retry.',
};

export type DockerStep = keyof typeof advice;

export class DockerSetupError extends Error {
  override readonly name = 'DockerSetupError';

  constructor(
    readonly step: DockerStep,
    detail = '',
  ) {
    super(advice[step] + detail);
  }
}

/** Only a known error type can supply a more specific diagnosis than the step in progress. */
export function knownDockerFailure(error: unknown) {
  if (error instanceof DockerSetupError) return error;
  if (error instanceof DockerRequiredError)
    return new DockerSetupError('version');
  if (error instanceof DockerDiskSpaceError) return error;
  if (error instanceof UnsupportedArchitectureError)
    return new DockerSetupError('architecture');
  if (error instanceof DockerAddressPoolError)
    return new DockerSetupError('network');
  return null;
}

export function dockerFailure(error: unknown, step: DockerStep) {
  return knownDockerFailure(error) ?? new DockerSetupError(step);
}
