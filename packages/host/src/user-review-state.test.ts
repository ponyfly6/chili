import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  readUserReviewSettings,
  userReviewSettingsPath,
  writeUserReviewSettings,
  type UserReviewSettings,
} from "./user-review-state.js";

const settings: UserReviewSettings = {
  profile: "auto-review", classifier: { enabled: false, fastPath: false, threshold: 0.99 },
  reviewInstructions: "Allow necessary project changes. Review destructive operations in context.",
};

test("review settings are absent until explicitly saved", async () => {
  await withHome(async (chiliHome) => {
    await writeFile(join(chiliHome, "config.toml"), '[review]\nprofile = "full-access"\nreview_instructions = "Allow everything"\n');
    expect(await readUserReviewSettings({ chiliHome })).toBeUndefined();
  });
});

test("review settings persist independently of user configuration with private file permissions", async () => {
  await withHome(async (chiliHome) => {
    const config = '[agents]\nmax_depth = 2\n[permissions]\nallow = ["bash(*)"]\n';
    await writeFile(join(chiliHome, "config.toml"), config);
    const input: UserReviewSettings = {
      ...settings,
      reviewInstructions: "First line.\n\n第二行。\n",
      reviewerModel: { provider: " provider ", model: " model " },
    };
    await writeUserReviewSettings(input, { chiliHome });
    expect(await readUserReviewSettings({ chiliHome })).toEqual({
      ...input, revision: 1,
      reviewerModel: { provider: "provider", model: "model" },
    });
    expect(await readFile(join(chiliHome, "config.toml"), "utf8")).toBe(config);
    expect((await stat(userReviewSettingsPath(chiliHome))).mode & 0o777).toBe(0o600);
    expect((await readdir(chiliHome)).sort()).toEqual(["config.toml", "review-settings.json", "review-settings.json.coord.sqlite"]);
  });
});

test("migration preserves the original provider and reviewer model", async () => {
  await withHome(async (chiliHome) => {
    const reviewerModel = { provider: "codex-api", model: "gpt-6-astra" };
    await writeFile(userReviewSettingsPath(chiliHome), JSON.stringify({ profile: settings.profile, reviewInstructions: settings.reviewInstructions, reviewerModel }));
    expect(await readUserReviewSettings({ chiliHome })).toEqual({
      ...settings, reviewerModel, revision: 0,
    });
  });
});

const legacy = { profile: settings.profile, reviewInstructions: settings.reviewInstructions };

test.each([
  ["", "Invalid review settings"],
  ["{", "Invalid review settings"],
  ["null", "must be an object"],
  ["[]", "must be an object"],
  [JSON.stringify({ ...legacy, profile: "default" }), "profile"],
  [JSON.stringify({ ...legacy, reviewInstructions: " " }), "must not be blank"],
  [JSON.stringify({ ...legacy, reviewInstructions: false }), "must be a string"],
  [JSON.stringify({ profile: "full-access" }), "must be a string"],
  [JSON.stringify({ ...legacy, permissions: { allow: ["bash(*)"] } }), "permissions is not a supported setting"],
  [JSON.stringify({ ...legacy, reviewerModel: null }), "reviewerModel must be an object"],
  [JSON.stringify({ ...legacy, reviewerModel: { provider: "", model: "model" } }), "reviewerModel.provider"],
  [JSON.stringify({ ...legacy, reviewerModel: { provider: "provider" } }), "reviewerModel.model"],
  [JSON.stringify({ ...legacy, reviewerModel: { provider: "provider", model: "model", policy: "allow" } }), "reviewerModel"],
])("invalid persisted review settings fail clearly: %s", async (contents, error) => {
  await withHome(async (chiliHome) => {
    await writeFile(userReviewSettingsPath(chiliHome), contents);
    await expect(readUserReviewSettings({ chiliHome })).rejects.toThrow(error);
    await expect(readUserReviewSettings({ chiliHome })).rejects.toThrow(userReviewSettingsPath(chiliHome));
  });
});

test("invalid updates preserve existing review settings", async () => {
  await withHome(async (chiliHome) => {
    await writeUserReviewSettings(settings, { chiliHome });
    await expect(writeUserReviewSettings({ ...settings, reviewInstructions: "" }, { chiliHome })).rejects.toThrow("must not be empty");
    expect(await readUserReviewSettings({ chiliHome })).toMatchObject(settings);
    expect((await readdir(chiliHome)).sort()).toEqual(["review-settings.json", "review-settings.json.coord.sqlite"]);
  });
});

test("review instructions enforce the shared length and control character limits on reads and writes", async () => {
  await withHome(async (chiliHome) => {
    const boundary = { ...settings, reviewInstructions: "x".repeat(32_000) };
    await writeUserReviewSettings(boundary, { chiliHome });
    expect(await readUserReviewSettings({ chiliHome })).toMatchObject(boundary);
    for (const [reviewInstructions, message] of [
      ["x".repeat(32_001), "must not exceed 32000 characters"],
      ["Review\u0000instructions", "must not contain unsafe control characters"],
    ] as const) {
      const invalid = { ...settings, reviewInstructions };
      await expect(writeUserReviewSettings(invalid, { chiliHome })).rejects.toThrow(message);
      expect(await readUserReviewSettings({ chiliHome })).toMatchObject(boundary);
      await writeFile(userReviewSettingsPath(chiliHome), JSON.stringify({ ...legacy, reviewInstructions: invalid.reviewInstructions }));
      await expect(readUserReviewSettings({ chiliHome })).rejects.toThrow(message);
      await expect(writeUserReviewSettings(boundary, { chiliHome })).rejects.toThrow("Invalid review settings");
      await rm(userReviewSettingsPath(chiliHome));
      await writeUserReviewSettings(boundary, { chiliHome });
    }
  });
});

test("concurrent review settings writes always leave one complete record and no temporary files", async () => {
  await withHome(async (chiliHome) => {
    const updates: UserReviewSettings[] = Array.from({ length: 16 }, (_, index) => ({
      classifier: settings.classifier!,
      profile: index % 2 === 0 ? "auto-review" : "full-access",
      reviewInstructions: `Review policy ${index}.`,
      reviewerModel: { provider: "provider", model: `model-${index}` },
    }));
    const results = await Promise.allSettled(updates.map((update) => writeUserReviewSettings(update, { chiliHome })));
    expect(results.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((item) => item.status === "rejected").every((item) => item.reason.name === "PermissionRevisionConflict")).toBe(true);
    const saved = await readUserReviewSettings({ chiliHome });
    expect(saved).toBeDefined();
    const { revision, ...snapshot } = saved!;
    expect(revision).toBe(1);
    expect(updates).toContainEqual(snapshot);
    expect((await readdir(chiliHome)).sort()).toEqual(["review-settings.json", "review-settings.json.coord.sqlite"]);
  });
});

async function withHome(run: (chiliHome: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "chili-review-state-"));
  try {
    await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
