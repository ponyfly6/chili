import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { DEFAULT_DESKTOP_APPEARANCE, parseDesktopAppearance, type DesktopAppearance } from "../shared/appearance.js";

export class DesktopAppearanceSettings {
  private appearance: DesktopAppearance = { ...DEFAULT_DESKTOP_APPEARANCE };
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly settingsPath: string) {}

  async initialize(): Promise<DesktopAppearance> {
    try {
      const saved: unknown = JSON.parse(await readFile(this.settingsPath, "utf8"));
      this.appearance = parseDesktopAppearance(saved);
    } catch {
      this.appearance = { ...DEFAULT_DESKTOP_APPEARANCE };
    }
    return { ...this.appearance };
  }

  async get(): Promise<DesktopAppearance> {
    await this.pending;
    return { ...this.appearance };
  }

  set(patch: Partial<DesktopAppearance>): Promise<DesktopAppearance> {
    const captured = { ...patch };
    const operation = this.pending.then(async () => {
      const appearance = parseDesktopAppearance({ ...this.appearance, ...captured });
      const temporary = `${this.settingsPath}.${randomUUID()}.tmp`;
      await mkdir(dirname(this.settingsPath), { recursive: true });
      try {
        await writeFile(temporary, `${JSON.stringify(appearance)}\n`, { mode: 0o600 });
        await rename(temporary, this.settingsPath);
        this.appearance = appearance;
      } finally {
        await rm(temporary, { force: true });
      }
      return { ...appearance };
    });
    this.pending = operation.then(() => undefined, () => undefined);
    return operation;
  }
}
