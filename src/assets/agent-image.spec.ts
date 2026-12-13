/**
 * ABOUTME: Sandbox assets parity across architectures/agents: agent-image/setup.sh parity,
 * loopback mitmproxy listeners, the agent's proxy environment, aarch64 repository passthrough, and post-change source capture.
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CATEGORY_EARLY_STOP } from '../catalogue/early-stop.generated';
import { findEnvironment } from '../catalogue/environments';
import type { AgentKind } from '../run/agent-kind';
import {
  SANDBOX_IMAGE_INSTALL_SH,
  sandboxImageContext,
} from '../sandbox-image/context';
import type { SandboxArchitecture } from './architecture';
import {
  CAPTURE_SOURCES_PY,
  SOURCE_ARTIFACT_BYTES,
  SOURCE_FILE_BYTES,
  SOURCE_FILE_LIMIT,
} from './capture-sources';
import {
  AGENT_IMAGE_INSTALL_SH,
  agentImageAssets,
  buildSandboxAssets,
  type SandboxAssetOptions,
} from './sandbox-assets';
import { RUN_AGENT_SH, SETUP_SH, UNPACK_FN } from './static-scripts';
import { CHECK_SH } from './success-check';

const environment = findEnvironment('nextjs')!;
const signals = { earlyStop: CATEGORY_EARLY_STOP['error-tracking']! };
const PROFILE = '. /etc/profile.d/zz-agent-picks-runtimes.sh\n';
const INSTALL_START = 't0=$(date +%s)\n';
const BASE = readFileSync(join(__dirname, '../../docker/Dockerfile'), 'utf8');
const MITMPROXY_DOWNLOAD =
  /^curl -fsSL https:\/\/downloads\.mitmproxy\.org\/\S+ \| tar -xz -C \$S\/bin\n/m;

const SELF_RUN_AGENTS: [AgentKind, string | undefined, readonly string[]][] = [
  ['claude_code', '2.1.335', ['install-agent-version.sh']],
  ['codex', '0.173.0', ['install-agent-version.sh']],
  [
    'opencode',
    '2.4.4',
    ['install-agent-version.sh', 'install-opencode.sh', 'opencode-tools.tsv'],
  ],
  ['pi', '1.2.0', ['install-agent-version.sh', 'pi-tools.tsv', 'pi-setup.sh']],
  ['antigravity', undefined, ['install-antigravity.sh']],
  ['muse_code', undefined, ['install-muse-code.sh']],
];

const setupOf = (agent: AgentKind, opts: SandboxAssetOptions) =>
  buildSandboxAssets(environment, signals, agent, opts).find((a) =>
    a.path.endsWith('/setup.sh'),
  )!.content;
const installOf = (
  agent: AgentKind,
  agentVersion: string | undefined,
  architecture: SandboxArchitecture = 'x86_64',
) =>
  agentImageAssets(agent, { agentVersion, architecture }).find(
    (a) => a.path === AGENT_IMAGE_INSTALL_SH,
  )!.content;
const runtimesOf = (architecture: SandboxArchitecture) =>
  sandboxImageContext(BASE, architecture).files.find(
    (f) => f.path === `root${SANDBOX_IMAGE_INSTALL_SH}`,
  )!.content;
const agentStepsOf = (install: string) =>
  install.slice(install.indexOf(UNPACK_FN) + UNPACK_FN.length + 1);

describe('agent image, architecture, and loopback proxy listeners', () => {
  it.each(SELF_RUN_AGENTS)(
    '%s: matches full setup.sh across arches, isolates image assets, and parses as bash',
    (agent, agentVersion, files) => {
      for (const architecture of ['x86_64', 'aarch64'] as const) {
        const opts = { agentVersion, architecture, selfRun: true };
        const full = setupOf(agent, opts);
        const installed = setupOf(agent, { ...opts, agentInstalled: true });
        const runtimes = runtimesOf(architecture);
        const install = installOf(agent, agentVersion, architecture);
        const shared = runtimes.slice(
          runtimes.indexOf(INSTALL_START) + INSTALL_START.length,
          runtimes.indexOf('fetch "https://downloads.mitmproxy.org/'),
        );
        const download = MITMPROXY_DOWNLOAD.exec(full)![0];
        expect(
          installed
            .replace(PROFILE, () => shared + agentStepsOf(install))
            .replace(
              't1=$(date +%s)\n\n',
              () => `t1=$(date +%s)\n\n${download}`,
            ),
        ).toBe(full);
        const archToken =
          architecture === 'x86_64' ? 'linux-x86_64' : 'linux-aarch64';
        expect(download).toContain(archToken);
        expect(runtimes).toContain(archToken);
        expect(installed).toContain(' --set listen_host=127.0.0.1 -p 18999 ');
      }

      const install = installOf(agent, agentVersion);
      for (const forbidden of [
        'nodejs.org',
        'python-build-standalone',
        'agent-tools.tsv',
        'update-ca-trust',
        'mitmproxy',
      ])
        expect(install).not.toContain(forbidden);
      const image = agentImageAssets(agent, { agentVersion });
      expect(image.map((a) => a.path)).toEqual(
        [...files, 'install-agent.sh'].map((f) => `/opt/agent-picks/${f}`),
      );
      const dir = mkdtempSync(join(tmpdir(), 'agent-image-'));
      try {
        for (const [name, text] of [
          ['install.sh', install],
          ['setup.sh', setupOf(agent, { agentVersion, agentInstalled: true })],
        ] as const) {
          writeFileSync(join(dir, name), text);
          execFileSync('bash', ['-n', join(dir, name)]);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("pins loopback mitmproxy listeners, the agent's proxy environment, aarch64 repo passthrough, and opencode install order", () => {
    const proxyStart = (script: string) => {
      const lines = script
        .split('\n')
        .filter((l) => l.includes('$S/bin/mitmdump '));
      expect(lines).toHaveLength(1);
      return lines[0]!;
    };
    expect(proxyStart(SETUP_SH)).toContain(
      ' --set listen_host=127.0.0.1 -p 18999 ',
    );
    expect(proxyStart(RUN_AGENT_SH)).toContain(
      ' --set listen_host=127.0.0.1 -p 18080 ',
    );
    expect(proxyStart(CHECK_SH)).toContain(
      ' --set listen_host=127.0.0.1 -p "$CP" ',
    );
    expect(CHECK_SH).toContain('P=http://127.0.0.1:$CP\n');

    // The agent's environment, from the proxy settings to its own, has Node's native fetch use the proxy.
    const agentEnv = RUN_AGENT_SH.slice(
      RUN_AGENT_SH.indexOf('export HTTPS_PROXY='),
      RUN_AGENT_SH.indexOf('cd $APP'),
    );
    const env = execFileSync(
      'bash',
      ['-c', `S=/opt/agent-picks\n${agentEnv}\nenv -0`],
      { env: { PATH: process.env.PATH }, encoding: 'utf8' },
    );
    const proxy = 'http://127.0.0.1:18080';
    expect(
      Object.fromEntries(
        env
          .split('\0')
          .filter(Boolean)
          .map((v) => [
            v.slice(0, v.indexOf('=')),
            v.slice(v.indexOf('=') + 1),
          ]),
      ),
    ).toMatchObject({
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      https_proxy: proxy,
      http_proxy: proxy,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      NODE_USE_ENV_PROXY: '1',
      NODE_EXTRA_CA_CERTS: '/opt/agent-picks/mitm/mitmproxy-ca-cert.pem',
    });

    for (const agent of [
      undefined,
      'claude_code',
      'codex',
      'opencode',
      'pi',
      'muse_code',
      'antigravity',
    ] as const) {
      for (const run of [
        {},
        { selfRun: true },
        { selfRun: true, agentInstalled: true },
      ]) {
        const assets = buildSandboxAssets(environment, signals, agent, {
          ...run,
          architecture: 'aarch64',
        });
        expect(
          proxyStart(assets.find((a) => a.path.endsWith('/setup.sh'))!.content),
        ).toContain(' --set listen_host=127.0.0.1 -p 18999 ');
        const runAgent = assets.find((a) =>
          a.path.endsWith('/run-agent.sh'),
        )!.content;
        expect(proxyStart(runAgent)).toContain(
          ' --set listen_host=127.0.0.1 -p 18080 ',
        );
        expect(runAgent).toContain(agentEnv);
      }
    }

    const packed = 'a file that names mitmproxy-12.2.3-linux-x86_64.tar.gz\n';
    const repoAssets = buildSandboxAssets(environment, signals, 'claude_code', {
      architecture: 'aarch64',
      repository: { packed, install: { node: null, python: null, ruby: null } },
    });
    expect(
      repoAssets.find((a) => a.path === '/opt/agent-picks/repository.tsv')
        ?.content,
    ).toBe(packed);
    expect(
      repoAssets.find((a) => a.path === '/opt/agent-picks/setup.sh')?.content,
    ).toContain('mitmproxy-12.2.3-linux-aarch64.tar.gz');

    const oc = installOf('opencode', '2.4.4');
    expect(oc.indexOf('source $S/install-opencode.sh')).toBeLessThan(
      oc.indexOf('source $S/install-agent-version.sh'),
    );
    for (const asset of agentImageAssets('opencode', {
      agentVersion: '2.4.4',
      architecture: 'aarch64',
    }))
      expect(asset.content).not.toMatch(/x86_64|linux-x64/);
  });
});

describe('post-change source capture', () => {
  function capture(
    files: Record<string, string>,
    changed: Record<string, string>,
    prepare?: (root: string) => void,
  ) {
    const root = mkdtempSync(join(tmpdir(), 'agent-picks-source-'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
    const write = (entries: Record<string, string>) => {
      for (const [p, c] of Object.entries(entries)) {
        mkdirSync(join(root, p, '..'), { recursive: true });
        writeFileSync(join(root, p), c);
      }
    };
    try {
      git('init', '--quiet');
      write(files);
      git('add', '.');
      git(
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.test',
        'commit',
        '--quiet',
        '-m',
        'baseline',
      );
      write(changed);
      prepare?.(root);
      git('add', '.');
      const result = execFileSync(
        'python3',
        ['-c', CAPTURE_SOURCES_PY, 'HEAD'],
        {
          cwd: root,
          maxBuffer: SOURCE_ARTIFACT_BYTES + 1,
        },
      );
      return {
        files: JSON.parse(result.toString()) as Record<string, string>,
        bytes: result.length,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('captures changed/imported files, resolves TS/JS extensions, enforces count/byte/symlink caps, and writes atomically', () => {
    for (const state of ['complete', 'terminated'] as const) {
      const root = mkdtempSync(join(tmpdir(), 'agent-picks-source-atomic-'));
      const start = RUN_AGENT_SH.indexOf(': > $OUT/source-files.json');
      const end = RUN_AGENT_SH.indexOf('rm -f $S/diff.full', start);
      const complete = '{"hooks.ts":"console.error(error);"}';
      try {
        writeFileSync(join(root, 'source-files.json'), 'previous');
        writeFileSync(
          join(root, 'capture-sources.py'),
          state === 'complete'
            ? `import sys\nsys.stdout.write(${JSON.stringify(complete)})\n`
            : `import os, signal, sys\nsys.stdout.write('{"hooks.ts":')\nsys.stdout.flush()\nos.kill(os.getpid(), signal.SIGTERM)\n`,
        );
        execFileSync('bash', ['-c', RUN_AGENT_SH.slice(start, end)], {
          env: { ...process.env, S: root, OUT: root, BASE: 'HEAD' },
          stdio: 'pipe',
        });
        expect(readFileSync(join(root, 'source-files.json'), 'utf8')).toBe(
          state === 'complete' ? complete : '',
        );
        expect(existsSync(join(root, 'source-files.json.tmp'))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    const baseline = {
      'hooks.ts': '',
      'errors.ts': 'export const report = console.error;',
      'barrel.ts': "export { report } from './errors';",
      'lib/other.ts': 'module.exports = console.error;',
      'unused.ts': 'console.error("unused");',
    };
    const hooks =
      "import { report } from './barrel'; const other = require('@/lib/other'); export const onRequestError = err => report(err);";
    expect(capture(baseline, { 'hooks.ts': hooks }).files).toEqual({
      'hooks.ts': hooks,
      'barrel.ts': baseline['barrel.ts'],
      'errors.ts': baseline['errors.ts'],
      'lib/other.ts': baseline['lib/other.ts'],
    });

    const overCount = Object.fromEntries(
      Array.from({ length: SOURCE_FILE_LIMIT + 10 }, (_, i) => [
        `file-${i}.ts`,
        'export const value = 1;',
      ]),
    );
    const capped = capture(
      { 'baseline.ts': '' },
      { ...overCount, 'aaa-huge.ts': 'x'.repeat(SOURCE_FILE_BYTES + 1) },
      (r) => symlinkSync('/etc/hosts', join(r, 'linked.ts')),
    );
    expect(Object.keys(capped.files)).toHaveLength(SOURCE_FILE_LIMIT);
    expect(capped.files['aaa-huge.ts']).toBeUndefined();
    expect(capped.files['linked.ts']).toBeUndefined();

    const utf8 = '// ' + 'é'.repeat((SOURCE_FILE_BYTES - 4) / 2);
    const byteCapped = capture(
      { 'baseline.ts': '' },
      {
        ...Object.fromEntries(
          Array.from({ length: 20 }, (_, i) => [`file-${i}.ts`, utf8]),
        ),
        'zzz-small.ts': 'export const small = true;',
      },
    );
    expect(byteCapped.bytes).toBeLessThanOrEqual(SOURCE_ARTIFACT_BYTES);
    expect(byteCapped.files['zzz-small.ts']).toBeUndefined();

    for (const [imp, target, withAlts] of [
      ['.js', '.ts', false],
      ['.js', '.tsx', false],
      ['.mjs', '.mts', false],
      ['.cjs', '.cts', false],
      ['.js', '.js', true],
    ] as const) {
      const imported = `import { report } from './errors${imp}';`;
      const alts = withAlts
        ? Object.fromEntries(
            ['.ts', '.tsx', '.mts', '.cts'].map((e) => [
              `errors${e}`,
              'export const ignored = true;',
            ]),
          )
        : {};
      expect(
        capture(
          {
            ...alts,
            'hooks.ts': imported,
            [`errors${target}`]: 'export const r = 1;',
          },
          { 'hooks.ts': `${imported}\nexport const h = 1;` },
        ).files,
      ).toHaveProperty(`errors${target}`);
    }
  });
});
