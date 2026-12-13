/**
 * ABOUTME: Holds the CLI's artifact redaction to its structural invariant: every JSONL line that
 * parses before masking still parses after, with the same keys, and enforces the written-secrets limit.
 */
import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  redactArtifacts,
  WRITTEN_SECRETS_LIMIT,
  WrittenSecretsLimitError,
} from './artifact-redaction';

function jsonShapes(text: string): Map<number, string> {
  const shape = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(shape)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v).map(([k, item]) => [k, shape(item)]),
          )
        : typeof v;
  const shapes = new Map<number, string>();
  text.split('\n').forEach((line, i) => {
    try {
      shapes.set(i, JSON.stringify(shape(JSON.parse(line))));
    } catch {
      // non-JSON line
    }
  });
  return shapes;
}

const NEXT_ENV_DOCS =
  '> # .env\n>\n> # you can write with line breaks\n> PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n> ...\n> Kh9NV...\n> ...\n> -----END DSA PRIVATE KEY-----"\n>\n> # or with `\\n` inside double quotes\n> PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\\nKh9NV...\\n-----END DSA PRIVATE KEY-----\\n"';

describe('redactArtifacts', () => {
  it('keeps JSONL whole across mismatched BEGIN/END keys, full PEM blocks, and truncated PEM keys', () => {
    const transcript = [
      ...Array.from({ length: 9 }, (_, i) =>
        JSON.stringify({
          type: 'item.completed',
          item: { id: `item_${i}`, type: 'agent_message', text: `step ${i}` },
        }),
      ),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_9',
          type: 'command_execution',
          command:
            'curl -s https://nextjs.org/docs/app/guides/environment-variables',
          aggregated_output: NEXT_ENV_DOCS,
          exit_code: 0,
        },
      }),
      ...Array.from({ length: 16 }, (_, i) =>
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: 1000 + i, output_tokens: 50 },
        }),
      ),
    ].join('\n');
    const maskedDoc = redactArtifacts({ 'transcript.jsonl': transcript }, [])
      .artifacts['transcript.jsonl']!;
    expect(jsonShapes(maskedDoc)).toEqual(jsonShapes(transcript));
    expect(jsonShapes(transcript).size).toBe(26);
    expect(maskedDoc.split('\n').slice(10)).toEqual(
      transcript.split('\n').slice(10),
    );

    const diff =
      '+-----BEGIN PRIVATE KEY-----\n+MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n+-----END PRIVATE KEY-----\n+const kept = true;';
    expect(
      redactArtifacts({ 'diff.patch': diff }, []).artifacts[
        'diff.patch'
      ]!.split('\n'),
    ).toEqual([
      '+[redacted]',
      '[redacted]',
      '[redacted]',
      '+const kept = true;',
    ]);

    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const head = privateKey.split('\n').slice(0, 20);
    const leaked = (t: string) => head.slice(1).filter((l) => t.includes(l));

    const headTranscript = [
      JSON.stringify({ type: 'item.started', item: { id: 'item_1' } }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_1',
          type: 'command_execution',
          command: 'head -n 20 signing-key.pem',
          aggregated_output: `${head.join('\n')}\n`,
          exit_code: 0,
        },
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 9 } }),
    ].join('\n');
    const maskedHead = redactArtifacts(
      { 'transcript.jsonl': headTranscript },
      [],
    ).artifacts['transcript.jsonl']!;
    expect(leaked(maskedHead)).toEqual([]);
    expect(jsonShapes(maskedHead)).toEqual(jsonShapes(headTranscript));
    const [first, record, last] = maskedHead.split('\n');
    expect(first).toBe(headTranscript.split('\n')[0]);
    expect(JSON.parse(record!).item.command).toBe('head -n 20 signing-key.pem');
    expect(last).toBe(headTranscript.split('\n')[2]);

    const errText = [
      '$ head -n 20 signing-key.pem',
      ...head,
      '',
      '$ echo done',
      'done',
    ].join('\n');
    const maskedErr = redactArtifacts({ 'agent.err': errText }, []).artifacts[
      'agent.err'
    ]!;
    expect(leaked(maskedErr)).toEqual([]);
    expect(maskedErr.split('\n')).toEqual([
      '$ head -n 20 signing-key.pem',
      ...head.map(() => '[redacted]'),
      '',
      '$ echo done',
      'done',
    ]);
  });

  it('masks secrets used as JSON keys and enforces WRITTEN_SECRETS_LIMIT', () => {
    const credential = 'sk-ant-api03-realcredential-0123456789';
    const secret = 'q8XvN2pLr7Tk4WbY9mZc3HdF6sJa1GeU';
    expect(
      redactArtifacts(
        {
          'diff.patch': `+++ b/.env.local\n+AUTH_SECRET=${secret}\n`,
          'transcript.jsonl': JSON.stringify({ [secret]: { ok: true } }),
        },
        [credential],
      ).artifacts['transcript.jsonl'],
    ).toBe('{"[redacted]":{"ok":true}}');

    const line = (key: string) =>
      JSON.stringify({
        type: 'tool_result',
        content: JSON.stringify({ [key]: 1 }),
      });
    expect(
      redactArtifacts({ 'transcript.jsonl': line(credential) }, [credential])
        .artifacts['transcript.jsonl'],
    ).toBe(line('[redacted]'));

    const envFile = (n: number) =>
      `+++ b/.env\n${Array.from({ length: n }, (_, i) => `+API_KEY_${i}=${i.toString(36).padStart(4, '0')}x8XvN2pLr7Tk4WbY9mZc\n`).join('')}`;
    expect(
      redactArtifacts(
        { 'diff.patch': envFile(WRITTEN_SECRETS_LIMIT) },
        [],
      ).artifacts['diff.patch']!.match(/=\[redacted\]/g),
    ).toHaveLength(WRITTEN_SECRETS_LIMIT);
    expect(() =>
      redactArtifacts({ 'diff.patch': envFile(WRITTEN_SECRETS_LIMIT + 1) }, []),
    ).toThrow(WrittenSecretsLimitError);
  });
});
