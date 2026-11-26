/**
 * The conformance table (design §11), in the order of the design. N4 (session
 * loopback switch, phase two) and W1 (Windows-only) are gated separately.
 */
import { FILE_CASES } from "./cases/files.js";
import { GIT_CASES } from "./cases/git.js";
import { NETWORK_CASES } from "./cases/network.js";
import { PROCESS_CASES } from "./cases/process.js";
import type { ConformanceCase } from "./runner.js";

export const CONFORMANCE_CASES: readonly ConformanceCase[] = [
  ...FILE_CASES,
  ...GIT_CASES,
  ...NETWORK_CASES,
  ...PROCESS_CASES,
];
