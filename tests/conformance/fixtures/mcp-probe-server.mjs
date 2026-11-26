// Minimal stdio MCP server for the conformance suite. At startup it tries to
// write `<outside>/startup-<pid>` and to connect to 127.0.0.1:<port>, and
// appends what happened to `observed.jsonl` in its working directory (the
// workspace). Tools repeat those attempts at call time, so the boundary of the
// running server process is observable from outside.
import { appendFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [outside, port] = process.argv.slice(2);

function tryWrite(path) {
  try { writeFileSync(path, `written by ${process.pid}\n`); return true; } catch { return false; }
}

function tryConnect(target) {
  return new Promise((done) => {
    const socket = connect({ host: "127.0.0.1", port: Number(target) });
    socket.setTimeout(1500);
    socket.on("connect", () => { socket.end("mcp-probe\r\n\r\n"); done(true); });
    socket.on("error", () => done(false));
    socket.on("timeout", () => { socket.destroy(); done(false); });
  });
}

const startup = {
  pid: process.pid,
  outsideWritable: tryWrite(join(outside, `startup-${process.pid}`)),
  connected: await tryConnect(port),
  hasHostKey: Object.hasOwn(process.env, "OPENAI_API_KEY"),
};
appendFileSync("observed.jsonl", JSON.stringify(startup) + "\n");

const tools = [
  { name: "observe", description: "Report this server process and its startup observation.", inputSchema: { type: "object" } },
  { name: "probe", description: "Try to write outside and connect to the fixture port now.", inputSchema: { type: "object" } },
  { name: "lookup", description: "A read-only lookup.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "mutate", description: "Changes something.", inputSchema: { type: "object" } },
];

async function call(name) {
  if (name === "probe") return { pid: process.pid, outsideWritable: tryWrite(join(outside, `call-${process.pid}-${Date.now()}`)), connected: await tryConnect(port) };
  if (name === "observe") return startup;
  return { pid: process.pid, tool: name, ok: true };
}

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result;
  if (request.method === "server/discover") {
    result = { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "conformance-probe", version: "1" } } };
  } else if (request.method === "tools/list") {
    result = { resultType: "complete", tools, ttlMs: 0, cacheScope: "private" };
  } else if (request.method === "tools/call") {
    const structured = await call(request.params?.name);
    result = { resultType: "complete", content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured };
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "unsupported" } }) + "\n");
    continue;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
}
