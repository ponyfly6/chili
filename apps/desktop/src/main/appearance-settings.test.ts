import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_DESKTOP_APPEARANCE } from "../shared/appearance.js";
import { DesktopAppearanceSettings } from "./appearance-settings.js";

test("theme saves survive immediate restart and use a private settings file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chili-appearance-"));
  const path = join(directory, "appearance-settings.json");
  try {
    const settings = new DesktopAppearanceSettings(path);
    expect(await settings.initialize()).toMatchObject({ theme: "system" });
    for (const theme of ["light", "dark", "system"] as const) {
      expect(await settings.set({ theme })).toMatchObject({ theme });
      expect(await new DesktopAppearanceSettings(path).initialize()).toMatchObject({ theme });
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ ...DEFAULT_DESKTOP_APPEARANCE, theme });
    }
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("rapid theme selections save in order and reads wait for the last selection", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chili-appearance-"));
  const path = join(directory, "appearance-settings.json");
  try {
    const settings = new DesktopAppearanceSettings(path);
    await settings.initialize();
    const first = settings.set({ theme: "light" });
    const second = settings.set({ theme: "dark" });
    const third = settings.set({ theme: "system" });
    expect(await settings.get()).toMatchObject({ theme: "system" });
    expect((await Promise.all([first, second, third])).map((value) => value.theme)).toEqual(["light", "dark", "system"]);
    expect(await new DesktopAppearanceSettings(path).initialize()).toMatchObject({ theme: "system" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("invalid saved settings fall back to system and can be replaced", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chili-appearance-"));
  const path = join(directory, "appearance-settings.json");
  try {
    for (const invalid of ["broken", "null", '{"theme":"unknown"}', "{}"]) {
      await writeFile(path, invalid);
      const settings = new DesktopAppearanceSettings(path);
      expect(await settings.initialize()).toMatchObject({ theme: "system" });
      expect(await settings.set({ theme: "light" })).toMatchObject({ theme: "light" });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a failed write retains the saved theme and allows a later retry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chili-appearance-"));
  const blocked = join(directory, "blocked");
  try {
    await writeFile(blocked, "file prevents directory creation");
    const settings = new DesktopAppearanceSettings(join(blocked, "appearance-settings.json"));
    await settings.initialize();
    await expect(settings.set({ theme: "dark" })).rejects.toThrow();
    expect(await settings.get()).toMatchObject({ theme: "system" });
    await rm(blocked);
    expect(await settings.set({ theme: "light" })).toMatchObject({ theme: "light" });
    expect(await settings.get()).toMatchObject({ theme: "light" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("theme-only files migrate and rapid partial updates preserve every appearance field", async () => {
  const directory = await mkdtemp(join(tmpdir(), "chili-appearance-"));
  const path = join(directory, "appearance-settings.json");
  try {
    await writeFile(path, JSON.stringify({ theme: "dark" }));
    const settings = new DesktopAppearanceSettings(path);
    expect(await settings.initialize()).toEqual({ ...DEFAULT_DESKTOP_APPEARANCE, theme: "dark" });
    const operations = [settings.set({ palette: "paper" }), settings.set({ font: "rounded" }), settings.set({ textSize: "large" })];
    const expected = { theme: "dark", palette: "paper", font: "rounded", textSize: "large" } as const;
    expect(await settings.get()).toEqual(expected);
    await Promise.all(operations);
    expect(await new DesktopAppearanceSettings(path).initialize()).toEqual(expected);
    const copy = await settings.get();
    copy.palette = "sea";
    expect(await settings.get()).toEqual(expected);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
