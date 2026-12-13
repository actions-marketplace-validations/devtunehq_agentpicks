/**
 * ABOUTME: Covers `readRepository`, `sanitizeRemoteUrl`, `isHostAndPath`, `checkHashedRequirements`,
 * `detectInstall`, and `checkGemfilePlatforms` against real temp git repos, including hostile git
 * config/hooks/filters, partial clones, git-replace, submodules, and lockfile validation.
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isHostAndPath } from '../bundle/schema';
import { parsePackedEntries } from '../locks/locked-files';
import {
  GemfilePlatformsError,
  MissingObjectsError,
  SubmodulesError,
  UnhashedRequirementsError,
  UnknownCommitError,
  UnsupportedGitError,
  UnsupportedPackageManagerError,
} from './errors';
import {
  checkGemfilePlatforms,
  checkHashedRequirements,
  detectInstall,
  hostGitEnv,
  readRepository,
  sanitizeRemoteUrl,
} from './repository';
import { hex64, tempDirFixture } from './test-utils/cli-harness';

const [gitMajor = 0, gitMinor = 0] = (
  /(\d+)\.(\d+)/.exec(
    spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout,
  ) ?? []
)
  .slice(1)
  .map(Number);
const PARTIAL_CLONE_REFUSAL =
  gitMajor > 2 || (gitMajor === 2 && gitMinor >= 45)
    ? MissingObjectsError
    : UnsupportedGitError;

const tmp = tempDirFixture('agentpicks-repo-');
beforeEach(() => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
});
afterEach(() => vi.unstubAllEnvs());

function gitAt(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Dev',
      GIT_AUTHOR_EMAIL: 'dev@example.com',
      GIT_COMMITTER_NAME: 'Dev',
      GIT_COMMITTER_EMAIL: 'dev@example.com',
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function committedRepo(cwd = tmp.dir()): string {
  gitAt(cwd, 'init', '-q', '-b', 'main');
  const write = (rel: string, text: string) => {
    mkdirSync(join(cwd, rel, '..'), { recursive: true });
    writeFileSync(join(cwd, rel), text);
  };
  write('package.json', '{"name":"app","private":true}\n');
  write('package-lock.json', '{"lockfileVersion":3}\n');
  write('.gitignore', 'node_modules/\n.env\n');
  write('src/index.js', 'console.log("hi")\n');
  gitAt(cwd, 'add', '-A');
  gitAt(cwd, 'commit', '-qm', 'first');
  return gitAt(cwd, 'rev-parse', 'HEAD');
}

describe('readRepository', () => {
  it('reads committed HEAD ignoring dirty/staged/untracked/ignored files, carries executables/symlinks, strips remote creds, and rejects bad refs/submodules/unhashed reqs', () => {
    const head = committedRepo();
    tmp.write('node_modules/x/index.js', 'ignored');
    tmp.write('.env', 'SECRET=1');
    tmp.write('src/index.js', 'changed\n');
    tmp.write('README.md', 'staged\n');
    gitAt(tmp.dir(), 'add', 'README.md');
    tmp.write('notes/draft.md', 'untracked\n');

    const repo = readRepository(tmp.path('src'));
    expect(repo.commit).toBe(head);
    expect(repo.install).toEqual({ node: 'npm', python: null, ruby: null });
    const entries = parsePackedEntries(repo.packed);
    expect(entries.map((e) => e.path).sort()).toEqual([
      '.gitignore',
      'package-lock.json',
      'package.json',
      'src/index.js',
    ]);
    expect(entries.find((e) => e.path === 'src/index.js')).toMatchObject({
      text: 'console.log("hi")\n',
    });

    // Dash-prefixed ref refused
    expect(() => readRepository(tmp.dir(), '--output=x')).toThrow(
      UnknownCommitError,
    );

    // Executables, symlinks, and sanitized origin remote
    tmp.write('bin/run.sh', '#!/bin/sh\n');
    chmodSync(tmp.path('bin/run.sh'), 0o755);
    symlinkSync('src/index.js', tmp.path('main.js'));
    gitAt(tmp.dir(), 'add', '-A');
    gitAt(tmp.dir(), 'commit', '-qm', 'more');
    gitAt(
      tmp.dir(),
      'remote',
      'add',
      'origin',
      'https::https://ben:ghp_secrettoken123@github.com/acme/app.git?x=1',
    );
    const more = readRepository(tmp.dir());
    expect(more.remoteUrl).toBe('https://github.com/acme/app.git');
    const moreEntries = parsePackedEntries(more.packed);
    expect(moreEntries.find((e) => e.path === 'bin/run.sh')).toMatchObject({
      kind: 'file',
      executable: true,
    });
    expect(moreEntries.find((e) => e.path === 'main.js')).toEqual({
      path: 'main.js',
      kind: 'link',
      target: 'src/index.js',
    });
    expect(moreEntries.some((e) => e.path.startsWith('.git/'))).toBe(false);

    // Unhashed requirements.txt & submodules refused
    tmp.write('requirements.txt', 'fastapi==0.115.0\n');
    gitAt(tmp.dir(), 'add', '-A');
    gitAt(tmp.dir(), 'commit', '-qm', 'python');
    expect(() => readRepository(tmp.dir())).toThrow(UnhashedRequirementsError);

    gitAt(
      tmp.dir(),
      'update-index',
      '--add',
      '--cacheinfo',
      `160000,${'1'.repeat(40)},vendor/lib`,
    );
    gitAt(tmp.dir(), 'commit', '-qm', 'submodule');
    expect(() => readRepository(tmp.dir())).toThrow(SubmodulesError);
    expect(() => readRepository(tmp.dir(), 'main')).toThrow(/vendor\/lib/);
  });

  it('refuses symlinked requirements.txt and Gemfile.lock, and ignores core.worktree / GIT_* env overrides', () => {
    for (const name of ['requirements.txt', 'Gemfile.lock']) {
      const sub = mkdtempSync(join(tmpdir(), 'agentpicks-sym-'));
      try {
        gitAt(sub, 'init', '-q', '-b', 'main');
        writeFileSync(
          join(sub, name === 'Gemfile.lock' ? 'Gemfile' : 'app.py'),
          'x\n',
        );
        mkdirSync(join(sub, 'locks'));
        writeFileSync(join(sub, 'locks/real'), 'x\n');
        symlinkSync('locks/real', join(sub, name));
        gitAt(sub, 'add', '-A');
        gitAt(sub, 'commit', '-qm', 'linked');
        expect(() => readRepository(sub)).toThrow(
          new RegExp(`${name.replace('.', '\\.')} is a symlink`),
        );
      } finally {
        rmSync(sub, { recursive: true, force: true });
      }
    }

    // Ignores core.worktree and GIT_DIR/GIT_WORK_TREE/GIT_CONFIG env vars
    const other = mkdtempSync(join(tmpdir(), 'agentpicks-other-'));
    try {
      committedRepo(other);
      writeFileSync(join(other, 'other.txt'), 'other\n');
      gitAt(other, 'add', '-A');
      gitAt(other, 'commit', '-qm', 'other');
      gitAt(
        other,
        'remote',
        'add',
        'origin',
        'https://other.example/other.git',
      );
      const head = committedRepo();
      gitAt(tmp.dir(), 'config', 'core.worktree', other);
      vi.stubEnv('GIT_DIR', join(other, '.git'));
      vi.stubEnv('GIT_WORK_TREE', other);
      vi.stubEnv('GIT_INDEX_FILE', join(other, '.git/index'));
      vi.stubEnv('GIT_OBJECT_DIRECTORY', join(other, '.git/objects'));

      for (const ref of [undefined, 'HEAD']) {
        const repo = readRepository(tmp.dir(), ref);
        expect(repo.commit).toBe(head);
        expect(repo.gitDir).toBe(tmp.path('.git'));
        expect(repo.remoteUrl).toBeNull();
        expect(
          parsePackedEntries(repo.packed).map((e) => e.path),
        ).not.toContain('other.txt');
      }
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('neutralises hostile hooks/filters/fsmonitor, partial clones, ssh transports, and git-replace', () => {
    const outside = mkdtempSync(join(tmpdir(), 'agentpicks-hostile-'));
    try {
      const trap = (name: string) => {
        const p = join(outside, `${name}.sh`);
        writeFileSync(p, `#!/bin/sh\ntouch '${join(outside, name)}'\nexit 1\n`);
        chmodSync(p, 0o755);
        return p;
      };
      const sprung = () =>
        readdirSync(outside).filter(
          (f) => !f.endsWith('.sh') && !['src', 'hooks', 'partial'].includes(f),
        );

      // git-replace ignored (before adding hostile hooks to tmp.dir())
      const head = committedRepo();
      gitAt(tmp.dir(), 'checkout', '-q', '-b', 'other');
      tmp.write('src/index.js', 'replacement\n');
      gitAt(tmp.dir(), 'commit', '-qam', 'replacement');
      const rep = gitAt(tmp.dir(), 'rev-parse', 'HEAD');
      gitAt(tmp.dir(), 'checkout', '-q', 'main');
      gitAt(tmp.dir(), 'replace', head, rep);
      expect(
        parsePackedEntries(readRepository(tmp.dir(), head).packed).find(
          (e) => e.path === 'src/index.js',
        ),
      ).toMatchObject({ text: 'console.log("hi")\n' });

      // Hostile fsmonitor, clean/process filters, and hooks
      tmp.write(
        '.gitattributes',
        '*.js filter=clean-trap\n*.json filter=process-trap\n',
      );
      gitAt(tmp.dir(), 'add', '-A');
      gitAt(tmp.dir(), 'commit', '-qm', 'attrs');
      gitAt(tmp.dir(), 'config', 'core.fsmonitor', trap('fsmonitor'));
      gitAt(
        tmp.dir(),
        'config',
        'filter.clean-trap.clean',
        `${trap('clean')}; cat`,
      );
      gitAt(
        tmp.dir(),
        'config',
        'filter.process-trap.process',
        trap('process'),
      );
      mkdirSync(join(outside, 'hooks'));
      copyFileSync(trap('hook'), join(outside, 'hooks/post-index-change'));
      chmodSync(join(outside, 'hooks/post-index-change'), 0o755);
      gitAt(tmp.dir(), 'config', 'core.hooksPath', join(outside, 'hooks'));
      const old = new Date('2001-01-01');
      for (const f of ['src/index.js', 'package.json'])
        utimesSync(tmp.path(f), old, old);

      expect(readRepository(tmp.dir()).commit).toBe(
        gitAt(tmp.dir(), 'rev-parse', 'HEAD'),
      );
      expect(sprung()).toEqual([]);

      // Partial clone never lazy-fetches or runs sshCommand
      const src = join(outside, 'src');
      const partial = join(outside, 'partial');
      mkdirSync(src);
      mkdirSync(partial);
      committedRepo(src);
      gitAt(src, 'config', 'uploadpack.allowFilter', 'true');
      gitAt(
        partial,
        'clone',
        '-q',
        '--filter=blob:none',
        '--no-checkout',
        `file://${src}`,
        '.',
      );
      gitAt(
        partial,
        'remote',
        'set-url',
        'origin',
        'ssh://example.invalid/app.git',
      );
      gitAt(partial, 'config', 'protocol.ssh.allow', 'always');
      gitAt(partial, 'config', 'core.sshCommand', trap('ssh'));

      expect(() => readRepository(partial, 'main')).toThrow(
        PARTIAL_CLONE_REFUSAL,
      );
      expect(() => readRepository(partial)).toThrow(PARTIAL_CLONE_REFUSAL);
      expect(sprung()).toEqual([]);

      const { GIT_NO_LAZY_FETCH: _ignored, ...env } = hostGitEnv();
      const r = spawnSync(
        'git',
        [
          '--git-dir',
          join(partial, '.git'),
          'cat-file',
          '-p',
          'main:package.json',
        ],
        { env, encoding: 'utf8' },
      );
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("transport 'ssh' not allowed");
      expect(sprung()).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('sanitizeRemoteUrl, requirements, detectInstall, and checkGemfilePlatforms', () => {
  it('sanitises remote URLs and rejects local paths, commands, and credential leaks', () => {
    for (const [url, expected] of [
      [
        'https://user:ghp_token123@github.com/acme/app.git',
        'https://github.com/acme/app.git',
      ],
      [
        'https://token@gitlab.com:8443/acme/app.git',
        'https://gitlab.com:8443/acme/app.git',
      ],
      [
        'https://github.com/acme/app.git?private_token=abc#frag',
        'https://github.com/acme/app.git',
      ],
      ['HTTPS://github.com/acme/app.git', 'https://github.com/acme/app.git'],
      ['ssh://git@github.com/acme/app.git', 'ssh://github.com/acme/app.git'],
      ['git@github.com:acme/app.git', 'github.com:acme/app.git'],
      ['user:pass@host.example:acme/app.git', 'host.example:acme/app.git'],
      [
        'https::https://user:SECRET@host.example/repo',
        'https://host.example/repo',
      ],
      [
        'persistent-https::https://user:SECRET@host.example/repo?t=1',
        'https://host.example/repo',
      ],
    ] as const) {
      expect(sanitizeRemoteUrl(url)).toBe(expected);
      expect(isHostAndPath(expected)).toBe(true);
    }
    for (const bad of [
      '/srv/git/app.git',
      './app',
      'C:/repos/app',
      'file:///srv/git/app.git',
      "ext::ssh -i key host.example %S 'app'",
      'https://user:pa/ss@host.example/app',
      'user:pa/ss@host.example:app',
      'https://user:pa\\ss@host.example/app',
      'https://ho st/app',
      'https://[::1]/app',
      'https://host.example/a::b',
      'host.example:a::b',
      '',
    ])
      expect(sanitizeRemoteUrl(bad), bad).toBeNull();

    for (const bad of [
      'https://user@host.example/app',
      'https://user:tok@host.example/app',
      'user@host.example:app',
      'https://host.example/app?token=1',
      'https://host.example/app#x',
      'https::https://host.example/app',
    ])
      expect(isHostAndPath(bad), bad).toBe(false);
  });

  it('validates hashed requirements.txt, detectInstall lockfiles, and Gemfile.lock platforms', () => {
    const H = `--hash=sha256:${hex64('a')}`;
    expect(() =>
      checkHashedRequirements(
        `# gen\nfastapi==0.115.0 \\\n  ${H} \\\n  --hash=sha256:${hex64('b')}\nuvicorn[standard]==0.30.1 ; python_version >= "3.9" ${H}\n`,
      ),
    ).not.toThrow();
    for (const line of [
      'fastapi==0.115.0',
      `fastapi>=0.115 ${H}`,
      `fastapi==0.* ${H}`,
      '-r other.txt',
      `-e . ${H}`,
      '--index-url https://pypi.example/simple',
      `app @ https://example.com/app.whl ${H}`,
    ])
      expect(() => checkHashedRequirements(`${line}\n`), line).toThrow(
        UnhashedRequirementsError,
      );

    for (const [paths, expected] of [
      [['README.md'], { node: null, python: null, ruby: null }],
      [
        ['package.json', 'package-lock.json'],
        { node: 'npm', python: null, ruby: null },
      ],
      [
        ['package.json', 'pnpm-lock.yaml'],
        { node: 'pnpm', python: null, ruby: null },
      ],
      [
        ['package.json', 'yarn.lock'],
        { node: 'yarn', python: null, ruby: null },
      ],
      [['pyproject.toml', 'uv.lock'], { node: null, python: 'uv', ruby: null }],
      [['requirements.txt'], { node: null, python: 'pip', ruby: null }],
      [
        ['Gemfile', 'Gemfile.lock'],
        { node: null, python: null, ruby: 'bundler' },
      ],
      [
        ['package.json', 'pnpm-lock.yaml', 'requirements.txt', 'web/go.mod'],
        { node: 'pnpm', python: 'pip', ruby: null },
      ],
    ] as const)
      expect(detectInstall([...paths])).toEqual(expected);

    for (const [paths, re] of [
      [['package.json', 'bun.lock'], /uses Bun/],
      [['pyproject.toml', 'poetry.lock'], /uses Poetry/],
      [['go.mod'], /uses Go modules/],
      [['Cargo.toml', 'Cargo.lock'], /uses Cargo/],
      [['package.json'], /Commit its lockfile/],
      [['pyproject.toml'], /no uv\.lock or requirements\.txt/],
      [['Gemfile'], /no Gemfile\.lock/],
      [
        ['package.json', 'package-lock.json', 'yarn.lock'],
        /several Node lockfiles/,
      ],
    ] as const) {
      expect(() => detectInstall([...paths])).toThrow(
        UnsupportedPackageManagerError,
      );
      expect(() => detectInstall([...paths])).toThrow(re);
    }

    const lock = (platforms: string[]) =>
      `GEM\n  remote: https://rubygems.org/\n\nPLATFORMS\n${platforms.map((p) => `  ${p}\n`).join('')}\nDEPENDENCIES\n  nokogiri\n`;
    for (const p of [
      ['arm64-darwin-23', 'x86_64-linux'],
      ['ruby'],
      ['x86_64-linux-gnu'],
    ])
      expect(() => checkGemfilePlatforms(lock(p))).not.toThrow();
    expect(() =>
      checkGemfilePlatforms(lock(['x86_64-linux']).replace(/\n/g, '\r\n')),
    ).not.toThrow();
    expect(() => checkGemfilePlatforms(lock(['arm64-darwin-23']))).toThrow(
      GemfilePlatformsError,
    );
  });
});
