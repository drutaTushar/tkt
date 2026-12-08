import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { warn } from "./out";
import { renderViewFile } from "./render";
import type { Tickets } from "./tickets";

// The rendered view: .tickets/.view/<id>.md in every worktree, a read-only
// cache of the live view for agents that read files (docs/tkt-v2-spec.md §5).
// Nothing here may fail a command: problems become warnings.

export const VIEW_DIR = ".view";

/** Re-render these tickets into every worktree; remove the files of tickets that left the live view. */
export function renderTickets(t: Tickets, streams: string[]): void {
  try {
    let todo = streams;
    // Rendering runs outside the write lock, so a slow process could write an
    // older state over a newer one. After writing, compare with the index and
    // render again whatever moved on meanwhile: whoever changes a ticket after
    // our check renders it again after us.
    for (let round = 0; todo.length && round < 5; round++) {
      const { views, worktrees } = t.ledger.peek(todo);
      for (const top of worktrees) {
        const dir = viewDir(t, top);
        if (!dir) continue;
        for (const [id, v] of views) {
          if (v) put(dir, id, renderViewFile(t.ticketOf(v, top), v.heads, new Date().toISOString()));
          else drop(dir, id);
        }
      }
      const now = t.ledger.revs(todo);
      todo = todo.filter((id) => (now.get(id) ?? 0) !== (views.get(id)?.rev ?? 0));
    }
  } catch (e: any) {
    warn(`could not update the rendered view (.tickets/${VIEW_DIR}): ${e.message}. Run: tkt sync`);
  }
}

/** Render every ticket into this worktree's view and remove files of tickets not in the live view. */
export function renderAll(t: Tickets): { written: number; removed: number } {
  const dir = viewDir(t, t.ledger.top);
  if (!dir) return { written: 0, removed: 0 };
  const renderedAt = new Date().toISOString();
  let written = 0, removed = 0;
  const keep = new Set<string>();
  for (const v of t.ledger.readAll()) {
    keep.add(`${v.stream}.md`);
    if (put(dir, v.stream, renderViewFile(t.ticketOf(v), v.heads, renderedAt))) written++;
  }
  for (const f of readdirSync(dir)) {
    if (f.endsWith(".md") && !f.startsWith(".") && !keep.has(f)) { drop(dir, f.slice(0, -3)); removed++; }
    else if (f.endsWith(".tmp") && Date.now() - mtimeMs(join(dir, f)) > 60_000) drop(dir, "", f); // left by a killed process
  }
  return { written, removed };
}

/** The view directory of a worktree, created if its .tickets exists; null otherwise. */
function viewDir(t: Tickets, top: string): string | null {
  const tickets = join(top, t.ledger.rel);
  const dir = join(tickets, VIEW_DIR);
  try {
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch (e: any) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null; // that worktree has no .tickets
    throw e;
  }
}

/** Write atomically; skip if only rendered_at would change. Returns whether it wrote. */
function put(dir: string, id: string, text: string): boolean {
  const path = join(dir, `${id}.md`);
  const strip = (s: string) => s.replace(/^rendered_at: .*$/m, "");
  try { if (strip(readFileSync(path, "utf8")) === strip(text)) return false; } catch {}
  const tmp = join(dir, `.${id}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`);
  writeFileSync(tmp, text);
  renameSync(tmp, path);
  return true;
}

function drop(dir: string, id: string, name = `${id}.md`): void {
  try { unlinkSync(join(dir, name)); } catch (e: any) { if (e.code !== "ENOENT") throw e; }
}

function mtimeMs(path: string): number {
  try { return statSync(path).mtimeMs; } catch { return Date.now(); }
}
