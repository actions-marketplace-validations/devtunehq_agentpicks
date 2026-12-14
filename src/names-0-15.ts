/**
 * ABOUTME: The working call under the names agentpicks 0.15.0 gives it, read as the working call where 0.15.0's data
 * ABOUTME: enters: a setup check's `finish_line`, as its push sends it, and a bundle check's `finishLine`, whose
 * ABOUTME: unmeasured field says `finish_line_host_unkeyed` for working_call_host_unkeyed. 0.15.0 never sends the new
 * ABOUTME: name, so a check holding both comes from a newer client echoing a read: its new name wins and the old one
 * ABOUTME: is dropped. Removed once 0.15.0 usage ends.
 */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function renamed(
  check: unknown,
  from: string,
  to: string,
  value: (old: unknown) => unknown = (old) => old,
): unknown {
  if (!isRecord(check) || !Object.hasOwn(check, from)) return check;
  const { [from]: old, ...rest } = check;
  return Object.hasOwn(rest, to) ? rest : { ...rest, [to]: value(old) };
}

/** A setup check as agentpicks 0.15.0 pushes it, its `finish_line` read as `working_call`. */
export const setupCheckFrom015 = (check: unknown) =>
  renamed(check, 'finish_line', 'working_call');

/** A bundle check as agentpicks 0.15.0 writes it, its `finishLine` read as `workingCall`. */
export const bundleCheckFrom015 = (check: unknown) =>
  renamed(check, 'finishLine', 'workingCall', (line) =>
    isRecord(line) && line.unmeasured === 'finish_line_host_unkeyed'
      ? { ...line, unmeasured: 'working_call_host_unkeyed' }
      : line,
  );
