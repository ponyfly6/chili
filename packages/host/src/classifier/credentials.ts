import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parseEnv } from "node:util";

/** Host-private handle. JSON serialization never includes the credential. */
export class ClassifierCredential {
  #key: string;
  constructor(key: string) { this.#key = key; }
  authorization(): string { return `Bearer ${this.#key}`; }
  appearsIn(text: string): boolean { return text.includes(this.#key); }
}

/** The source fallback exists only in the unbundled TypeScript checkout. */
function sourceRoot(): string | undefined {
  return import.meta.url.endsWith("/packages/host/src/classifier/credentials.ts")
    && !import.meta.url.includes("/$bunfs/") ? resolve(import.meta.dirname, "../../../..") : undefined;
}

/** Resolve once, using Host configuration independent of the workspace being opened. */
export function resolveClassifierApiKey({ env, chiliHome, developmentRoot = sourceRoot() }: {
  env: Readonly<NodeJS.ProcessEnv>; chiliHome?: string; developmentRoot?: string | null;
}): ClassifierCredential | undefined {
  const credential = (raw?: string) => raw?.trim() ? new ClassifierCredential(raw.trim()) : undefined;
  const direct = credential(env.OPENAI_API_KEY);
  if (direct) return direct;
  for (const dir of [chiliHome ?? env.CHILI_HOME ?? join(env.HOME || homedir(), ".chili"), developmentRoot]) {
    if (!dir || !isAbsolute(dir)) continue;
    try {
      const found = credential(parseEnv(readFileSync(join(dir, ".env.local"), "utf8")).OPENAI_API_KEY);
      if (found) return found;
    } catch { /* Missing or unreadable Host configuration. */ }
  }
}
