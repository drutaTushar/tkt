import { TktError } from "./errors";

export interface Flags {
  has(name: string): boolean;
  get(name: string): string | undefined;
  /** All values of a repeated flag, in order. */
  all(name: string): string[];
  names(): string[];
  positional: string[];
}

/**
 * Parses `--name value`, `--name=value` and bare `--name` (value "").
 * Names are normalized to dash form (`--repro_rate` → `repro-rate`).
 * If `allowed` is given, unknown flags are an error — typos must fail loudly,
 * not silently fall back to defaults.
 */
/** Switches: never take a value, so `--json "text"` leaves "text" positional. */
export const SWITCHES = new Set([
  "json", "stdin", "ready", "conflicted", "unmerged", "branch", "rebuild", "quiet", "dry-run", "done",
  "all", "log", "shapes", "full", "count", "kinds",
]);

export function parseFlags(args: string[], allowed?: string[]): Flags {
  const map = new Map<string, string[]>();
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--") || a === "--") { positional.push(a); continue; }
    const eq = a.indexOf("=");
    const name = (eq >= 0 ? a.slice(2, eq) : a.slice(2)).replace(/_/g, "-");
    let value: string;
    if (eq >= 0) value = a.slice(eq + 1);
    else if (!SWITCHES.has(name) && i + 1 < args.length && !args[i + 1]!.startsWith("--")) value = args[++i]!;
    else value = "";
    if (allowed && !allowed.includes(name)) {
      throw new TktError(`Unknown flag --${name}. Allowed: ${allowed.map((f) => "--" + f).join(" ")}`);
    }
    map.set(name, [...(map.get(name) ?? []), value]);
  }

  return {
    has: (n) => map.has(n),
    get: (n) => map.get(n)?.at(-1),
    all: (n) => map.get(n) ?? [],
    names: () => [...map.keys()],
    positional,
  };
}
