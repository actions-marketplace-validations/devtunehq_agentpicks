/**
 * ABOUTME: Reads the binary agents' vendor release records into checked Linux builds (URL, size and SHA-256): an
 * Antigravity CLI GitHub release and Muse Code's `muse-stable` channel and manifest. `agent-locks:refresh` pins
 * from them, and the CLI installs a version other than the pin from them. Imports only zod, so Node runs it from the
 * refresh script without a build. A record that isn't a release, or names no SHA-256, throws VendorReleaseError.
 */
import { z } from 'zod';

/** One Linux build of a binary agent: where it downloads from, its size in bytes and its SHA-256. */
export type Build = { url: string; size: number; sha256: string };

/** A vendor record that is not a checked release, or names a build with no SHA-256. */
export class VendorReleaseError extends Error {
  override readonly name = 'VendorReleaseError';
}

/** The Antigravity CLI's releases on GitHub's API: `/latest`, or `/tags/<version>`. */
export const ANTIGRAVITY_RELEASES_API =
  'https://api.github.com/repos/google-antigravity/antigravity-cli/releases';
const ANTIGRAVITY_DOWNLOADS =
  'https://github.com/google-antigravity/antigravity-cli/releases/download';
export const MUSE_CODE_CHANNEL_URL =
  'https://api.meta.ai/muse-code/channels/muse-stable';

/** A release version as the npm pins and Antigravity CLI tags write it, with no range or prerelease tag. */
export const RELEASE_VERSION = /^\d+\.\d+\.\d+$/;
/** A Muse Code release version, such as 1.4.28-R10562.1. */
const MUSE_CODE_VERSION = /^\d+\.\d+\.\d+-R\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;

/** Throws unless `found` is a release version as `pattern` takes one; `gave` says where it came from. */
export function releaseVersion(
  found: string,
  gave: (found: string) => string,
  pattern = RELEASE_VERSION,
): string {
  if (!pattern.test(found))
    throw new VendorReleaseError(
      `${gave(JSON.stringify(found))}, which isn't a release version`,
    );
  return found;
}

/** An Antigravity CLI release, its Linux x86-64 and arm64 tarballs. */
export type AntigravityRelease = { version: string; x64: Build; arm64: Build };

/** The files of an Antigravity CLI release that hold its Linux x86-64 and arm64 builds. */
export const ANTIGRAVITY_LINUX_ASSETS = {
  x64: 'agy_cli_linux_x64.tar.gz',
  arm64: 'agy_cli_linux_arm64.tar.gz',
} as const;

const githubRelease = z.object({
  tag_name: z.string(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  assets: z.array(
    z.object({
      name: z.string(),
      size: z.number().int().positive(),
      digest: z.string().nullable(),
      browser_download_url: z.string(),
    }),
  ),
});

/**
 * The release GitHub answers with, checked: a published release version with both tarballs and their SHA-256.
 * `asked` is the version the release was asked for by tag, which its tag must name; `latest` for the latest release.
 */
export function antigravityRelease(
  json: unknown,
  asked = 'latest',
): AntigravityRelease {
  const release = githubRelease.parse(json);
  const version = releaseVersion(
    release.tag_name,
    (found) =>
      `GitHub gave ${found} as Antigravity CLI's ${asked === 'latest' ? 'latest release' : `release ${asked}`}`,
  );
  if (asked !== 'latest' && version !== asked)
    throw new VendorReleaseError(
      `GitHub gave Antigravity CLI ${version} when asked for its release ${asked}`,
    );
  if (release.draft || release.prerelease)
    throw new VendorReleaseError(
      `Antigravity CLI ${version} is a draft or prerelease on GitHub`,
    );
  const build = (name: string): Build => {
    const asset = release.assets.find((each) => each.name === name);
    const sha256 = asset?.digest?.replace(/^sha256:/, '');
    const url = `${ANTIGRAVITY_DOWNLOADS}/${version}/${name}`;
    if (
      !asset ||
      !asset.digest?.startsWith('sha256:') ||
      !SHA256.test(sha256 ?? '') ||
      asset.browser_download_url !== url
    )
      throw new VendorReleaseError(
        `Antigravity CLI ${version}'s GitHub release has no ${name} at ${url} with a SHA-256 digest`,
      );
    return { url, size: asset.size, sha256: sha256! };
  };
  return {
    version,
    x64: build(ANTIGRAVITY_LINUX_ASSETS.x64),
    arm64: build(ANTIGRAVITY_LINUX_ASSETS.arm64),
  };
}

/** Muse Code's `muse-stable` release, its Linux x86-64 and aarch64 binaries. */
export type MuseCodeRelease = { version: string; x86: Build; aarch64: Build };

const museChannel = z.object({
  version: z.string(),
  manifest_url: z.string(),
  state: z.string(),
});
const museBuild = z.object({
  url: z.string(),
  checksum: z.string(),
  size: z.number().int().positive(),
});
const museManifest = z.object({
  version: z.string(),
  checksum_algorithm: z.string(),
  artifacts: z.object({ x86_linux: museBuild, aarch64_linux: museBuild }),
});

/** Muse Code's `muse-stable` channel record, checked: the release it names, public, and its HTTPS manifest. */
export function museCodeChannel(json: unknown): {
  version: string;
  manifestUrl: string;
} {
  const channel = museChannel.parse(json);
  const version = releaseVersion(
    channel.version,
    (found) => `Meta gave ${found} as Muse Code's muse-stable version`,
    MUSE_CODE_VERSION,
  );
  if (
    channel.state !== 'public' ||
    !channel.manifest_url.startsWith('https://')
  )
    throw new VendorReleaseError(
      `Muse Code's muse-stable channel isn't public with an HTTPS manifest`,
    );
  return { version, manifestUrl: channel.manifest_url };
}

/**
 * The release manifest the channel names for `version`, checked: each Linux build's URL names the release and the
 * file `files` gives (as the committed lock names them), with a SHA-256.
 */
export function museCodeManifest(
  json: unknown,
  version: string,
  files: { x86: string; aarch64: string },
): MuseCodeRelease {
  const manifest = museManifest.parse(json);
  if (manifest.version !== version || manifest.checksum_algorithm !== 'sha256')
    throw new VendorReleaseError(
      `Muse Code's manifest is for ${manifest.version} with ${manifest.checksum_algorithm} checksums, not ${version} with sha256`,
    );
  // Each build's URL names its release and file, as the committed lock's do.
  const build = (
    { url, checksum, size }: z.infer<typeof museBuild>,
    file: string,
  ): Build => {
    const query = URL.canParse(url) ? new URL(url) : null;
    if (
      query?.protocol !== 'https:' ||
      query.searchParams.get('version') !== version ||
      query.searchParams.get('file') !== file ||
      !SHA256.test(checksum)
    )
      throw new VendorReleaseError(
        `Muse Code ${version}'s manifest names no ${file} build with an HTTPS URL for ${version} and a SHA-256`,
      );
    return { url, size, sha256: checksum };
  };
  return {
    version,
    x86: build(manifest.artifacts.x86_linux, files.x86),
    aarch64: build(manifest.artifacts.aarch64_linux, files.aarch64),
  };
}
