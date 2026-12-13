/** ABOUTME: Written-secret harvesting across dotenv, shell, YAML, JSON, Markdown, and source lines. */
import { describe, expect, it } from 'vitest';

import { writtenSecrets } from './written-secrets';

const SECRET = 'q8XvN2pLr7Tk4WbY9mZc3HdF6sJa1GeU';
const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEF';
const PEM_BODY = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';

describe('writtenSecrets', () => {
  it('finds secrets in dotenv, shell, YAML, JSON, and source, and ignores empty/placeholders/refs', () => {
    const found: [string, string[]][] = [
      [`AUTH_SECRET=${SECRET}`, [SECRET]],
      [`AUTH_SECRET=${LETTERS}`, [LETTERS]],
      [`export NEXTAUTH_SECRET=${SECRET}`, [SECRET]],
      [`AUTH_SECRET="${SECRET}"`, [SECRET]],
      [`AUTH_SECRET='${LETTERS}'`, [LETTERS]],
      ['TOKEN=SENTRY_AUTH_TOKEN_VALUE', ['SENTRY_AUTH_TOKEN_VALUE']],
      [`+API_KEY=${SECRET}`, [SECRET]],
      [`-STRIPE_SECRET_KEY=${SECRET}`, [SECRET]],
      [`API_TOKEN=${SECRET} npm run dev`, [SECRET]],
      [
        'AUTH_SECRET="ab\\"cd\\\\ef$ghijk"',
        ['ab"cd\\ef$ghijk', 'ab\\"cd\\\\ef$ghijk'],
      ],
      ['DB_PASSWORD=pa\\$\\$word12345', ['pa$$word12345', 'pa\\$\\$word12345']],
      [`apiKey: "${SECRET}"`, [SECRET]],
      [`signing_key = "${SECRET}"`, [SECRET]],
      [`{"clientKey": "${SECRET}"}`, [SECRET]],
      [`STRIPE_KEY=${SECRET}`, [SECRET]],
      [`  LICENSE_KEY: ${SECRET}`, [SECRET]],
      [`  POSTGRES_PASSWORD: ${SECRET}`, [SECRET]],
      [`  - api_key: "${SECRET}"`, [SECRET]],
      [`{"apiKey": "${SECRET}"}`, [SECRET]],
      [`const client = new Client({ token: '${SECRET}' });`, [SECRET]],
      [`client = Client(api_key="${SECRET}")`, [SECRET]],
      [`const apiKey = "QwErTyUiOpAsDfGhJk";`, ['QwErTyUiOpAsDfGhJk']],
      [`  client_secret: ${LETTERS}`, [LETTERS]],
      [`const secret = "${SECRET}\\"q";`, [`${SECRET}"q`, `${SECRET}\\"q`]],
      [
        'SENTRY_DSN=https://0a1b2c3d4e5f6a7b8c9d@o4505.ingest.sentry.io/45071',
        ['0a1b2c3d4e5f6a7b8c9d'],
      ],
      [`AUTH_SECRET=${SECRET}\r\nPORT=3000\r\n`, [SECRET]],
      [`  POSTGRES_PASSWORD: ${LETTERS}\r\n`, [LETTERS]],
      [`echo "AUTH_SECRET=${LETTERS}" >> .env.local`, [LETTERS]],
      [`docker run -e DB_PASSWORD='${SECRET}' postgres`, [SECRET]],
    ];
    for (const [text, values] of found)
      expect(writtenSecrets([text]), text).toEqual(values);

    const ignored = [
      'SENTRY_DSN= .venv/bin/python manage.py runserver',
      'SENTRY_DSN= ".venv/bin/python"',
      'SENTRY_AUTH_TOKEN=',
      'API_KEY=abc123',
      'STRIPE_SECRET_KEY=sk_test_your_key_here',
      'DB_PASSWORD=changeme-changeme',
      'AUTH_SECRET=${AUTH_SECRET_FROM_VAULT}',
      'AUTH_SECRET=$(openssl rand -base64 32)',
      `NEXTAUTH_URL=${SECRET}`,
    ];
    for (const text of ignored)
      expect(writtenSecrets([text]), text).toEqual([]);
  });

  it('handles dotenv spacing, multiline PEM/dotenv values, Markdown quotes, and JSONL decoding', () => {
    const spaced = `AUTH_SECRET = ${SECRET}`;
    expect(
      writtenSecrets([
        JSON.stringify({
          type: 'tool_use',
          name: 'Write',
          input: { file_path: '/work/app/.env.local', content: `${spaced}\n` },
        }),
      ]),
    ).toEqual([SECRET]);
    expect(
      writtenSecrets([
        JSON.stringify({
          type: 'tool_use',
          name: 'Edit',
          input: {
            file_path: '/work/app/.env',
            old_string: 'AUTH_SECRET=',
            new_string: `AUTH_SECRET= ${LETTERS} # generated\n`,
          },
        }),
      ]),
    ).toEqual([LETTERS]);
    expect(
      writtenSecrets([
        [
          'diff --git a/.env.local b/.env.local',
          '--- /dev/null',
          '+++ b/.env.local',
          `+${spaced}`,
          'diff --git a/app/config.py b/app/config.py',
          '+++ b/app/config.py',
          `+AUTH_TOKEN = ${LETTERS}`,
        ].join('\n'),
      ]),
    ).toEqual([SECRET]);
    expect(
      writtenSecrets([
        JSON.stringify({
          type: 'tool_use',
          name: 'Bash',
          input: { command: `AUTH_SECRET= ${SECRET} npm run dev` },
        }),
        JSON.stringify({ file_path: '/work/app/README.md', content: spaced }),
      ]),
    ).toEqual([]);

    expect(
      writtenSecrets([
        `PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\\n${PEM_BODY}\\n-----END PRIVATE KEY-----\\n"`,
      ]),
    ).toEqual([PEM_BODY]);
    expect(
      writtenSecrets([
        'PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----',
        `  private_key: "${PEM_BODY}`,
      ]),
    ).toEqual([]);

    const pemEnv = `PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n${SECRET}\n-----END PRIVATE KEY-----"\nNEXT_PUBLIC_URL=https://app.example.dev\n`;
    expect(
      writtenSecrets([
        JSON.stringify({ file_path: '/work/app/.env.local', content: pemEnv }),
      ]),
    ).toEqual([PEM_BODY, SECRET]);
    expect(
      writtenSecrets([
        `+++ b/.env.local\n${pemEnv
          .split('\n')
          .map((l) => `+${l}`)
          .join('\n')}`,
      ]),
    ).toEqual([PEM_BODY, SECRET]);

    const hex = 'a3f9c81d27e64b05f19e3d8c7a2b6e40';
    expect(
      writtenSecrets([
        JSON.stringify({
          type: 'agent_message',
          text: `Add this to .env.local:\n\n> AUTH_SECRET=${hex}\n`,
        }),
        `> > API_TOKEN="${SECRET}"`,
      ]),
    ).toEqual([hex, SECRET]);

    expect(
      writtenSecrets([
        [
          JSON.stringify({ content: `AUTH_SECRET=${LETTERS}\nOTHER=1` }),
          JSON.stringify({ env: { CLIENT_SECRET: SECRET } }),
        ].join('\n'),
      ]),
    ).toEqual([LETTERS, SECRET]);
  });
});
