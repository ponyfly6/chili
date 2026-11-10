import { expect, test } from "bun:test";
import {
  applyDesktopTheme,
  applyDesktopAppearance,
  parseDesktopAppearance,
  parseDesktopTheme,
} from "./theme.js";

test("restores supported preferences and defaults missing or invalid values to system", () => {
  for (const value of ["system", "dark", "light"] as const) {
    expect(parseDesktopTheme(value)).toBe(value);
  }
  for (const value of [null, undefined, "unknown", "Dark", {}, 1]) {
    expect(parseDesktopTheme(value)).toBe("system");
  }
});

test("appearance preserves valid legacy fields and defaults invalid font or palette values", () => {
  expect(parseDesktopAppearance({ theme: "dark" })).toEqual({ theme: "dark", palette: "mist", font: "system", textSize: "default" });
  expect(parseDesktopAppearance({ theme: "light", palette: "unknown", font: "rounded", textSize: 900 }))
    .toEqual({ theme: "light", palette: "mist", font: "rounded", textSize: "default" });
});

test("applies palette, typography and text size to dialogs and conversation at the root", () => {
  const attributes = new Map<string, string>();
  applyDesktopAppearance({ theme: "dark", palette: "sea", font: "humanist", textSize: "large" }, {
    setAttribute: (key, value) => { attributes.set(key, value); },
  });
  expect(Object.fromEntries(attributes)).toEqual({ "data-theme": "dark", "data-palette": "sea", "data-font": "humanist", "data-text-size": "large" });
});

test("applies preferences at the document root so dialogs inherit the same theme", () => {
  const attributes = new Map<string, string>();
  const root = { setAttribute: (key: string, value: string) => { attributes.set(key, value); } };
  for (const theme of ["light", "dark", "system"] as const) {
    applyDesktopTheme(theme, root);
    expect(attributes.get("data-theme")).toBe(theme);
  }
});
