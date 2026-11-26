/**
 * Before anything imports Chili: point CHILI_HOME and HOME at a fresh
 * temporary root and refuse to run if either still names the real home
 * directory (taken from the password database, not from $HOME).
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, relative, isAbsolute } from "node:path";

export interface IsolatedHome {
  root: string;
  chiliHome: string;
  home: string;
  cleanup(): void;
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function realUserHome(): string {
  try { return realpathSync(userInfo().homedir); } catch { return userInfo().homedir; }
}

export function assertNotRealHome(paths: Record<string, string | undefined>): void {
  const real = realUserHome();
  for (const [name, value] of Object.entries(paths)) {
    if (!value) throw new Error(`conformance: ${name} is not set`);
    let resolved = value;
    try { resolved = realpathSync(value); } catch { /* not created yet */ }
    if (inside(resolved, real) || inside(real, resolved)) {
      throw new Error(`conformance: refusing to run with ${name}=${value}, which overlaps the real home directory ${real}`);
    }
  }
}

export function isolateHome(): IsolatedHome {
  // Linux sandboxes see host /tmp only at /run/chili/host-tmp; keep HOME at a path they can read.
  const base = process.env.CHILI_CONFORMANCE_TMP ?? (process.platform === "linux" ? "/var/tmp" : tmpdir());
  const root = realpathSync(mkdtempSync(join(base, "chili-conformance-home-")));
  const home = join(root, "home");
  const chiliHome = join(home, ".chili");
  mkdirSync(chiliHome, { recursive: true });
  process.env.HOME = home;
  process.env.CHILI_HOME = chiliHome;
  process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig");
  delete process.env.CHILI_AUTH_FILE;
  // The classifier must not pick up a real key from the environment or a .env.local.
  delete process.env.OPENAI_API_KEY;
  assertNotRealHome({ HOME: process.env.HOME, CHILI_HOME: process.env.CHILI_HOME });
  return { root, chiliHome, home, cleanup: () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } } };
}
