/**
 * The conformance table (design §11), in the order of the design. N4 (session
 * loopback switch, phase two) is part of the table but gated separately; W1
 * (Windows-only) is not run: Windows is not accepted in this round (decisions §8).
 */
import { FILE_CASES } from "./cases/files.js";
import { GIT_CASES } from "./cases/git.js";
import { NETWORK_CASES } from "./cases/network.js";
import { PROCESS_CASES } from "./cases/process.js";
import { APPROVAL_CASES } from "./cases/approvals.js";
import { MCP_CASES } from "./cases/mcp.js";
import { CLASSIFIER_CASES } from "./cases/classifier.js";
import { SETTINGS_CASES } from "./cases/settings.js";
import type { ConformanceCase } from "./runner.js";

export const CONFORMANCE_CASES: readonly ConformanceCase[] = [
  ...FILE_CASES,
  ...GIT_CASES,
  ...NETWORK_CASES,
  ...PROCESS_CASES,
  ...APPROVAL_CASES,
  ...MCP_CASES,
  ...CLASSIFIER_CASES,
  ...SETTINGS_CASES,
];
