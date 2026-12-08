import type { ChangeSince } from "./ledger/ledger";

/** An expected failure: message is printed as-is, process exits with `code`. */
export class TktError extends Error {
  constructor(message: string, public code = 1, public changes?: ChangeSince[]) {
    super(message);
  }
}

/** Exit codes that agents and scripts can branch on (docs/factory-contract.md §5.2). */
export const EXIT = {
  ERROR: 1,
  CONFLICT: 3, // a condition failed: the ticket changed since you read it, or is claimed; nothing was written
  RESET: 4,    // change-feed cursor is from an older index; do a full resync
  BUSY: 5,     // the write lock was not acquired in time; nothing was written; retry
} as const;
