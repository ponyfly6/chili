import { isAbsolute } from "node:path";
import { isIP } from "node:net";
import { z } from "zod";
import type { PermissionTargets } from "@chili/tools";

const path = z.string().refine((s) => isAbsolute(s) && !s.includes("\0"));
const endpoint = {
  protocol: z.enum(["tcp", "udp"]),
  port: z.number().int().min(1).max(65535),
  operation: z.enum(["connect", "listen"]),
};

export const mcpPermissions = z.strictObject({
  network: z.array(z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("loopback"), ...endpoint }),
    z.strictObject({ kind: z.literal("lan"), address: z.string().refine((s) => isIP(s) !== 0), ...endpoint }),
    z.strictObject({ kind: z.literal("unix_socket"), path }),
    z.strictObject({ kind: z.literal("internet"), purpose: z.string().optional(), domains: z.array(z.string()).optional() }),
  ])).default([]),
  write: z.array(z.strictObject({ path, kind: z.enum(["file", "tree"]) })).default([]),
}).transform((p): PermissionTargets => ({
  write: p.write,
  network: p.network.map((target) => target.kind !== "internet" ? target : {
    kind: target.kind, ...(target.purpose ? { purpose: target.purpose } : {}), ...(target.domains ? { domains: target.domains } : {}),
  }),
}));
