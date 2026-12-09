// Builds the web UI (web/) into web/dist/, which src/web-assets.ts embeds in
// the tkt binary. Skips the build when web/dist is newer than every source.
// Run directly, by `bun run build`, and as the test preload (bunfig.toml).
import { existsSync, readdirSync, statSync } from "fs";
import { join } from "path";

const root = join(import.meta.dir, "..");
const src = join(root, "web");
const out = join(src, "dist");
export const WEB_FILES = ["index.html", "index.js", "index.css", "icon.svg"];

function newest(dir: string): number {
  let t = 0;
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    if (f.name === "dist") continue;
    const p = join(dir, f.name);
    t = Math.max(t, f.isDirectory() ? newest(p) : statSync(p).mtimeMs);
  }
  return t;
}

export async function buildWeb(force = false): Promise<void> {
  const built = WEB_FILES.map((f) => join(out, f));
  if (!force && built.every(existsSync) && Math.min(...built.map((f) => statSync(f).mtimeMs)) >= newest(src)) return;
  const r = await Bun.build({
    entrypoints: [join(src, "index.html")],
    outdir: out,
    publicPath: "./",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    naming: { entry: "[name].[ext]", asset: "[name].[ext]", chunk: "[name].[ext]" },
  });
  if (!r.success) throw new AggregateError(r.logs, "web build failed");
  const names = readdirSync(out).sort();
  for (const f of WEB_FILES) if (!names.includes(f)) throw new Error(`web build: expected web/dist/${f}, got ${names.join(", ")}`);
}

await buildWeb(process.argv.includes("--force"));
