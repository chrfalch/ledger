/** An error for the person at the terminal: printed to stderr, and the command exits with `exitCode`. */
export class Failure extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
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
