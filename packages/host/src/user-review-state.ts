import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { link, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_CLASSIFIER_SETTINGS, RUNTIME_PERMISSION_PROFILE_IDS, parseRuntimeClassifierSettings,
  parseRuntimeEnum, parseRuntimeNonNegativeInteger, parseRuntimeRecord, parseRuntimeReviewInstructions,
  parseRuntimePermissionUpdateOptions, type PermissionWriteCondition, type RuntimePermissionSnapshot,
  type RuntimePermissionUpdateOptions,
} from "@chili/protocol";
import { defaultChiliHome, withFileLock } from "@chili/providers";
import { DEFAULT_REVIEW_INSTRUCTIONS } from "./approval.js";

export interface UserReviewSettings extends Omit<RuntimePermissionSnapshot, "classifier"> {
  classifier?: RuntimePermissionSnapshot["classifier"];
  revision?: number;
}
export interface UserReviewSettingsOptions { chiliHome?: string; expectedRevision?: number }

interface DefaultsFile extends RuntimePermissionSnapshot {
  schemaVersion: 2;
  revision: number;
  globalRevision: number;
  migratedDefault: RuntimePermissionSnapshot;
  migrationNoticeShown: boolean;
  // Hashes bound the size of each receipt and avoid retaining historical policy text.
  receipts: Record<string, string>;
}

export function userReviewSettingsPath(chiliHome = defaultChiliHome()): string {
  return join(chiliHome, "review-settings.json");
}

export function snapshotOf(settings: UserReviewSettings): RuntimePermissionSnapshot {
  return {
    profile: settings.profile, reviewInstructions: settings.reviewInstructions,
    ...(settings.reviewerModel ? { reviewerModel: { ...settings.reviewerModel } } : {}),
    classifier: { ...(settings.classifier ?? DEFAULT_CLASSIFIER_SETTINGS) },
  };
}

function parseSnapshot(record: Record<string, unknown>, path: string): RuntimePermissionSnapshot {
  const profile = parseRuntimeEnum(record.profile, RUNTIME_PERMISSION_PROFILE_IDS, path + ".profile");
  const reviewInstructions = parseRuntimeReviewInstructions(record.reviewInstructions, path + ".reviewInstructions");
  if (record.reviewerModel === null) throw new Error(path + ".reviewerModel must be an object");
  const { reviewerModel } = parseRuntimePermissionUpdateOptions(
    record.reviewerModel === undefined ? {} : { reviewerModel: record.reviewerModel }, path);
  return { profile, reviewInstructions, ...(reviewerModel ? { reviewerModel } : {}),
    classifier: parseRuntimeClassifierSettings(record.classifier === undefined ? DEFAULT_CLASSIFIER_SETTINGS : record.classifier, path + ".classifier") };
}

function parseFile(raw: string, path: string): DefaultsFile {
  try {
    const record = parseRuntimeRecord(JSON.parse(raw), path);
    const v2 = record.schemaVersion === 2;
    if (record.schemaVersion !== undefined && record.schemaVersion !== 1 && !v2) throw new Error("Unsupported schemaVersion");
    const fields = ["schemaVersion", "profile", "reviewInstructions", "reviewerModel"];
    if (v2) fields.push("classifier", "revision", "globalRevision", "migratedDefault", "migrationNoticeShown", "receipts");
    for (const field of Object.keys(record)) if (!fields.includes(field)) throw new Error(path + "." + field + " is not a supported setting");
    if (v2 && record.classifier === undefined) throw new Error("Missing v2 classifier settings");
    const snapshot = parseSnapshot(record, path);
    if (record.migrationNoticeShown !== undefined && typeof record.migrationNoticeShown !== "boolean") throw new Error("Invalid migration notice flag");
    const receipts = record.receipts === undefined ? {} : parseRuntimeRecord(record.receipts, path + ".receipts");
    for (const [key, value] of Object.entries(receipts)) {
      if (!/^[a-f0-9]{64}$/.test(key) || typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("Invalid permission receipt");
    }
    return { ...snapshot, schemaVersion: 2,
      revision: parseRuntimeNonNegativeInteger(record.revision === undefined ? 0 : record.revision, path + ".revision"),
      globalRevision: parseRuntimeNonNegativeInteger(record.globalRevision === undefined ? 0 : record.globalRevision, path + ".globalRevision"),
      migratedDefault: record.migratedDefault === undefined ? snapshot : parseSnapshot(parseRuntimeRecord(record.migratedDefault), path + ".migratedDefault"),
      migrationNoticeShown: record.migrationNoticeShown === true, receipts: receipts as Record<string, string> };
  } catch (error) {
    throw new Error(`Invalid review settings in ${path}: ${error instanceof Error ? error.message : "invalid JSON"}`, { cause: error });
  }
}

function rawFile(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export function currentDefaults(chiliHome: string): DefaultsFile {
  const path = userReviewSettingsPath(chiliHome);
  const raw = rawFile(path);
  if (raw !== undefined) return parseFile(raw, path);
  return freshDefaults();
}

function freshDefaults(): DefaultsFile {
  const snapshot = snapshotOf({ profile: "auto-review", reviewInstructions: DEFAULT_REVIEW_INSTRUCTIONS });
  return { ...snapshot, schemaVersion: 2, revision: 0, globalRevision: 0, migratedDefault: snapshot, migrationNoticeShown: false, receipts: {} };
}

export async function readUserReviewSettings(options: UserReviewSettingsOptions = {}): Promise<UserReviewSettings | undefined> {
  const path = userReviewSettingsPath(options.chiliHome);
  const raw = rawFile(path);
  if (raw === undefined) return undefined;
  const file = parseFile(raw, path);
  return { ...snapshotOf(file), revision: file.revision };
}

async function atomicFile(path: string, contents: string, backup = false): Promise<void> {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, contents, { mode: 0o600, flag: "wx" });
    if (backup) {
      try { await link(temp, path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    } else await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

async function mutateDefaults<T>(chiliHome: string, change: (file: DefaultsFile, created: boolean) => T): Promise<T> {
  const path = userReviewSettingsPath(chiliHome);
  return withFileLock(path + ".coord.sqlite", async () => {
    const raw = rawFile(path);
    const file = raw === undefined ? freshDefaults() : parseFile(raw, path);
    const previous = JSON.stringify(file);
    const result = change(file, raw === undefined);
    const migrate = raw === undefined || JSON.parse(raw).schemaVersion !== 2;
    if (migrate || JSON.stringify(file) !== previous) {
      if (raw !== undefined && migrate) await atomicFile(path + ".v1.bak", raw, true);
      await atomicFile(path, JSON.stringify(file, null, 2) + "\n");
    }
    return result;
  });
}

/**
 * The migration notice describes a behavior change, so a fresh install (no
 * settings file and no earlier session database) starts with it already shown.
 */
export function initializePermissionDefaults(chiliHome: string, options: { priorInstall?: boolean } = {}): Promise<void> {
  return mutateDefaults(chiliHome, (file, created) => {
    if (created && options.priorInstall !== true) file.migrationNoticeShown = true;
  });
}

export function consumeMigrationNotice(chiliHome: string): Promise<boolean> {
  return mutateDefaults(chiliHome, (file) => {
    const pending = !file.migrationNoticeShown;
    file.migrationNoticeShown = true;
    return pending;
  });
}

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }

export function updatePermissionDefaults(chiliHome: string, profile: UserReviewSettings["profile"] | undefined,
  update: RuntimePermissionUpdateOptions, condition: Pick<PermissionWriteCondition, "expectedRevision"> & { idempotencyKey?: string }): Promise<DefaultsFile> {
  return mutateDefaults(chiliHome, (file) => {
    const patch = parseRuntimePermissionUpdateOptions(update);
    const key = condition.idempotencyKey && digest(condition.idempotencyKey);
    const fingerprint = digest(JSON.stringify([condition.expectedRevision, profile, patch]));
    if (key && file.receipts[key]) {
      if (file.receipts[key] !== fingerprint) throw new PermissionRevisionConflict("Permission idempotency key already used");
      return file;
    }
    if (file.revision !== condition.expectedRevision) {
      throw new PermissionRevisionConflict("Permission defaults revision changed");
    }
    const prior = snapshotOf(file);
    const next = parseSnapshot({
      ...prior, ...patch, profile: profile ?? prior.profile,
      reviewerModel: patch.reviewerModel === null ? undefined : patch.reviewerModel ?? prior.reviewerModel,
    }, "review settings");
    if (prior.reviewInstructions !== next.reviewInstructions || JSON.stringify(prior.reviewerModel) !== JSON.stringify(next.reviewerModel)
      || JSON.stringify(prior.classifier) !== JSON.stringify(next.classifier)) file.globalRevision++;
    delete file.reviewerModel;
    Object.assign(file, next);
    file.revision++;
    if (key) file.receipts[key] = fingerprint;
    return file;
  });
}

export class PermissionRevisionConflict extends Error {
  override readonly name = "PermissionRevisionConflict";
}

export async function writeUserReviewSettings(settings: UserReviewSettings, options: UserReviewSettingsOptions = {}): Promise<void> {
  const chiliHome = options.chiliHome ?? defaultChiliHome();
  const expectedRevision = options.expectedRevision ?? settings.revision ?? currentDefaults(chiliHome).revision;
  await updatePermissionDefaults(chiliHome, settings.profile, {
    reviewInstructions: settings.reviewInstructions, reviewerModel: settings.reviewerModel ?? null,
    classifier: settings.classifier ?? { ...DEFAULT_CLASSIFIER_SETTINGS },
  }, { expectedRevision });
}
