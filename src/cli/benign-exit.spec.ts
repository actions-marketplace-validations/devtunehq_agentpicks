/**
 * ABOUTME: Specs for `benignExit`'s self-kill reading: real Claude Code commands whose `pkill -f` killed their own shell
 * mid-script, and near misses that stay failures.
 */
import { describe, expect, it } from 'vitest';

import { benignExit } from './benign-exit';

/** The exit 144 commands of three Claude Code runs, as their transcripts hold them, with DSN keys redacted. */
const SELF_KILLS: [run: string, command: string][] = [
  [
    '42594771',
    "cd /tmp && cat > fake-ingest.js <<'EOF'\nrequire('http').createServer((q,r)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{console.log('INGEST',q.url,b.includes('Debug error')?'HAS_DEBUG_ERROR':'', b.slice(0,80).replace(/\\n/g,' '));r.end('{}')})}).listen(9999);\nEOF\nnode fake-ingest.js > ingest.log 2>&1 & \ncd /work/app && SENTRY_DSN=http://[redacted]@localhost:9999/1 SENTRY_BROWSER_DSN=https://[redacted]@o1.ingest.sentry.io/2 PORT=3456 node --env-file-if-exists=.env bin/www > /tmp/app.log 2>&1 &\nsleep 2\ncurl -s -o /dev/null -w \"debug-error %{http_code}\\n\" localhost:3456/debug-error\ncurl -s -o /dev/null -w \"missing %{http_code}\\n\" localhost:3456/nope\ncurl -s localhost:3456/ | grep -A3 sentry-cdn\nsleep 3; cat /tmp/ingest.log; kill %1 %2 2>/dev/null; pkill -f fake-ingest; pkill -f \"bin/www\"",
  ],
  [
    '42594771',
    'cd /tmp && node fake-ingest.js > ingest.log 2>&1 &\ncd /work/app && SENTRY_DSN=http://[redacted]@localhost:9999/1 node -e "require(\'./instrument\'); setTimeout(()=>{throw new Error(\'boom uncaught\')},100)" ; echo "exit=$?"; sleep 1; cat /tmp/ingest.log | cut -c1-60; pkill -f fake-ingest\nPORT=3457 node bin/www & sleep 1.5; curl -s -o /dev/null -w "no-dsn debug-error %{http_code}\\n" localhost:3457/debug-error; curl -s localhost:3457/ | grep -c sentry-cdn; kill %2; git status --short',
  ],
  [
    '42594771',
    'cd /work/app; (PORT=3457 node bin/www > /tmp/a2.log 2>&1 &); sleep 1.5; curl -s -o /dev/null -w "no-dsn debug-error %{http_code}\\n" localhost:3457/debug-error; curl -s localhost:3457/ | grep -c sentry-cdn; pkill -f "bin/www"; git status --short',
  ],
  [
    'c41bbeeb',
    "cd /tmp && node -e \"require('http').createServer((q,r)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{console.log('INGEST',q.url,b.split('\\n').filter(l=>l.includes('exception')).map(l=>l.slice(0,160)).join(' | '));r.end('{}')})}).listen(9999)\" > /tmp/ingest.log 2>&1 &\ncd /work/app && SENTRY_DSN=http://[redacted]@127.0.0.1:9999/1 PORT=3456 npm start > /tmp/app.log 2>&1 &\nsleep 3\nfor u in / /users /nope /debug-error; do echo \"$u -> $(curl -s -o /dev/null -w '%{http_code}' localhost:3456$u)\"; done\ncurl -s localhost:3456/ | grep -n sentry; curl -s localhost:3456/debug-error | head -3\nsleep 3; cat /tmp/ingest.log; pkill -f bin/www; pkill -f 'listen(9999)'",
  ],
  [
    'c41bbeeb',
    "cd /tmp && (node -e \"require('http').createServer((q,r)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{console.log('INGEST', /\\\"mechanism\\\":\\{[^}]*\\}/.exec(b)?.[0]);r.end('{}')})}).listen(9999)\" > /tmp/ingest.log 2>&1 &)\ncd /work/app && SENTRY_DSN=http://[redacted]@127.0.0.1:9999/1 node -e \"require('./instrument'); setTimeout(()=>{throw new Error('boom')},100)\" 2>&1 | tail -2; echo \"exit=$?\"\nSENTRY_DSN=http://[redacted]@127.0.0.1:9999/1 node -e \"require('./instrument'); Promise.reject(new Error('rej'))\" 2>&1 | tail -2\nsleep 1; cat /tmp/ingest.log; pkill -f 'listen(9999)'\nPORT=3457 npm start >/tmp/app2.log 2>&1 & sleep 2; curl -s -o /dev/null -w '%{http_code}\\n' localhost:3457/debug-error; curl -s localhost:3457/ | grep -c sentry-cdn; pkill -f bin/www; true",
  ],
  [
    'c41bbeeb',
    "pkill -f 'listen\\(9999\\)'; pkill -f bin/www; cd /work/app && git status --short",
  ],
  [
    '1416345d',
    "mkdir -p /tmp/sentrytest && cat > /tmp/sentrytest/sink.js <<'EOF'\nrequire('http').createServer((q,r)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{console.log('SINK',q.method,q.url,b.slice(0,400).replace(/\\n/g,' | '));r.end('{}')})}).listen(9999);\nEOF\nnode /tmp/sentrytest/sink.js > /tmp/sentrytest/sink.log 2>&1 & \nSENTRY_DSN=http://[redacted]@127.0.0.1:9999/1 SENTRY_BROWSER_DSN=http://[redacted]@example.invalid/2 PORT=3456 node bin/www > /tmp/sentrytest/app.log 2>&1 &\nsleep 2\ncurl -s -o /dev/null -w \"debug-error %{http_code}\\n\" localhost:3456/debug-error\ncurl -s -o /dev/null -w \"missing %{http_code}\\n\" localhost:3456/nope\ncurl -s localhost:3456/ | head -20\nsleep 3\ngrep -o 'SINK POST [^ ]*\\|\"type\":\"[a-z_]*\"\\|Debug error[^\"]*\\|\"status\":404' /tmp/sentrytest/sink.log | sort | uniq -c\npkill -f \"node bin/www\"; pkill -f sink.js",
  ],
  [
    '1416345d',
    "pkill -f 'sink.js'; pkill -f 'bin/www'; sleep 1\nmkdir -p /tmp/st && cat > /tmp/st/s.js <<'EOF'\nrequire('http').createServer((q,r)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{require('fs').appendFileSync('/tmp/st/body',b);r.end('{}')})}).listen(9999)\nEOF\nnode /tmp/st/s.js & S=$!\nSENTRY_DSN=http://[redacted]@127.0.0.1:9999/1 PORT=3456 node /work/app/bin/www >/dev/null 2>&1 & A=$!\nsleep 2; curl -s -o /dev/null localhost:3456/debug-error; sleep 3\ngrep -o 'Debug error: Sentry test from /debug-error' /tmp/st/body | head -1; grep -o '\"transaction\":\"[^\"]*\"' /tmp/st/body | head -1\nkill $S $A; rm -rf /tmp/st",
  ],
];

describe('benignExit', () => {
  it('reads a script whose pkill -f or kill $$ killed its own shell as benign', () => {
    for (const [run, command] of SELF_KILLS)
      expect(benignExit(command, 144), `${run}: ${command}`).toBe(true);
    for (const command of [
      'pkill -f bin/www; cd /work/app && git status --short',
      'pkill --full fake-ingest\nnpm test',
      'node server.js & kill $$; git status',
      "pkill -f '~/app'; ls ~/app",
      // In double quotes the backslash stays, so the pattern is listen\(9999\), which matches listen(9999).
      'node -e "require(\'http\').createServer().listen(9999)" & sleep 1; pkill -f "listen\\(9999\\)"; git status',
      'for u in / /nope; do echo "$(curl -s localhost$u)"; done\npkill -f bin/www; true',
    ])
      expect(benignExit(command, 143), command).toBe(true);
  });

  it('keeps a failure after a pkill or kill that did not kill its own shell', () => {
    const failures: [string, number][] = [
      ['pkill -f bin/www; npm test', 1],
      // The escaped pattern matches `listen(9999)`, which this script doesn't hold.
      ["pkill -f 'listen\\(9999\\)'; npm test", 143],
      ["pkill -f 'bin/[w]ww'; npm test", 143],
      ['pkill bin/www; npm test', 143],
      ['pkill -fx bin/www; npm test', 143],
      ['pkill -u app -f bin/www; npm test', 143],
      ['pkill -f bin/www && npm test', 144],
      ['npm run build && pkill -f bin/www; npm test', 144],
      ['cat x | pkill -f bin/www; npm test', 144],
      ['pkill -f bin/www & npm test', 144],
      ['if true; then pkill -f bin/www; fi; npm test', 144],
      ['for p in a; do pkill -f bin/www; done; npm test', 144],
      ['(pkill -f bin/www); npm test', 144],
      ['echo $(pkill -f bin/www); npm test', 144],
      ["trap '' TERM; pkill -f bin/www; npm test", 143],
      ['kill %1; npm test', 143],
      ['kill -0 $$; npm test', 143],
      ["kill '$$'; npm test", 143],
      // The kept backslash makes each pattern need a literal dot, which neither script holds.
      ['cd /work/app-js; pkill -f "app\\.js"; npm test', 143],
      ['cd /tmp/nodeX; pkill -f "node\\."; npm test', 143],
      ['pkill -f ~/app; npm test', 143],
      ['pkill -f bin/www 2>/dev/null; npm test', 143],
      ['echo "pkill -f bin/www"; npm test', 143],
      ['pkill -f bin/www; npm test', 137],
      ['echo `pkill -f bin/www`; npm test', 144],
      ['(pkill -f bin/www; npm test', 144],
      ['echo $((1 + 2)); pkill -f bin/www; npm test', 144],
      ['x=$(case a in a) pkill -f bin/www;; esac); npm test', 144],
    ];
    for (const [command, code] of failures)
      expect(benignExit(command, code), command).toBe(false);
  });
});
