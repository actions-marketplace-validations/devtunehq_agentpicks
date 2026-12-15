/**
 * ABOUTME: Covers installing the host's agent version in the sandbox over the pin: the npm script as it always was, a
 * binary agent's script from its checked vendor build for each CPU, refusals, which versions get no script, and that
 * setup.sh and an agent image source it after the pinned install on both architectures.
 */
import { describe, expect, it } from 'vitest';

import {
  AGENT_IMAGE_INSTALL_SH,
  agentImageAssets,
  buildSandboxAssets,
} from '../assets/sandbox-assets';
import { CATEGORY_EARLY_STOP } from '../catalogue/early-stop.generated';
import { findEnvironment } from '../catalogue/environments';
import {
  agentVersionInstallScript,
  overlayVersion,
  recordVerifiedRelease,
  type VerifiedRelease,
} from './agent-version';
import { ANTIGRAVITY_LOCK } from './antigravity-lock';
import { MUSE_CODE_LOCK } from './muse-code-lock';

const build = (name: string, size: number, digit: string) => ({
  url: `https://downloads.example/${name}`,
  size,
  sha256: digit.repeat(64),
});
const AGY: VerifiedRelease = {
  version: '9.3.0',
  x86_64: build('agy-x64.tar.gz', 111, 'a'),
  aarch64: build('agy-arm64.tar.gz', 222, 'b'),
};
const MUSE: VerifiedRelease = {
  version: '9.4.0-R1234.5',
  x86_64: build('muse?version=9.4.0-R1234.5&file=muse-x86-linux', 333, 'c'),
  aarch64: build(
    'muse?version=9.4.0-R1234.5&file=muse-aarch64-linux',
    444,
    'd',
  ),
};
recordVerifiedRelease('antigravity', AGY);
recordVerifiedRelease('muse_code', MUSE);

describe('agentVersionInstallScript', () => {
  it.each([
    ['1.19.6', 'opencode-ai', '@opencode-ai/plugin', '--dir "$APP"'],
    ['2.5.1', '@opencode/cli', '@opencode/plugin', '--standalone'],
  ] as const)(
    'installs and launches the host OpenCode %s with its matching plugin',
    (version, cli, plugin, flag) => {
      const install = agentVersionInstallScript('opencode', version);
      expect(install).toContain(`'${cli}@${version}' '${plugin}@${version}'`);
      expect(install).toContain(
        'ln -sfn $S/agent-version/node_modules $S/opencode-home/config/opencode/node_modules',
      );
      const run = buildSandboxAssets(
        findEnvironment('nextjs')!,
        { earlyStop: CATEGORY_EARLY_STOP['error-tracking']! },
        'opencode',
        { agentVersion: version },
      ).find((file) => file.path.endsWith('/run-agent.sh'))!;
      expect(run.content).toContain(
        `opencode run ${flag} --format json --auto --model "$MODEL" "$PROMPT"`,
      );
    },
  );

  it('installs an npm agent version as it always has', () => {
    expect(agentVersionInstallScript('codex', '0.173.0')).toBe(
      `# Installs @openai/codex 0.173.0 over the pinned agent CLI.
mkdir -p $S/agent-version
echo '{"private":true}' > $S/agent-version/package.json
(cd $S/agent-version && npm install --no-audit --no-fund '@openai/codex@0.173.0' >/dev/null)
ln -sf $S/agent-version/node_modules/.bin/codex $S/node/bin/codex
case "$(codex --version 2>&1)" in
  *'0.173.0'*) ;;
  *) echo "codex --version does not report 0.173.0" >&2; exit 5 ;;
esac
`,
    );
  });

  it("downloads a binary agent's checked build for the sandbox's CPU, checks its size and SHA-256, links it and checks --version", () => {
    const agy = agentVersionInstallScript('antigravity', '9.3.0');
    expect(agy).toContain(
      `  x86_64) url='${AGY.x86_64.url}'; size=111; sha256=${'a'.repeat(64)} ;;\n  aarch64) url='${AGY.aarch64.url}'; size=222; sha256=${'b'.repeat(64)} ;;`,
    );
    expect(agy).toContain(
      `curl -fsSL --proto '=https' -o $S/agent-version/download "$url"`,
    );
    expect(agy).toContain(
      `if [ "$(wc -c < $S/agent-version/download | tr -d ' ')" != "$size" ]; then`,
    );
    expect(agy).toContain(
      `if ! echo "$sha256  $S/agent-version/download" | sha256sum -c - >/dev/null; then`,
    );
    expect(agy).toContain(
      'tar -xzf $S/agent-version/download -C $S/agent-version antigravity\n',
    );
    expect(agy).toContain(
      'ln -sf $S/agent-version/antigravity $S/node/bin/agy\n',
    );
    expect(agy).toContain(`case "$(agy --version 2>&1)" in\n  *'9.3.0'*) ;;`);

    const muse = agentVersionInstallScript('muse_code', MUSE.version);
    expect(muse).toContain(`  x86_64) url='${MUSE.x86_64.url}'; size=333;`);
    expect(muse).not.toContain('tar ');
    expect(muse).toContain(
      'mv $S/agent-version/download $S/agent-version/muse\nln -sf $S/agent-version/muse $S/node/bin/muse\n',
    );
    expect(muse).toContain(`*'9.4.0-R1234.5'*) ;;`);
  });

  it('refuses a binary version no host check recorded, and a version npm could not publish', () => {
    expect(() => agentVersionInstallScript('muse_code', '1.0.0')).toThrow(
      'Muse Code 1.0.0 has no checked vendor build to install',
    );
    expect(() =>
      agentVersionInstallScript('codex', "1.0.0'; rm -rf /"),
    ).toThrow('is not an agent version');
  });
});

describe('overlayVersion', () => {
  it("installs a binary agent's host version only when it isn't the pin, and an npm agent's always", () => {
    expect(overlayVersion('antigravity', ANTIGRAVITY_LOCK.version)).toBe(
      undefined,
    );
    expect(overlayVersion('muse_code', MUSE_CODE_LOCK.version)).toBe(undefined);
    expect(overlayVersion('antigravity', '9.3.0')).toBe('9.3.0');
    expect(overlayVersion('codex', '0.173.0')).toBe('0.173.0');
  });
});

describe("a binary agent's version in the sandbox assets", () => {
  const environment = findEnvironment('nextjs')!;
  const signals = { earlyStop: CATEGORY_EARLY_STOP['error-tracking']! };

  it.each([
    ['antigravity', AGY, '. $S/install-antigravity.sh'],
    ['muse_code', MUSE, '. $S/install-muse-code.sh'],
  ] as const)(
    '%s: setup.sh and the agent image source the checked install after the pinned one, on both CPUs',
    (agent, release, pinned) => {
      for (const architecture of ['x86_64', 'aarch64'] as const) {
        const options = { agentVersion: release.version, architecture };
        const assets = buildSandboxAssets(environment, signals, agent, options);
        const file = (path: string) =>
          assets.find((asset) => asset.path === `/opt/agent-picks/${path}`)
            ?.content;
        expect(file('setup.sh')).toContain(
          `${pinned}\nsource $S/install-agent-version.sh\nt1=$(date +%s)`,
        );
        // The other CPU's build is left as checked: only the pinned downloads are swapped per architecture.
        expect(file('install-agent-version.sh')).toBe(
          agentVersionInstallScript(agent, release.version),
        );
        const image = agentImageAssets(agent, options);
        const install = image.find(
          (asset) => asset.path === AGENT_IMAGE_INSTALL_SH,
        )!.content;
        expect(install).toContain(
          `${pinned}\nsource $S/install-agent-version.sh\n`,
        );
        expect(
          image.some((asset) =>
            asset.path.endsWith('install-agent-version.sh'),
          ),
        ).toBe(true);
      }
    },
  );
});
