/**
 * ABOUTME: The pinned Antigravity CLI (`agy`): Google's Linux x86-64 and arm64 release tarballs, by version, URL, size
 * and SHA-256, from the google-antigravity/antigravity-cli GitHub release (the asset digests GitHub publishes,
 * https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.30). Each tarball holds one native binary,
 * `antigravity`, so this pin is its lock. Managed runs use the x86-64 build; a self-run on an arm64 host the other.
 */
export const ANTIGRAVITY_LOCK = {
  version: '1.5.30',
  url: 'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.30/agy_cli_linux_x64.tar.gz',
  size: 121_189_949,
  sha256: '716f4af3c71492cb6b42a71bce39cce7f861c301f6919ba5348c295adb036060',
  aarch64: {
    url: 'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.30/agy_cli_linux_arm64.tar.gz',
    size: 110_842_222,
    sha256: '7e03cd5ba796e4ee2c961e3085a1fe6561e7bb554e5f27f4c7535171c33ed192',
  },
} as const;
