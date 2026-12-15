/** ABOUTME: OpenCode's CLI, config plugin and sandbox binaries moved together to the @opencode scope in 2.0. */
export function opencodePackages(version: string) {
  const scoped = version === 'latest' || Number.parseInt(version, 10) >= 2;
  const cli = scoped ? '@opencode/cli' : 'opencode-ai';
  const platform = scoped ? cli : 'opencode';
  return {
    scoped,
    cli,
    plugin: scoped ? '@opencode/plugin' : '@opencode-ai/plugin',
    x64: `${platform}-linux-x64-baseline`,
    arm64: `${platform}-linux-arm64`,
  };
}
