/**
 * ABOUTME: Covers the published sandbox image's build context: its stages run setup.sh's install with no agent, once
 * each and in order, from the agent tools' lock cut to pnpm, then remove the agent CLIs' links left pointing at
 * nothing, plus a checksum-pinned mitmproxy for the context's own architecture, each in a layer of its own under
 * errexit; it ships the files a single-step build of that install leaves; a changed setup.sh or tools lock stops the
 * build rather than cutting it wrong; and its recipe hash is stable and moves with any file.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { forArchitecture } from '../assets/architecture';
import { lockedStarter } from '../assets/locked-starter';
import { agentImageInstallScript, SETUP_SH } from '../assets/static-scripts';
import {
  type LockedEntry,
  packEntries,
  parsePackedEntries,
} from '../locks/locked-files';
import {
  imageToolsLock,
  installStages,
  MITMPROXY_VERSION,
  recipeHash,
  SANDBOX_IMAGE_INSTALL_SH,
  SANDBOX_IMAGE_STAGES,
  sandboxImageContext,
  STAGE_PRELUDE,
  UNLINK_MISSING_TOOLS,
  writeSandboxImageContext,
} from './context';

const BASE = readFileSync(join(__dirname, '../../docker/Dockerfile'), 'utf8');
const ARCHITECTURES = ['x86_64', 'aarch64'] as const;

function file(
  context: ReturnType<typeof sandboxImageContext>,
  path: string,
): string {
  return context.files.find((f) => f.path === path)!.content;
}

const stage = (
  context: ReturnType<typeof sandboxImageContext>,
  name: (typeof SANDBOX_IMAGE_STAGES)[number],
) => file(context, `stages/${name}.sh`);

describe('the sandbox image context', () => {
  it.each(ARCHITECTURES)(
    '%s: the base, then each stage in its own layer, least often changed first, the tools lock copied just before the tools',
    (architecture) => {
      const dockerfile = file(
        sandboxImageContext(BASE, architecture),
        'Dockerfile',
      );
      expect(dockerfile.startsWith(BASE.trimEnd())).toBe(true);
      expect(dockerfile.slice(BASE.trimEnd().length)).toBe(
        `

COPY stages/trust.sh /tmp/agentpicks-image/
RUN ["bash", "-lc", "bash /tmp/agentpicks-image/trust.sh && rm -rf /tmp/agentpicks-image"]
COPY stages/node.sh /tmp/agentpicks-image/
RUN ["bash", "-lc", "bash /tmp/agentpicks-image/node.sh && rm -rf /tmp/agentpicks-image"]
COPY stages/python.sh /tmp/agentpicks-image/
RUN ["bash", "-lc", "bash /tmp/agentpicks-image/python.sh && rm -rf /tmp/agentpicks-image"]
COPY stages/mitmproxy.sh /tmp/agentpicks-image/
RUN ["bash", "-lc", "bash /tmp/agentpicks-image/mitmproxy.sh && rm -rf /tmp/agentpicks-image"]
COPY root/opt/agent-picks/agent-tools.tsv root/opt/agent-picks/install-runtimes.sh /opt/agent-picks/
COPY stages/tools.sh /tmp/agentpicks-image/
RUN ["bash", "-lc", "bash /tmp/agentpicks-image/tools.sh && rm -rf /tmp/agentpicks-image ~/.npm"]
`,
      );
    },
  );

  it.each(ARCHITECTURES)(
    "%s: the stages run setup.sh's trust store and install steps with no agent once each, in order, from the agent tools' lock cut to pnpm, and the image keeps the install script and tools lock a single-step build leaves",
    (architecture) => {
      const context = sandboxImageContext(BASE, architecture);
      const install = forArchitecture(
        agentImageInstallScript(SETUP_SH),
        architecture,
      );
      const { fetch } = installStages(install);
      const body = (name: (typeof SANDBOX_IMAGE_STAGES)[number]) => {
        const text = stage(context, name);
        if (name === 'trust') return text;
        const prelude = `${STAGE_PRELUDE}${name === 'node' ? '' : fetch}`;
        expect(text.startsWith(prelude)).toBe(true);
        return text.slice(prelude.length);
      };
      // setup.sh's install unedited, the tools stage then removing the agent CLIs' links its cut lock leaves pointing
      // at nothing.
      expect(body('tools').endsWith(UNLINK_MISSING_TOOLS)).toBe(true);
      expect(
        body('trust') +
          body('node') +
          body('python') +
          body('tools').slice(0, -UNLINK_MISSING_TOOLS.length),
      ).toBe(install);
      const mitmproxy = body('mitmproxy');
      expect(mitmproxy).toMatch(
        /^fetch "https:\/\/downloads\.mitmproxy\.org\//,
      );
      expect(file(context, `root${SANDBOX_IMAGE_INSTALL_SH}`)).toBe(
        install + mitmproxy + UNLINK_MISSING_TOOLS,
      );
      expect(file(context, 'root/opt/agent-picks/agent-tools.tsv')).toBe(
        packEntries(imageToolsLock()),
      );
      expect(context.files.map((f) => f.path)).toEqual([
        'Dockerfile',
        'root/opt/agent-picks/agent-tools.tsv',
        'root/opt/agent-picks/install-runtimes.sh',
        'stages/mitmproxy.sh',
        'stages/node.sh',
        'stages/python.sh',
        'stages/tools.sh',
        'stages/trust.sh',
      ]);
    },
  );

  it.each(ARCHITECTURES)(
    '%s: every stage stops at its first failing command, and defines fetch before it downloads',
    (architecture) => {
      const context = sandboxImageContext(BASE, architecture);
      for (const name of SANDBOX_IMAGE_STAGES) {
        const text = stage(context, name);
        // The stage's own shell options, then a failed download or checksum (alone and piped) and an install after it.
        const options = text
          .split('\n')
          .filter((line) => line.startsWith('set -'))
          .join('\n');
        for (const failing of ['false', 'false | cat']) {
          const run = spawnSync(
            'bash',
            ['-c', `${options}\n${failing}\necho installed`],
            { encoding: 'utf8' },
          );
          expect(run.status).not.toBe(0);
          expect(run.stdout).not.toContain('installed');
        }
        const download = text.indexOf('\nfetch "');
        if (download >= 0)
          expect(text.slice(0, download)).toContain('\nfetch() {\n');
      }
    },
  );

  it('refuses to split an install script whose cut points moved, rather than cutting it wrong', () => {
    const install = agentImageInstallScript(SETUP_SH);
    for (const changed of [
      install.replace('# python-build-standalone', '# cpython'),
      install.replace('t0=$(date +%s)\n', ''),
      `${install}t0=$(date +%s)\n`,
      install.replace(
        '\n. /etc/profile.d/zz-agent-picks-runtimes.sh\n',
        '\nsource /etc/profile.d/zz-agent-picks-runtimes.sh\n',
      ),
      install.replace('fetch() {', 'download() {'),
    ])
      expect(() => installStages(changed)).toThrow(
        "the sandbox image's install script",
      );
  });

  it("cuts the agent tools' lock to pnpm, pinned as the lock pins it, and refuses a lock it can't cut", () => {
    const json = (entries: LockedEntry[], path: string): unknown => {
      const entry = entries.find((e) => e.path === path);
      return entry?.kind === 'file' && 'text' in entry
        ? JSON.parse(entry.text)
        : null;
    };
    const full = lockedStarter('agent-tools').files;
    const fullLock = json(full, 'package-lock.json') as {
      packages: Record<string, { dependencies?: Record<string, string> }>;
    };
    const pnpm = (
      json(full, 'package.json') as { dependencies: Record<string, string> }
    ).dependencies.pnpm!;
    const cut = parsePackedEntries(packEntries(imageToolsLock()));
    expect(cut.map((e) => e.path)).toEqual(full.map((e) => e.path));
    expect(json(cut, 'package.json')).toEqual({
      ...(json(full, 'package.json') as object),
      dependencies: { pnpm },
    });
    expect(json(cut, 'package-lock.json')).toEqual({
      ...fullLock,
      packages: {
        '': { ...fullLock.packages[''], dependencies: { pnpm } },
        'node_modules/pnpm': fullLock.packages['node_modules/pnpm'],
      },
    });

    const withLock = (edit: (lock: typeof fullLock) => unknown) =>
      full.map((e) =>
        e.path === 'package-lock.json'
          ? { ...e, text: JSON.stringify(edit(fullLock)) }
          : e,
      );
    expect(() =>
      imageToolsLock(
        withLock((lock) => ({
          ...lock,
          packages: {
            ...lock.packages,
            'node_modules/pnpm': {
              ...lock.packages['node_modules/pnpm'],
              dependencies: { 'left-pad': '1.3.0' },
            },
          },
        })),
      ),
    ).toThrow('gives pnpm dependencies');
    expect(() =>
      imageToolsLock(
        withLock((lock) => ({
          ...lock,
          packages: { '': lock.packages[''] },
        })),
      ),
    ).toThrow("doesn't lock pnpm");
    expect(() =>
      imageToolsLock(
        full.map((e) =>
          e.path === 'package.json'
            ? { ...e, text: JSON.stringify({ dependencies: {} }) }
            : e,
        ),
      ),
    ).toThrow('names no pnpm');
  });

  it("removes only the links in Node's bin directory that point at nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentpicks-unlink-'));
    try {
      const run = spawnSync(
        'bash',
        [
          '-c',
          `set -euo pipefail
S=${dir}
mkdir -p $S/node/bin $S/tools/node_modules/.bin
touch $S/node/bin/node $S/tools/node_modules/.bin/pnpm
for b in pnpm claude codex; do ln -sf $S/tools/node_modules/.bin/$b $S/node/bin/$b; done
${UNLINK_MISSING_TOOLS}ls $S/node/bin`,
        ],
        { encoding: 'utf8' },
      );
      expect(run.status).toBe(0);
      expect(run.stdout.split('\n').filter(Boolean)).toEqual(['node', 'pnpm']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pins mitmproxy for each architecture, at the version setup.sh downloads, with no CA', () => {
    expect(SETUP_SH).toContain(
      `https://downloads.mitmproxy.org/${MITMPROXY_VERSION}/mitmproxy-${MITMPROXY_VERSION}-linux-x86_64.tar.gz`,
    );
    const x86 = stage(sandboxImageContext(BASE, 'x86_64'), 'mitmproxy');
    const arm = stage(sandboxImageContext(BASE, 'aarch64'), 'mitmproxy');
    expect(x86).toContain(
      `mitmproxy-${MITMPROXY_VERSION}-linux-x86_64.tar.gz" /tmp/mitmproxy.tgz \\\n  2e95286b618fa6fd33e5e62a78c2e5112571d85f42ec2bac29b97ee242bdb5c5\n`,
    );
    expect(arm).toContain(
      `mitmproxy-${MITMPROXY_VERSION}-linux-aarch64.tar.gz" /tmp/mitmproxy.tgz \\\n  b358643a6c4f4b39e33d985350f660b724fece95687d7daa899ef0c4e211f681\n`,
    );
    // No x86_64 download is left in any aarch64 stage: Node, Python and mitmproxy are all swapped.
    const aarch64 = sandboxImageContext(BASE, 'aarch64');
    for (const name of SANDBOX_IMAGE_STAGES)
      expect(stage(aarch64, name)).not.toMatch(/x86_64|linux-x64/);
    for (const script of [x86, arm]) {
      expect(script).toContain('tar -xzf /tmp/mitmproxy.tgz -C $S/bin\n');
      expect(script).not.toContain('mitmproxy-ca');
      expect(script).not.toContain('mitmdump');
      expect(script).not.toContain('bash $S/make-env.sh');
    }
  });

  it('hashes the same input to the same recipe, and any change to another', () => {
    const recipe = sandboxImageContext(BASE, 'x86_64').recipe;
    expect(recipe).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(sandboxImageContext(BASE, 'x86_64').recipe).toBe(recipe);
    expect(sandboxImageContext(BASE, 'aarch64').recipe).not.toBe(recipe);
    expect(sandboxImageContext(`${BASE}RUN true\n`, 'x86_64').recipe).not.toBe(
      recipe,
    );
    // Any one file's content or path moves it.
    const { files } = sandboxImageContext(BASE, 'x86_64');
    expect(recipeHash(files)).toBe(recipe);
    files.forEach((f, i) => {
      const changed = files.map((g, j) =>
        j === i ? { ...g, content: `${g.content}#\n` } : g,
      );
      expect(recipeHash(changed)).not.toBe(recipe);
      const moved = files.map((g, j) =>
        j === i ? { ...g, path: `${g.path}.moved` } : g,
      );
      expect(recipeHash(moved)).not.toBe(recipe);
    });
  });

  it('writes every file under the directory it is given', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentpicks-image-context-'));
    try {
      const context = sandboxImageContext(BASE, 'aarch64');
      writeSandboxImageContext(dir, context);
      for (const { path, content } of context.files)
        expect(readFileSync(join(dir, path), 'utf8')).toBe(content);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
