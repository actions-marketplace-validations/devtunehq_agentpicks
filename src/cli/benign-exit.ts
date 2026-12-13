/**
 * ABOUTME: Whether an agent's shell command exited nonzero harmlessly, read from the command's text: a read-only probe
 * (`cat`, `ls`, `grep` and the like) that sends its errors to /dev/null and exits 1, a teardown (`kill`, `pkill`) that
 * exits 137, 143 or 144 as the last command, whose exit the shell returns, or a script that exits 143 or 144 after
 * killing its own shell with a `pkill -f` whose plain pattern (no regex operator but `.` and escaped punctuation) the
 * script itself matches, or a `kill $$`, which the shell ran on its own and outside any `if`, loop or subshell. It
 * reads any command it can't split with certainty as a real failure.
 */

/** Programs that only read, so a miss with their errors silenced is the agent looking, not something breaking. */
const PROBES = new Set([
  'cat',
  'ls',
  'head',
  'tail',
  'grep',
  'egrep',
  'fgrep',
  'rg',
  'find',
  'stat',
  'test',
  'which',
  'type',
  'readlink',
  'realpath',
  'file',
  'wc',
]);
/** `find` arguments that run or write something, so the command is no longer a probe. */
const FIND_ACTIONS =
  /^-(?:exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/;
const TEARDOWNS = new Set(['kill', 'pkill']);
/** Exits a teardown ends with: SIGKILL (137), SIGTERM (143), and 144, which real runs recorded for `pkill -f` teardowns. */
const TEARDOWN_EXITS = new Set([137, 143, 144]);
/** Words before a command's program that don't change what it is. */
const KEYWORDS = new Set([
  'if',
  'then',
  'else',
  'elif',
  'do',
  'while',
  'until',
  'time',
]);
/** Programs that change which exit the shell returns, so the last command's exit may not be the shell's. */
const EXIT_CHANGERS = new Set(['set', 'exit', 'return', 'trap', 'exec']);
/** Exits a shell its own `pkill -f` or `kill $$` ended with: SIGTERM (143), and 144, which real runs recorded. */
const SELF_KILL_EXITS = new Set([143, 144]);
/** Words that open and close an `if`, a loop or a `case`, so a command between them may not run. */
const OPENERS = new Set(['if', 'while', 'until', 'for', 'select', 'case']);
const CLOSERS = new Set(['fi', 'done', 'esac']);
/**
 * A pattern made of characters that stand for themselves, `.`, and punctuation escaped with a backslash, which the
 * POSIX extended regex `pkill -f` compiles and a JavaScript regex read alike.
 */
const PLAIN_PATTERN = /^(?:[^\\[\](){}*+?|^$]|\\[^0-9A-Za-z<>`'])+$/;

type Separator = ';' | '&' | '&&' | '||' | '|';
/** A word as written (`raw`, for redirects) and with its quotes removed (`value`, for programs and arguments). */
interface Word {
  raw: string;
  value: string;
}
interface Command {
  words: Word[];
  /** The separator after the command; null for the last one with nothing after it. */
  after: Separator | null;
}

/** Whether a command's nonzero exit is a probe's miss or a teardown's signal rather than a failure. */
export function benignExit(command: string, exitCode: number): boolean {
  if (exitCode !== 1 && !TEARDOWN_EXITS.has(exitCode)) return false;
  const split = splitCommands(command);
  if (!split || split.commands.length === 0) return false;
  const { commands, nested } = split;
  if (
    commands.some(({ words }) => EXIT_CHANGERS.has(program(words)?.value ?? ''))
  )
    return false;
  if (SELF_KILL_EXITS.has(exitCode) && killedItsShell(commands, command))
    return true;
  // The probe and last-command rules read only scripts without a subshell or command substitution.
  if (nested) return false;
  const last = commands.at(-1)!;
  const before = commands.at(-2);
  // The shell returns the last command's exit only when nothing ties it to the one before, and it wasn't backgrounded.
  if (
    last.after === '&' ||
    (before && before.after !== ';' && before.after !== '&')
  )
    return false;
  const name = program(last.words);
  if (!name) return false;
  if (exitCode === 1)
    return (
      PROBES.has(name.value) &&
      stderrSilenced(last.words) &&
      !writesFile(last.words) &&
      !(
        name.value === 'find' &&
        last.words.some(({ value }) => FIND_ACTIONS.test(value))
      )
    );
  return TEARDOWNS.has(name.value);
}

/**
 * Whether the script killed its own shell: a `pkill -f` whose pattern matches the script, or a `kill $$`, as a command
 * the shell runs whatever came before it: outside any `if`, loop or subshell, not after `&&`, `||` or `|`, and neither
 * joined to the next command by one nor backgrounded. An agent's shell holds the script on its command line (Codex
 * runs `bash -lc <script>`), so a pattern that matches the script matches the shell, and SIGTERM ends it there:
 * nothing after it ran to give the exit.
 */
function killedItsShell(commands: Command[], script: string): boolean {
  let depth = 0;
  return commands.some(({ words, after }, i) => {
    const before = commands[i - 1];
    const alone =
      depth === 0 &&
      (after === ';' || after === null) &&
      (!before || before.after === ';' || before.after === '&');
    for (const { value } of words) {
      if (OPENERS.has(value)) depth++;
      else if (CLOSERS.has(value)) depth--;
      else if (!KEYWORDS.has(value)) break;
    }
    return alone && killsShell(words, script);
  });
}

/**
 * Whether a command's words, read from the first and so with no assignment or keyword before the program, are
 * `pkill -f <pattern>` with a plain pattern the script matches, or `kill $$` with `$$` unquoted or in double quotes,
 * where the shell expands it. A pattern starting with an unquoted `~` is the shell's expansion, not the text written.
 */
function killsShell(words: Word[], script: string): boolean {
  const [name, ...args] = words;
  if (name?.raw === 'kill')
    return args.length === 1 && ['$$', '"$$"'].includes(args[0]!.raw);
  if (name?.raw !== 'pkill') return false;
  const options = args.filter(({ value }) => value.startsWith('-'));
  const patterns = args.filter(({ value }) => !value.startsWith('-'));
  const pattern = patterns[0]?.value ?? '';
  return (
    options.length > 0 &&
    options.every(({ value }) => value === '-f' || value === '--full') &&
    patterns.length === 1 &&
    !patterns[0]!.raw.startsWith('~') &&
    PLAIN_PATTERN.test(pattern) &&
    new RegExp(pattern).test(script)
  );
}

/** The command's program: its first word after variable assignments and keywords; null for none. */
function program(words: Word[]): Word | null {
  return (
    words.find(
      ({ raw, value }) =>
        !/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw) && !KEYWORDS.has(value),
    ) ?? null
  );
}

/** The command's words with each redirect written with a space (`2> /dev/null`) read as one word. */
const redirects = (words: Word[]) =>
  words.flatMap(({ raw }, i) =>
    /^(?:\d*|&)>>?$/.test(raw) ? [`${raw}${words[i + 1]?.raw ?? ''}`] : [raw],
  );

/**
 * Whether the command writes a file: an unquoted `>` anywhere but a redirect to /dev/null or onto another stream
 * (`2>&1`), so `cat a b > out.js 2>/dev/null` is a write that failed, not a probe.
 */
function writesFile(words: Word[]): boolean {
  return redirects(words).some(
    (raw) =>
      raw.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '').includes('>') &&
      !/^(?:\d*|&)>>?\/dev\/null$/.test(raw) &&
      !/^\d*>&\d$/.test(raw),
  );
}

/** Whether the command sends its stderr to /dev/null: `2>/dev/null`, `&>/dev/null`, or `>/dev/null` then `2>&1`. */
function stderrSilenced(words: Word[]): boolean {
  const joined = redirects(words);
  const stdoutAt = joined.findIndex((raw) => /^1?>>?\/dev\/null$/.test(raw));
  return joined.some(
    (raw, i) =>
      /^(?:2|&)>>?\/dev\/null$/.test(raw) ||
      (raw === '2>&1' && stdoutAt !== -1 && stdoutAt < i),
  );
}

/** A script's commands, and whether it holds a subshell or command substitution (`nested`), read as one word. */
interface Split {
  commands: Command[];
  nested: boolean;
}

/**
 * A shell command as its simple commands, each with the separator after it, skipping quoted text, comments and heredoc
 * bodies, with each subshell `( … )` and command substitution `$( … )` read as one word. Null when it can't be split
 * with certainty: an unclosed quote, heredoc or parenthesis, a group, a `case`, arithmetic, or a backquoted
 * substitution, any of which can hide a separator.
 */
function splitCommands(text: string): Split | null {
  const split = scan(text, 0, false);
  return split && { commands: split.commands, nested: split.nested };
}

/** The index of the `)` that closes the substitution `$(` opens at `at`; null when it can't be read. */
function substitutionEnd(text: string, at: number): number | null {
  return text[at + 2] === '(' ? null : (scan(text, at + 2, true)?.end ?? null);
}

/**
 * `splitCommands` from `start`. `inner` reads the body of a subshell or substitution, which ends at its unquoted `)`:
 * `end` is that `)`'s index, or the text's length at the top.
 */
function scan(
  text: string,
  start: number,
  inner: boolean,
): (Split & { end: number }) | null {
  const commands: Command[] = [];
  let words: Word[] = [];
  let raw = '';
  let value = '';
  let inWord = false;
  let nested = false;
  const heredocs: { delimiter: string; strip: boolean }[] = [];
  const endWord = () => {
    if (inWord) words.push({ raw, value });
    raw = '';
    value = '';
    inWord = false;
  };
  const endCommand = (after: Separator) => {
    endWord();
    if (words.length === 0) return after === ';' || after === '&';
    commands.push({ words, after });
    words = [];
    return true;
  };
  let i = start;
  let closed = false;
  while (i < text.length) {
    const c = text[i]!;
    const next = text[i + 1];
    if (c === '\\') {
      if (next === undefined) return null;
      if (next !== '\n') {
        raw += c + next;
        value += next;
        inWord = true;
      }
      i += 2;
    } else if (c === "'") {
      const close = text.indexOf("'", i + 1);
      if (close === -1) return null;
      raw += text.slice(i, close + 1);
      value += text.slice(i + 1, close);
      inWord = true;
      i = close + 1;
    } else if (c === '"') {
      let j = i + 1;
      let quoted = '';
      while (j < text.length && text[j] !== '"') {
        if (text[j] === '`') return null;
        if (text[j] === '$' && text[j + 1] === '(') {
          const end = substitutionEnd(text, j);
          if (end === null) return null;
          quoted += text.slice(j, end + 1);
          nested = true;
          j = end + 1;
        } else if (text[j] === '\\' && j + 1 < text.length) {
          // In double quotes a backslash escapes only `$`, a backquote, `"`, `\` and a newline, which it joins away.
          const escaped = text[j + 1]!;
          if (escaped !== '\n')
            quoted += '$`"\\'.includes(escaped) ? escaped : `\\${escaped}`;
          j += 2;
        } else quoted += text[j++];
      }
      if (j >= text.length) return null;
      raw += text.slice(i, j + 1);
      value += quoted;
      inWord = true;
      i = j + 1;
    } else if (c === '`') {
      return null;
    } else if (c === '$' && next === '(') {
      // A heredoc's body would start inside the substitution's lines, which its own scan doesn't skip.
      if (heredocs.length > 0) return null;
      const end = substitutionEnd(text, i);
      if (end === null) return null;
      raw += text.slice(i, end + 1);
      value += text.slice(i, end + 1);
      inWord = true;
      nested = true;
      i = end + 1;
    } else if (c === '(') {
      // Only a subshell starts a command with `(`: `((` is arithmetic and `f()` a function.
      if (inWord || words.length > 0 || next === '(' || heredocs.length > 0)
        return null;
      const body = scan(text, i + 1, true);
      if (!body) return null;
      raw = text.slice(i, body.end + 1);
      value = raw;
      inWord = true;
      nested = true;
      i = body.end + 1;
    } else if (c === ')') {
      if (!inner) return null;
      closed = true;
      break;
    } else if (c === '#' && !inWord) {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '\n') {
      if (words.length > 0 || inWord) endCommand(';');
      else endWord();
      // A heredoc's body starts on the line after its operator and runs to the line that is its delimiter.
      for (const { delimiter, strip } of heredocs.splice(0)) {
        let found = false;
        while (!found) {
          const start = i + 1;
          if (start >= text.length) return null;
          const end = text.indexOf('\n', start);
          const bodyLine = text.slice(start, end === -1 ? text.length : end);
          found =
            (strip ? bodyLine.replace(/^\t+/, '') : bodyLine) === delimiter;
          i = end === -1 ? text.length : end;
          if (end === -1 && !found) return null;
        }
      }
      i++;
    } else if (c === ' ' || c === '\t') {
      endWord();
      i++;
    } else if (c === ';') {
      if (next === ';' || next === '&') return null;
      if (!endCommand(';')) return null;
      i++;
    } else if (c === '|') {
      const op = next === '|' ? '||' : '|';
      if (!endCommand(op)) return null;
      i += next === '|' || next === '&' ? 2 : 1;
    } else if (c === '&' && next === '&') {
      if (!endCommand('&&')) return null;
      i += 2;
    } else if (c === '&' && next !== '>' && !/[<>]$/.test(raw)) {
      if (!endCommand('&')) return null;
      i++;
    } else if (c === '<' && next === '<' && text[i + 2] === '<') {
      // A here-string's word follows on the same line, like any argument.
      raw += '<<<';
      value += '<<<';
      inWord = true;
      i += 3;
    } else if (c === '<' && next === '<') {
      endWord();
      const strip = text[i + 2] === '-';
      i += strip ? 3 : 2;
      while (text[i] === ' ' || text[i] === '\t') i++;
      const word = /^(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()]+))/.exec(
        text.slice(i),
      );
      if (!word) return null;
      const delimiter = word[1] ?? word[2] ?? word[3]!;
      heredocs.push({ delimiter, strip });
      words.push({ raw: `<<${word[0]}`, value: `<<${delimiter}` });
      i += word[0].length;
    } else {
      if ((c === '{' || c === '}') && !inWord && /^[\s;&|]?$/.test(next ?? ''))
        return null;
      raw += c;
      value += c;
      inWord = true;
      i++;
    }
  }
  if (heredocs.length > 0 || inner !== closed) return null;
  endWord();
  if (words.length > 0) commands.push({ words, after: null });
  else if (commands.at(-1) && !['&', ';'].includes(commands.at(-1)!.after!))
    return null;
  // A `case` pattern's `)` reads as a closing parenthesis, so the commands around it can't be trusted.
  if (commands.some(({ words }) => program(words)?.value === 'case'))
    return null;
  // A trailing `;` or newline leaves the last command's exit the shell's; a trailing `&` doesn't, which `after` keeps.
  const last = commands.at(-1);
  if (last?.after === ';') last.after = null;
  return { commands, nested, end: i };
}
