/** The code a JSON failure carries, for a caller that acts on one failure in particular. */
export type FailureCode = 'not-a-parent' | 'no-such-task';

/**
 * An error for the person at the terminal: printed to stderr, and the command exits with `exitCode`. With --json, its
 * `code`, when it has one, goes in the JSON beside the message.
 */
export class Failure extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
    readonly code?: FailureCode,
  ) {
    super(message);
  }
}

/** The exit code of a command that cannot go on until a person acts: an agent asks the operator, and never retries it. */
export const NEEDS_OPERATOR = 6;

/** A declaration, not an arrow, so TypeScript narrows after `if (…) fail(…)`. */
export function fail(message: string, exitCode?: number): never {
  throw new Failure(message, exitCode);
}

export function needsOperator(message: string): never {
  fail(message, NEEDS_OPERATOR);
}

/** The first line of what `error` says, for a report that gives each failure one line. */
export const firstLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0];
