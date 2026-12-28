import { afterAll, describe, expect, test } from "bun:test";
import { DRIVER } from "../ledger/helpers";
import { cleanup, commitAll, newTicket, ok, project, spawn, tkt, worktree } from "./harness";

// tkt serve (docs/tkt-v2-spec.md §6): HTTP API, event stream, defences.

const servers: { kill: (sig?: number) => void }[] = [];
afterAll(() => { for (const s of servers) s.kill(); cleanup(); });

async function serve(cwd: string, args: string[] = [], env: Record<string, string> = {}) {
  const p = spawn(cwd, ["serve", ...args], { actor: "server", env });
  servers.push(p);
  const reader = p.stdout.getReader();
  let text = "";
  while (!text.includes("\n")) text += new TextDecoder().decode((await reader.read()).value);
  reader.releaseLock();
  const { url, pid } = JSON.parse(text.split("\n")[0]!);
  return { url: url as string, pid: pid as number, proc: p };
}

const send = (url: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method, headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

/** A raw request, so the Host header is exactly what we say. */
async function rawGet(port: number, path: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let buf = "";
    Bun.connect({
      hostname: "127.0.0.1", port,
      socket: {
        open(s) { s.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`); },
        data(_s, d) { buf += d.toString(); },
        close() { resolve(Number(buf.split(" ")[1])); },
        error(_s, e) { reject(e); },
      },
    }).catch(reject);
  });
}

describe("tkt serve", () => {
  test("prints its url, serves the page with a strict CSP, and the API under any path prefix", async () => {
    const r = project();
    const { url } = await serve(r);
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const page = await fetch(url);
    expect(page.status).toBe(200);
    const csp = page.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toMatch(/script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/);
    const html = await page.text();
    expect(html).toContain("<title>tkt - test</title>"); // the tab names the project
    const inline = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(csp).toContain(`'sha256-${new Bun.CryptoHasher("sha256").update(inline).digest("base64")}'`);
    for (const asset of ["index.js", "index.css", "icon.svg"]) {
      expect(html).toContain(`./${asset}`);
      expect((await fetch(`${url}proxy/8080/${asset}`)).status).toBe(200);
    }
    const meta = await (await fetch(`${url}proxy/8080/api/meta`)).json();
    expect(meta).toMatchObject({ actor: "server", contract: 1, branch: "main", config: { statuses: ["open", "in-progress", "review", "closed", "wontfix"] } });
    expect((await fetch(`${url}../etc/passwd`)).status).toBe(404);
    // A prefix that itself contains "/api/" still routes: page, assets and API.
    expect((await fetch(`${url}api/apps/tkt/`)).headers.get("content-security-policy")).toBe(csp);
    expect((await fetch(`${url}api/apps/tkt/index.js`)).status).toBe(200);
    expect((await (await fetch(`${url}api/apps/tkt/api/meta`)).json()).contract).toBe(1);
  });

  test("defences: Host allowlist, Origin check, JSON-only writes, body limit", async () => {
    const r = project();
    const { url } = await serve(r, ["--allow-host", "tkt.example"]);
    const port = Number(new URL(url).port);
    expect(await rawGet(port, "/api/meta", `127.0.0.1:${port}`)).toBe(200);
    expect(await rawGet(port, "/api/meta", `localhost:${port}`)).toBe(200);
    expect(await rawGet(port, "/api/meta", "tkt.example")).toBe(200);
    expect(await rawGet(port, "/api/meta", "tkt.example:443")).toBe(200);
    expect(await rawGet(port, "/api/meta", "evil.example")).toBe(403); // DNS rebinding
    expect(await rawGet(port, "/", "attacker.test:80")).toBe(403);

    const create = { fields: { title: "x" } };
    expect((await send(`${url}api/tickets`, "POST", create, { origin: "https://evil.example" })).status).toBe(403);
    expect((await send(`${url}api/tickets`, "POST", create, { origin: "https://tkt.example" })).status).toBe(201);
    const form = await fetch(`${url}api/tickets`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify(create) });
    expect(form.status).toBe(415); // a cross-site form or no-preflight fetch cannot write
    expect(form.headers.get("access-control-allow-origin")).toBeNull();
    const big = await send(`${url}api/tickets`, "POST", { fields: { title: "x" }, description: "a".repeat(1_100_000) });
    expect(big.status).toBe(413);
  });

  test("API: create, read with timeline, conditional update (409 with changes), comments, errors", async () => {
    const r = project();
    const { url } = await serve(r);
    const c = await send(`${url}api/tickets`, "POST", { fields: { title: "Web bug", component: "auth" }, sets: { labels: ["mobile"] }, description: "steps" });
    expect(c.status).toBe(201);
    const { id, rev, path } = await c.json();
    expect(path).toContain(`/.tickets/`);

    const t = await (await fetch(`${url}api/tickets/${id}`)).json();
    expect(t).toMatchObject({ id, rev, fields: { title: "Web bug", component: "Auth", status: "open", reporter: "server" }, sets: { labels: ["mobile"] } });
    expect(t.timeline.map((e: any) => e.op)).toEqual(["create"]);

    const list = await (await fetch(`${url}api/tickets?status=open&label=mobile`)).json();
    expect(list.tickets.map((x: any) => x.id)).toEqual([id]);
    expect(list.cursor).toMatch(/^[0-9a-f]+:\d+$/);
    expect((await (await fetch(`${url}api/tickets?status=closed`)).json()).tickets).toEqual([]);

    const u = await send(`${url}api/tickets/${id}`, "PATCH", { set: { status: "review" }, add: { labels: ["regression"] } }, { "if-match": `"${rev}"` });
    expect(u.status).toBe(200);
    await ok(r, ["comment", id, "meanwhile"], { actor: "bob" });
    const stale = await send(`${url}api/tickets/${id}`, "PATCH", { set: { status: "closed" } }, { "if-match": `"${rev}"` });
    expect(stale.status).toBe(409);
    expect((await stale.json()).changes.map((x: any) => [x.actor, x.op])).toEqual([["server", "update"], ["bob", "comment"]]);
    expect((await send(`${url}api/tickets/${id}`, "PATCH", { description: "no rev" })).status).toBe(400);
    expect((await send(`${url}api/tickets/${id}`, "PATCH", { set: { status: "bogus" } })).status).toBe(400);
    expect((await send(`${url}api/tickets/${id}`, "PATCH", { if: { status: "open" }, set: { priority: "P0" } })).status).toBe(409);

    const cm = await send(`${url}api/tickets/${id}/comments`, "POST", { body: "from the web" });
    expect(cm.status).toBe(201);
    const after = await ok(r, ["show", id]);
    expect(after.fields.status).toBe("review");
    expect(after.sets.labels).toEqual(["mobile", "regression"]);
    expect(after.comments.map((x: any) => [x.actor, x.body])).toEqual([["bob", "meanwhile"], ["server", "from the web"]]);

    expect((await fetch(`${url}api/tickets/20261208-00000000`)).status).toBe(404);
    expect((await send(`${url}api/tickets`, "POST", { fields: { title: "" } })).status).toBe(400);
    expect((await send(`${url}api/tickets`, "POST", { fields: { nope: "1", title: "x" } })).status).toBe(400);
    expect((await fetch(`${url}api/nothing`)).status).toBe(404);
  });

  test("theme: auto by default; --theme, else TKT_THEME, fixes it on <html>; the CSP still matches", async () => {
    const r = project();
    const sha = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("base64");
    const htmlTag = async (args: string[], env: Record<string, string>) => {
      const s = await serve(r, args, env);
      const page = await fetch(s.url);
      const html = await page.text();
      expect(page.headers.get("content-security-policy")).toContain(`'sha256-${sha(/<script>([\s\S]*?)<\/script>/.exec(html)![1]!)}'`);
      return { tag: /<html[^>]*>/.exec(html)![0], proc: s.proc };
    };
    expect((await htmlTag([], { TKT_THEME: "" })).tag).toBe('<html lang="en">');
    expect((await htmlTag(["--theme", "dark"], { TKT_THEME: "" })).tag).toBe('<html data-theme="dark" lang="en">');
    expect((await htmlTag([], { TKT_THEME: "Light" })).tag).toBe('<html data-theme="light" lang="en">');
    expect((await htmlTag(["--theme", "auto"], { TKT_THEME: "dark" })).tag).toBe('<html lang="en">'); // the flag wins
    // A host may name a theme this tkt lacks: a warning, and the board still starts.
    const odd = await htmlTag([], { TKT_THEME: "solarized" });
    expect(odd.tag).toBe('<html lang="en">');
    expect(new TextDecoder().decode((await odd.proc.stderr.getReader().read()).value)).toContain('TKT_THEME="solarized" is not a theme');
    const bad = await tkt(r, ["serve", "--theme", "blue"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('--theme expects auto, light or dark, got "blue"');
  });

  test("reports: the list, a run with query parameters (the rows tkt report --json gives), errors", async () => {
    const r = project();
    const id = await newTicket(r, ["--component", "Auth"]);
    await ok(r, ["update", id, "--status", "closed"]);
    const { url } = await serve(r);
    const list = await (await fetch(`${url}proxy/8080/api/reports`)).json();
    expect(list.map((x: any) => x.template)).toEqual(["activity", "summary", "weekly", "component", "workstreams"]);
    const res = await fetch(`${url}api/reports/activity?by=week&last=2&scope=live`);
    expect(res.status).toBe(200);
    const web = await res.json();
    const cli = await ok(r, ["report", "--template", "activity", "--by", "week", "--last", "2"]);
    expect(web.sections).toEqual(cli.sections);
    expect(web.markdown).toBe(cli.markdown);
    expect(web.sections.per_period[0]).toMatchObject({ opened: 1, closed: 1 });
    expect((await (await fetch(`${url}api/reports/component?component=Auth`)).json()).sections.tickets).toMatchObject([{ id }]);
    for (const [path, status, error] of [
      ["component", 400, `Report "component" needs --component <value>.`],
      ["activity?by=month", 400, `--by expects day or week, got "month"`],
      ["nope", 404, `Template "nope" not found. Available: activity, summary, weekly, component, workstreams`],
    ] as const) {
      const x = await fetch(`${url}api/reports/${path}`);
      expect(x.status).toBe(status);
      expect((await x.json()).error).toBe(error);
    }
    expect((await send(`${url}api/reports/activity`, "POST", {})).status).toBe(404);
  });

  test("pins: api/pins gives what tkt pins --json gives; the event stream says when pins change", async () => {
    const r = project();
    const id = await newTicket(r);
    const { url } = await serve(r);
    expect(await (await fetch(`${url}api/pins`)).json()).toEqual([]);
    const res = await fetch(`${url}api/events`);
    const reader = res.body!.getReader();
    let buf = "";
    const until = async (pred: (s: string) => boolean, ms = 8000) => {
      const end = Date.now() + ms;
      while (!pred(buf) && Date.now() < end) {
        const chunk = await Promise.race([reader.read(), Bun.sleep(end - Date.now()).then(() => null)]);
        if (chunk && chunk.value) buf += new TextDecoder().decode(chunk.value);
      }
      return pred(buf);
    };
    await until((s) => s.includes("retry:"));
    await ok(r, ["pin", id, "--to", "later", "--note", "why"], { actor: "agent-1" });
    expect(await until((s) => s.includes("event: pins"))).toBe(true);
    reader.cancel();
    const web = await (await fetch(`${url}proxy/8080/api/pins?scope=live`)).json();
    expect(web).toEqual(await ok(r, ["pins"]));
    expect(web).toMatchObject([{ list: "later", tickets: [{ id, note: "why", pinned_by: "agent-1", done: false }] }]);
    expect((await send(`${url}api/pins`, "POST", {})).status).toBe(404); // the web interface only shows pins
  }, 20_000);

  test("workstreams: api/ws gives what tkt ws gives; api/journal; the event stream says when they change; MCP over HTTP", async () => {
    const r = project();
    const id = await newTicket(r);
    const { url } = await serve(r, ["--actor-header", "X-Remote-User"]);
    expect(await (await fetch(`${url}api/ws`)).json()).toEqual([]);
    const res = await fetch(`${url}api/events`);
    const reader = res.body!.getReader();
    let buf = "";
    const until = async (pred: (s: string) => boolean, ms = 8000) => {
      const end = Date.now() + ms;
      while (!pred(buf) && Date.now() < end) {
        const chunk = await Promise.race([reader.read(), Bun.sleep(end - Date.now()).then(() => null)]);
        if (chunk && chunk.value) buf += new TextDecoder().decode(chunk.value);
      }
      return pred(buf);
    };
    await until((s) => s.includes("retry:"));
    await ok(r, ["record", "auth", "--stdin"], { stdin: JSON.stringify({ state: { title: "Auth", next: [`fix ${id}`] }, entry: { title: `found ${id}`, kind: "finding" }, tickets: { add: [id] } }) });
    expect(await until((s) => s.includes("event: ws"))).toBe(true);
    reader.cancel();

    expect(await (await fetch(`${url}proxy/8080/api/ws`)).json()).toEqual(await ok(r, ["ws"]));
    const view = await (await fetch(`${url}api/ws/auth`)).json();
    expect(view).toEqual(await ok(r, ["ws", "auth"]));
    expect(view.tickets.map((x: any) => x.id)).toEqual([id]);
    expect(await (await fetch(`${url}api/ws/auth/journal?kind=finding`)).json()).toEqual(await ok(r, ["journal", "auth", "--kind", "finding"]));
    expect((await (await fetch(`${url}api/ws/auth/journal?n=1`)).json())[0].entry.kind).toBe("finding");
    expect((await (await fetch(`${url}api/journal?grep=${id}`)).json()).map((e: any) => [e.name, e.n])).toEqual([["auth", 1]]);
    expect((await (await fetch(`${url}api/ws/auth?log=1`)).json()).length).toBe(1);
    expect((await fetch(`${url}api/ws/nope`)).status).toBe(404);
    expect((await send(`${url}api/ws/auth`, "POST", {})).status).toBe(404); // the web interface only shows workstreams

    // MCP over HTTP: JSON-RPC in, JSON out; notifications get 202; writes are the proxy's user.
    const rpc = (body: unknown) => send(`${url}api/mcp`, "POST", body, { "x-remote-user": "Dana Lee", accept: "application/json, text/event-stream" });
    const init = await (await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })).json();
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const call = await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "record", arguments: { name: "auth", entry: { title: "from mcp" } } } })).json();
    expect(JSON.parse(call.result.content[0].text)).toMatchObject({ n: 2 });
    expect((await ok(r, ["journal", "auth", "2"]))[0].actor).toBe("dana_lee");
    expect((await fetch(`${url}api/mcp`)).status).toBe(405);
  }, 30_000);

  test("--actor-header: writes are recorded as the proxy's user; without the header, as the server", async () => {
    const r = project();
    const { url } = await serve(r, ["--actor-header", "X-Remote-User"]);
    const a = await (await send(`${url}api/tickets`, "POST", { fields: { title: "a" } }, { "x-remote-user": "Dana Lee" })).json();
    const b = await (await send(`${url}api/tickets`, "POST", { fields: { title: "b" } })).json();
    expect((await ok(r, ["show", a.id])).reporter).toBe("dana_lee");
    expect((await ok(r, ["log", a.id]))[0].actor).toBe("dana_lee");
    expect((await ok(r, ["log", b.id]))[0].actor).toBe("server");
    expect((await (await fetch(`${url}api/meta`, { headers: { "x-remote-user": "Dana Lee" } })).json()).actor).toBe("dana_lee");
  });

  test("events: changes from other processes and worktrees arrive; a rebuild sends reset", async () => {
    const r = project();
    const id = await newTicket(r);
    commitAll(r, "ticket");
    const wt = worktree(r, "agent-1");
    const { url } = await serve(r);
    const res = await fetch(`${url}api/events`);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    let buf = "";
    const until = async (pred: (s: string) => boolean, ms = 8000) => {
      const end = Date.now() + ms;
      while (!pred(buf) && Date.now() < end) {
        const chunk = await Promise.race([reader.read(), Bun.sleep(end - Date.now()).then(() => null)]);
        if (chunk && chunk.value) buf += new TextDecoder().decode(chunk.value);
      }
      return pred(buf);
    };
    await ok(wt, ["comment", id, "from a worktree"], { actor: "agent-1" });
    expect(await until((s) => s.includes('"op":"comment"'))).toBe(true);
    const msg = buf.split("\n\n").find((m) => m.includes('"op":"comment"'))!;
    expect(msg).toMatch(/^id: [0-9a-f]+:\d+$/m);
    expect(JSON.parse(/^data: (.*)$/m.exec(msg)![1]!)).toMatchObject({ ticket: id, kind: "add", actor: "agent-1", op: "comment" });

    // Reconnecting with Last-Event-ID resumes after that message: nothing is missed or repeated.
    const lastId = /^id: (.*)$/m.exec(msg)![1]!;
    await ok(r, ["comment", id, "while away"], { actor: "bob" });
    const again = await fetch(`${url}api/events`, { headers: { "last-event-id": lastId } });
    const r2 = again.body!.getReader();
    let buf2 = "";
    for (const end = Date.now() + 5000; !buf2.includes("while") && !buf2.includes('"actor":"bob"') && Date.now() < end;) {
      const chunk = await Promise.race([r2.read(), Bun.sleep(500).then(() => null)]);
      if (chunk && chunk.value) buf2 += new TextDecoder().decode(chunk.value);
    }
    expect(buf2).toContain('"actor":"bob"');
    expect(buf2).not.toContain('"actor":"agent-1"');
    r2.cancel();

    await ok(r, ["sync", "--rebuild"]);
    expect(await until((s) => s.includes("event: reset"))).toBe(true);
    reader.cancel();
  }, 30_000);

  test("busy: 503 with Retry-After when the write lock is held", async () => {
    const r = project();
    const id = await newTicket(r);
    const { url } = await serve(r, [], { TKT_BUSY_TIMEOUT_MS: "300" });
    const holder = Bun.spawn([process.execPath, DRIVER, "hold-lock", "2500"], { cwd: r, stdout: "pipe", stderr: "pipe" });
    const reader = holder.stdout.getReader();
    for (let got = ""; !got.includes("locked");) got += new TextDecoder().decode((await reader.read()).value);
    const res = await send(`${url}api/tickets/${id}/comments`, "POST", { body: "x" });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("1");
    await holder.exited;
  }, 20_000);

  test("SIGTERM stops it cleanly", async () => {
    const { proc } = await serve(project());
    proc.kill("SIGTERM" as any);
    expect(await proc.exited).toBe(0);
  });
});
