/**
 * ABOUTME: The pinned Muse Code CLI: Meta's Linux x86-64 release binary, by version, URL, size and SHA-256, from the
 * release manifest the public `muse-stable` channel names (https://api.meta.ai/muse-code/channels/muse-stable).
 * Muse Code ships as one native binary, not an npm graph, so this pin is its lock. A self-run on an arm64 host swaps
 * in MUSE_CODE_AARCH64_LOCK.
 */
export const MUSE_CODE_LOCK = {
  version: '1.4.28-R10562.1',
  url: 'https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.4.28-R10562.1&file=muse-x86-linux',
  size: 469_608_824,
  sha256: '987080744b3928c3dd9b6ad1165632991b089c044609af7daec1efcd303d4202',
} as const;

/**
 * Meta's Linux aarch64 build of the same release, from the same manifest, for a self-run on an arm64 host. Kept apart
 * from MUSE_CODE_LOCK, which hosted runs fingerprint as written.
 */
export const MUSE_CODE_AARCH64_LOCK = {
  url: 'https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=1.4.28-R10562.1&file=muse-aarch64-linux',
  size: 421_206_264,
  sha256: '393b3b966506ea0d6576ac3e7dc0327873d1c1fb2845561033061a631b708246',
} as const;
