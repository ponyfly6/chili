import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionUsageStats } from "@chili/protocol";
import { hasSessionStats, prefetchSessionStats, useSessionStats } from "./ComposerStats.js";
import type { ControlTransport } from "./transport.js";

const stats = { sessionId: "s1" } as unknown as SessionUsageStats;

function Probe({ transport, sessionId }: { transport: ControlTransport; sessionId: string | undefined }) {
  const value = useSessionStats(transport, sessionId, 0, false);
  return <span>{value ? "stats" : "none"}</span>;
}

test("a task whose stats were prefetched shows its strip in the first frame", async () => {
  let reads = 0;
  const transport = { sessionStats: async () => { reads += 1; return stats; } } as unknown as ControlTransport;
  expect(hasSessionStats("prefetched")).toBe(false);
  expect(renderToStaticMarkup(<Probe transport={transport} sessionId="prefetched" />)).toBe("<span>none</span>");
  await prefetchSessionStats(transport, "prefetched");
  expect(reads).toBe(1);
  expect(hasSessionStats("prefetched")).toBe(true);
  expect(renderToStaticMarkup(<Probe transport={transport} sessionId="prefetched" />)).toBe("<span>stats</span>");
  expect(renderToStaticMarkup(<Probe transport={transport} sessionId={undefined} />)).toBe("<span>none</span>");
});

test("a failed prefetch remembers nothing", async () => {
  const transport = { sessionStats: async () => { throw new Error("offline"); } } as unknown as ControlTransport;
  await prefetchSessionStats(transport, "failed");
  expect(hasSessionStats("failed")).toBe(false);
});
