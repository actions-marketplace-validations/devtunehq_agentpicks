/**
 * ABOUTME: Covers `agent-locks:refresh` (agent-locks-refresh.mts) on a temp copy of the real agent tools recipe:
 * the two agent pins move to npm's latest and nothing else changes, and it refuses, writing nothing, a non-version
 * answer, a failed npm call and a file that pins a package other than once; a file already at the latest is left
 * unwritten, with no step to regenerate the lock.
 */
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { tempDirFixture } from '../cli/test-utils/cli-harness';
import { main, readPins, refreshPins } from './agent-locks-refresh.mjs';

const tmp = tempDirFixture('agentpicks-agent-locks-');
const RECIPE = readFileSync(
  new URL('../assets/static-scripts.ts', import.meta.url),
  'utf8',
);
// Versions no release pins, so the tests hold whatever the recipe pins today.
const LATEST = {
  '@anthropic-ai/claude-code': '9.0.1',
  '@openai/codex': '9.0.2',
};

describe('agent-locks:refresh', () => {
  it('rewrites the agent pins in a copy of the recipe to the latest versions, and only them', () => {
    const copy = join(tmp.dir(), 'static-scripts.ts');
    writeFileSync(copy, RECIPE);
    const before = readPins(RECIPE);
    const refreshed = refreshPins(
      readFileSync(copy, 'utf8'),
      (pkg) => LATEST[pkg],
    );
    writeFileSync(copy, refreshed.source);

    const after = readFileSync(copy, 'utf8');
    expect(readPins(after)).toEqual(LATEST);
    expect(refreshed.changes).toEqual([
      {
        pkg: '@anthropic-ai/claude-code',
        from: before['@anthropic-ai/claude-code'],
        to: '9.0.1',
      },
      { pkg: '@openai/codex', from: before['@openai/codex'], to: '9.0.2' },
    ]);
    const changed = after
      .split('\n')
      .filter((line, i) => line !== RECIPE.split('\n')[i]);
    expect(changed).toEqual([
      '    "@anthropic-ai/claude-code": "9.0.1",',
      '    "@openai/codex": "9.0.2",',
    ]);
    // pnpm is pinned in the same recipe and stays as it was.
    expect(after).toContain('"pnpm": "10.34.6"');
  });

  it('refuses before rewriting anything when npm fails, answers with no release version, or a pin is missing or repeated', () => {
    for (const answer of ['', '2.2.0-beta.1', 'npm ERR! 404'])
      expect(() =>
        refreshPins(RECIPE, (pkg) =>
          pkg === '@openai/codex' ? answer : LATEST[pkg],
        ),
      ).toThrow(/isn't a release version; nothing written/);
    expect(() =>
      refreshPins(RECIPE, () => {
        throw new Error('Command failed: npm view @openai/codex@latest');
      }),
    ).toThrow('Command failed');
    const pin = '"@openai/codex": ';
    expect(() =>
      refreshPins(
        RECIPE.replace(pin, '"@openai/codex-cli": '),
        (pkg) => LATEST[pkg],
      ),
    ).toThrow('Expected one pin of @openai/codex, found 0; nothing written.');
    expect(() =>
      refreshPins(`${RECIPE}\n${pin}"0.1.0"`, (pkg) => LATEST[pkg]),
    ).toThrow('Expected one pin of @openai/codex, found 2; nothing written.');
  });

  it('leaves a file whose pins are all the latest unwritten, and names no lock to regenerate', () => {
    const copy = join(tmp.dir(), 'static-scripts.ts');
    writeFileSync(copy, refreshPins(RECIPE, (pkg) => LATEST[pkg]).source);
    // Read-only, so any write would throw.
    chmodSync(copy, 0o444);
    expect(main(['--', '--file', copy], (pkg) => LATEST[pkg])).toEqual([
      '@anthropic-ai/claude-code: 9.0.1, already the latest',
      '@openai/codex: 9.0.2, already the latest',
      `${copy} is already up to date.`,
    ]);

    const stale = join(tmp.dir(), 'stale.ts');
    writeFileSync(stale, RECIPE);
    expect(main(['--file', stale], (pkg) => LATEST[pkg]).at(-1)).toMatch(
      /^Updated .*stale\.ts\. Regenerate the agent-tools lock next: /,
    );
    expect(readPins(readFileSync(stale, 'utf8'))).toEqual(LATEST);
  });
});
