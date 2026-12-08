import { ensureFresh, openStore } from "../store";

/** Full re-index of every ticket file. Normally unnecessary: every command self-heals the index. */
export function cmdSync() {
  const store = openStore({ fresh: false });
  const { indexed, removed, warnings } = ensureFresh(store, { full: true });
  for (const w of warnings) console.error(`tkt: warning: ${w}`);
  console.log(`Synced ${indexed} ticket(s) into tickets.db${removed ? `, removed ${removed} stale row(s)` : ""}`);
}
