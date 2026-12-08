// Output conventions (docs/factory-contract.md §5): with --json, results are
// JSON on stdout; warnings and errors are JSON lines on stderr, the error last.

export const out = { json: false };

export function print(value: unknown, text: string | (() => string)): void {
  console.log(out.json ? JSON.stringify(value, null, 2) : typeof text === "function" ? text() : text);
}

export function warn(message: string): void {
  console.error(out.json ? JSON.stringify({ warning: message }) : `tkt: warning: ${message}`);
}

export function fail(message: string, code: number, changes?: unknown[]): void {
  console.error(out.json ? JSON.stringify({ error: message, code, ...(changes?.length ? { changes } : {}) }) : message);
}

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
