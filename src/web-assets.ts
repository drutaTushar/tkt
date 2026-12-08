// The web UI, embedded in the binary. web/dist is built by scripts/build-web.ts
// (bun run build does it; so does the test preload). Not committed.
// @ts-ignore: a built file, embedded as a path
import indexHtml from "../web/dist/index.html" with { type: "file" };
// @ts-ignore
import indexJs from "../web/dist/index.js" with { type: "file" };
// @ts-ignore
import indexCss from "../web/dist/index.css" with { type: "file" };

export const ASSETS: Record<string, { path: string; type: string }> = {
  "index.html": { path: indexHtml as unknown as string, type: "text/html; charset=utf-8" },
  "index.js": { path: indexJs as unknown as string, type: "text/javascript; charset=utf-8" },
  "index.css": { path: indexCss as unknown as string, type: "text/css; charset=utf-8" },
};
