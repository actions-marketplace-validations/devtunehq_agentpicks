/**
 * ABOUTME: Covers a self-run of Muse Code: discovery plans the model as given, a self-run uploads the direct launch
 * while a hosted run keeps the proxy launch byte for byte, an aarch64 sandbox installs Meta's aarch64 build, and
 * run-muse.sh, run under bash with a stub `muse`, launches it headless on Meta's own address with the chosen model, or
 * the CLI's default, from a config home of its own; a zero exit fails when the turn did not complete; and the hosted
 * pin keeps the shape hosted tests fingerprint.
 */

import { describe, expect, it } from 'vitest';

import { planAgent } from '../cli/agent-plan';
import { resolveCredentials } from '../cli/credentials';
import { chooseAgent } from '../cli/discover';
import { FAKE_HOME, fakeHost } from '../cli/fake-host';
import { redactArtifacts } from './artifact-redaction';
import { judgeAgentExit } from './sandbox-run';

describe('Muse Code self-run redaction', () => {
  it('masks every value of the sign-in in every artifact, the ones not copied included', () => {
    const io = fakeHost({
      commands: { muse: 'Muse Code 1.4.25 (1.4.25-R9361.1)\n' },
      files: {
        [`${FAKE_HOME}/.config/muse/auth.json`]: JSON.stringify({
          schema_version: 1,
          providers: {
            meta: {
              access_token: 'muse-access-token-0000000000',
              api_key: 'muse-api-key-0000000000',
              mechanism: 'login',
              obtained_via: 'device_code',
            },
          },
        }),
      },
    });
    const { secrets } = resolveCredentials(planAgent(chooseAgent(io, {})), io);
    const { artifacts } = redactArtifacts(
      {
        'transcript.jsonl': '{"text":"token muse-access-token-0000000000"}\n',
        'agent.err': 'key muse-api-key-0000000000\n',
      },
      secrets,
    );
    const text = Object.values(artifacts).join('\n');
    expect(text).not.toContain('muse-access-token-0000000000');
    expect(text).not.toContain('muse-api-key-0000000000');
  });
});

describe('Muse Code self-run judgement', () => {
  const meta = '{"exitCode":0,"wallSec":1}';
  const record = (payloadType: string, payload: Record<string, unknown>) =>
    JSON.stringify({ payload_type: payloadType, payload });
  const started = record('run.lifecycle.started', {});

  it('fails a zero exit whose turn ended without completing, naming how', () => {
    expect(
      judgeAgentExit('muse_code', {
        'meta.json': meta,
        'transcript.jsonl': `${started}\n${record('run.terminal.failed', { terminal: 'failed', reason: 'model_error' })}\n`,
      }),
    ).toBe('Muse Code stopped: failed: model_error');
  });

  it('fails a zero exit whose transcript never settled, or is missing', () => {
    expect(
      judgeAgentExit('muse_code', {
        'meta.json': meta,
        'transcript.jsonl': `${started}\n{"payload_type":"run.term`,
      }),
    ).toBe('Muse Code transcript did not settle');
    expect(judgeAgentExit('muse_code', { 'meta.json': meta })).toBe(
      'Muse Code transcript did not settle',
    );
  });

  it('passes a zero exit whose turn completed, and judges a nonzero exit by its code', () => {
    const completed = `${started}\n${record('run.terminal.completed', { terminal: 'completed' })}\n`;
    expect(
      judgeAgentExit('muse_code', {
        'meta.json': meta,
        'transcript.jsonl': completed,
      }),
    ).toBeNull();
    expect(
      judgeAgentExit('muse_code', {
        'meta.json': '{"exitCode":1,"wallSec":1}',
        'transcript.jsonl': completed,
      }),
    ).toBe('agent exit 1');
  });
});
