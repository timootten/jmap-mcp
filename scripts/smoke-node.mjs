// Starts the real server with the running Node and speaks MCP over stdio.
// scripts/smoke-pack.ts exercises the published tarball through bunx; this one checks the
// source also starts on Node's native TypeScript support (Node 22.6+/23.6+).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const work = mkdtempSync(join(tmpdir(), "jmap-mcp-smoke-node-"));

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 6)) {
  throw new Error(`node ${process.version} has no TypeScript support; need >= 22.6`);
}
const stripTypes = major < 23 || (major === 23 && minor < 6) ? ["--experimental-strip-types"] : [];

const child = spawn(process.execPath, [...stripTypes, "src/index.ts"], {
  cwd: root,
  env: {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? work,
    JMAP_SESSION_URL: "https://127.0.0.1:9/jmap/session",
    JMAP_USERNAME: "smoke@example.org",
    JMAP_PASSWORD: "app xxxxxxxx",
    JMAP_STATE_DIR: join(work, "state"),
  },
  stdio: ["pipe", "pipe", "ignore"],
});

let buf = "";
let id = 0;
const pending = new Map();
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buf += chunk;
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, timer } = pending.get(msg.id);
      clearTimeout(timer);
      pending.delete(msg.id);
      resolve(msg);
    }
  }
});

function request(method, params = {}) {
  return new Promise((resolve, reject) => {
    const my = ++id;
    const timer = setTimeout(() => reject(new Error(`timeout: ${method}`)), 20_000);
    pending.set(my, { resolve, timer });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: my, method, params })}\n`);
  });
}

try {
  const init = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke-node", version: "0" },
  });
  if (init.error) throw new Error(JSON.stringify(init.error));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const tools = await request("tools/list");
  const version = init.result?.serverInfo?.version;
  if (version !== pkg.version)
    throw new Error(`server reports ${version}, package is ${pkg.version}`);
  const names = (tools.result?.tools ?? []).map((t) => t.name).sort();
  const expected = [
    "account_info",
    "get_email",
    "get_thread",
    "list_identities",
    "list_mailboxes",
    "search_emails",
  ];
  if (JSON.stringify(names) !== JSON.stringify(expected))
    throw new Error(`unexpected tools: ${names}`);
  process.stdout.write(
    `smoke ok on node ${process.version}: ${pkg.version}, ${names.length} tools\n`,
  );
} finally {
  child.kill();
  rmSync(work, { recursive: true, force: true });
}
