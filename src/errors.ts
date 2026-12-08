/** An expected failure: message is printed as-is, process exits with `code`. */
export class TktError extends Error {
  constructor(message: string, public code = 1) {
    super(message);
  }
}

/** Exit codes that agents and scripts can branch on. */
export const EXIT = {
  ERROR: 1,
  CONFLICT: 3, // conditional write rejected: ticket changed since you read it
  RESET: 4,    // change-feed cursor is from a previous index; do a full refresh
} as const;
