/**
 * ABOUTME: Covers Antigravity CLI self-run credentials, run-antigravity.sh launch behavior,
 * and exit/transcript settlement judgement.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { planAgent } from '../cli/agent-plan';
import { resolveCredentials } from '../cli/credentials';
import { chooseAgent } from '../cli/discover';
import { AgentEndpointError, MissingCredentialsError } from '../cli/errors';
import { fakeHost } from '../cli/fake-host';
import { tempDirFixture } from '../cli/test-utils/cli-harness';
import { RUN_ANTIGRAVITY_SH } from './antigravity';
import { judgeAgentExit } from './sandbox-run';

const KEY = 'AIza-customer-key-0000';
const plan = (env: Record<string, string>, model?: string) => {
  const io = fakeHost({ commands: { agy: '1.5.21\n' }, env });
  return { io, plan: planAgent(chooseAgent(io, { model })) };
};

describe('Antigravity CLI self-run', () => {
  const tmp = tempDirFixture('run-antigravity-');

  it('resolves GEMINI_API_KEY and optional GOOGLE_GEMINI_BASE_URL, refusing missing key or loopback endpoint', () => {
    const basic = plan({ GEMINI_API_KEY: KEY, HOME: '/home/me' });
    expect(resolveCredentials(basic.plan, basic.io)).toEqual({
      env: { GEMINI_API_KEY: KEY },
      files: [],
      endpoints: [],
      secrets: [KEY],
      summary: [
        'Passes GEMINI_API_KEY from your environment to Antigravity CLI, for each run only.',
      ],
    });

    const url = 'https://gemini.example.internal';
    const custom = plan({ GEMINI_API_KEY: KEY, GOOGLE_GEMINI_BASE_URL: url });
    expect(resolveCredentials(custom.plan, custom.io)).toMatchObject({
      env: { GEMINI_API_KEY: KEY, GOOGLE_GEMINI_BASE_URL: url },
      endpoints: [
        { name: 'GOOGLE_GEMINI_BASE_URL', url, source: 'your environment' },
      ],
      secrets: [KEY],
    });

    const missing = plan({});
    expect(() => resolveCredentials(missing.plan, missing.io)).toThrow(
      MissingCredentialsError,
    );
    const local = plan({
      GEMINI_API_KEY: KEY,
      GOOGLE_GEMINI_BASE_URL: 'http://localhost:8080',
    });
    expect(() => resolveCredentials(local.plan, local.io)).toThrow(
      AgentEndpointError,
    );
  });

  it('run-antigravity.sh launches agy headless with explicit or default model and requires GEMINI_API_KEY', () => {
    const dir = tmp.dir();
    writeFileSync(join(dir, 'run.sh'), RUN_ANTIGRAVITY_SH);
    writeFileSync(join(dir, 'prompt.txt'), 'Add a feature flag.');
    writeFileSync(
      join(dir, 'agy'),
      `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${dir}/argv"\nprintf 'GEMINI_API_KEY=%s\\nGOOGLE_GEMINI_BASE_URL=%s\\nAGY_CLI_DISABLE_AUTO_UPDATE=%s\\n' "$GEMINI_API_KEY" "\${GOOGLE_GEMINI_BASE_URL-unset}" "$AGY_CLI_DISABLE_AUTO_UPDATE" > "${dir}/env"\n`,
    );
    chmodSync(join(dir, 'agy'), 0o755);
    const run = (model: string, env: Record<string, string>) =>
      spawnSync(
        'bash',
        ['--norc', join(dir, 'run.sh'), model, join(dir, 'prompt.txt')],
        { env: { PATH: `${dir}:/usr/bin:/bin`, ...env }, encoding: 'utf8' },
      );

    expect(run('gemini-4-neon', { GEMINI_API_KEY: KEY }).status).toBe(0);
    expect(readFileSync(join(dir, 'argv'), 'utf8').split('\n')).toEqual([
      '-p',
      'Add a feature flag.',
      '--output-format',
      'stream-json',
      '--dangerously-skip-permissions',
      '--settings',
      '{"modelProvider":"gemini"}',
      '--model',
      'gemini-4-neon',
      '',
    ]);
    expect(readFileSync(join(dir, 'env'), 'utf8')).toBe(
      `GEMINI_API_KEY=${KEY}\nGOOGLE_GEMINI_BASE_URL=unset\nAGY_CLI_DISABLE_AUTO_UPDATE=1\n`,
    );

    expect(
      run('default', {
        GEMINI_API_KEY: KEY,
        GOOGLE_GEMINI_BASE_URL: 'https://gemini.example.internal',
      }).status,
    ).toBe(0);
    expect(readFileSync(join(dir, 'argv'), 'utf8')).not.toContain('--model');
    expect(readFileSync(join(dir, 'env'), 'utf8')).toContain(
      'GOOGLE_GEMINI_BASE_URL=https://gemini.example.internal\n',
    );

    const noKey = run('gemini-4-neon', {});
    expect(noKey.status).not.toBe(0);
    expect(noKey.stderr).toContain('GEMINI_API_KEY');
  });

  it('judges Antigravity zero exits from transcript settlement', () => {
    const meta = '{"exitCode":0,"wallSec":1}';
    const res = (v: Record<string, unknown>) =>
      `${JSON.stringify({ event: 'init' })}\n${JSON.stringify({ event: 'result', result: v })}\n`;
    expect(
      judgeAgentExit('antigravity', {
        'meta.json': meta,
        'transcript.jsonl': res({
          status: 'ERROR',
          error: 'API key not valid',
        }),
      }),
    ).toBe('Antigravity CLI stopped: ERROR: API key not valid');
    expect(
      judgeAgentExit('antigravity', {
        'meta.json': meta,
        'transcript.jsonl': `${JSON.stringify({ event: 'init' })}\n{"event":"res`,
      }),
    ).toBe('Antigravity CLI transcript did not settle');
    expect(
      judgeAgentExit('antigravity', {
        'meta.json': meta,
        'transcript.jsonl': res({ status: 'SUCCESS' }),
      }),
    ).toBeNull();
  });
});
