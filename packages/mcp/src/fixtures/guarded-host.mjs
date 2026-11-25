import { createChiliHost } from "@chili/host";
const [cwd, chiliHome] = process.argv.slice(2);
const host = await createChiliHost({ cwd, chiliHome, model: "fake", permissionProfile: "full-access", mcpConnectMode: "eager", staleTurnRecoveryIntervalMs: false });
const { sessionId } = await host.service.createSession({ cwd });
await host.mcp.list({ cwd, sessionId });
console.log("HOST_READY");
setInterval(() => {}, 1_000);
process.on("SIGTERM", () => { void host.close().then(() => process.exit(0)); });
