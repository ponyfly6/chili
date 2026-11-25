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

/** Call once at trusted Host startup, before accepting a task cwd. */
export function resolveClassifierApiKey({ hostEnvDir, env }: {
  hostEnvDir: string; env: Readonly<NodeJS.ProcessEnv>;
}): ClassifierCredential | undefined {
  const credential = (raw?: string) => raw?.trim() ? new ClassifierCredential(raw.trim()) : undefined;
  const direct = credential(env.OPENAI_API_KEY);
  if (direct) return direct;
  if (!isAbsolute(hostEnvDir)) return undefined;
  const chiliHome = env.CHILI_HOME || join(env.HOME || homedir(), ".chili");
  const dirs = [resolve(hostEnvDir, chiliHome), hostEnvDir];
  for (const dir of dirs) {
    try {
      const found = credential(parseEnv(readFileSync(join(dir, ".env.local"), "utf8")).OPENAI_API_KEY);
      if (found) return found;
    } catch { /* Missing or unreadable Host configuration. */ }
  }
}
