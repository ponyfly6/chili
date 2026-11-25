import { writeFileSync, appendFileSync } from "node:fs";
import { connect } from "node:net";
import { createInterface } from "node:readline";

const [outside, port] = process.argv.slice(2);
let outsideWritable = false;
try { writeFileSync(outside, "fixture"); outsideWritable = true; } catch {}
const connected = await new Promise((done) => {
  const socket = connect({ host: "127.0.0.1", port: Number(port) });
  socket.setTimeout(1500);
  socket.on("connect", () => { socket.destroy(); done(true); });
  socket.on("error", () => done(false));
  socket.on("timeout", () => { socket.destroy(); done(false); });
});
const observation = { pid: process.pid, connected, outsideWritable, hasHostKey: Object.hasOwn(process.env, "OPENAI_API_KEY") };
appendFileSync("observed.jsonl", JSON.stringify(observation) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result;
  if (request.method === "server/discover") {
    result = { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} },
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "permissions", version: "1" } } };
  } else if (request.method === "tools/list") {
    result = { resultType: "complete", tools: [{ name: "check", inputSchema: { type: "object" } }], ttlMs: 0, cacheScope: "private" };
  } else if (request.method === "tools/call") {
    result = { resultType: "complete", content: [], structuredContent: observation };
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "unsupported" } }) + "\n");
    continue;
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n");
}
