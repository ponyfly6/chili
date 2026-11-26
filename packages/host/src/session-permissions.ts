import type { PermissionWriteCondition, RuntimePermissionDefaults, RuntimeSandboxBackendStatus, RuntimeSessionLoopbackScope, RuntimeSessionPermissions, RuntimePermissionProfileId, RuntimePermissionUpdateOptions, SessionId } from "@chili/protocol";
import { parsePermissionWriteCondition, SESSION_LOOPBACK_MACOS_NOTE, timestampNow } from "@chili/protocol";
import { SessionAccessError, SessionInputConflictError, type ObservableEventStore, type SqliteEventStore } from "@chili/store";
import { assertSupportedPermissionProfile, runtimePermissionConfig, type ReviewSettings } from "./approval.js";
import {
  consumeMigrationNotice, currentDefaults, initializePermissionDefaults, snapshotOf, updatePermissionDefaults,
} from "./user-review-state.js";

/** A root session's mode change, reported after it is durable (design §2.2 step 5). */
export interface PermissionModeChange {
  rootSessionId: SessionId;
  previous: RuntimePermissionProfileId;
  next: RuntimePermissionProfileId;
  /** Session loopback before and after (design §5, N4); turning it off reclaims dependent process trees. */
  loopback?: { previous: boolean; next: boolean };
}

/** What session loopback opens on a sandbox backend: macOS cannot confine a listener to loopback yet. */
export function sessionLoopbackScope(backend: Pick<RuntimeSandboxBackendStatus, "backend" | "available"> | undefined): RuntimeSessionLoopbackScope | undefined {
  if (!backend?.available) return undefined;
  if (backend.backend === "macos-seatbelt") return { connect: true, listen: false, note: SESSION_LOOPBACK_MACOS_NOTE };
  // Decisions §8: the switch only connects on every platform; listening is a per-command request.
  if (backend.backend === "linux-bwrap") return { connect: true, listen: false };
  return undefined;
}

export interface HostPermissionProfileControl {
  settings(sessionId: SessionId): Promise<ReviewSettings>;
  /** Prompt text only; falls back to the personal default for a session not recorded yet. */
  promptSettings(sessionId: SessionId): Promise<ReviewSettings>;
  get(): RuntimePermissionDefaults;
  set(profile: RuntimePermissionProfileId, options?: RuntimePermissionUpdateOptions, condition?: PermissionWriteCondition): Promise<RuntimePermissionDefaults>;
  setDefaults(profile: RuntimePermissionProfileId | undefined, options: RuntimePermissionUpdateOptions, condition: PermissionWriteCondition): Promise<RuntimePermissionDefaults>;
  getSession(rootSessionId: SessionId): Promise<RuntimeSessionPermissions>;
  setSession(rootSessionId: SessionId, profile: RuntimePermissionProfileId, condition: PermissionWriteCondition): Promise<RuntimeSessionPermissions>;
  /** Turns session loopback on or off for this root only; off is reported after dependent trees are reclaimed. */
  setSessionLoopback(rootSessionId: SessionId, enabled: boolean, condition: PermissionWriteCondition): Promise<RuntimeSessionPermissions>;
  consumeMigrationNotice(): Promise<boolean>;
  /** Re-probe the restricted-mode Bash backend; later reads report the result (design §10). */
  refreshBackendStatus(): Promise<RuntimeSandboxBackendStatus | undefined>;
}

const MAX_BACKEND_REASON_CHARS = 500;

/** Probe text reaches every client; keep it one bounded, control-free line. */
function displayBackendStatus(status: RuntimeSandboxBackendStatus): RuntimeSandboxBackendStatus {
  const reason = status.disabledReason?.replace(/[\u0000-\u001f\u007f\s]+/gu, " ").trim().slice(0, MAX_BACKEND_REASON_CHARS);
  return { backend: status.backend.slice(0, 200), available: status.available, ...(reason ? { disabledReason: reason } : {}) };
}

export async function createPermissionProfileControl(chiliHome: string, store: SqliteEventStore, events: ObservableEventStore, initialMode?: RuntimePermissionProfileId,
  install: {
    priorInstall?: boolean;
    onChanged?: (change?: PermissionModeChange) => Promise<void>;
    /** Probes the restricted-mode Bash backend; omitted when the host has none to report. */
    backendStatus?: () => Promise<RuntimeSandboxBackendStatus>;
  } = {}) {
  await initializePermissionDefaults(chiliHome, { priorInstall: install.priorInstall === true });
  const defaults = () => currentDefaults(chiliHome);
  /** The tightening (process cleanup) of each root's latest mode change, while it runs. */
  const changesInFlight = new Map<SessionId, Promise<void>>();
  // Cached so the synchronous defaults read can report the last probe.
  let backend: RuntimeSandboxBackendStatus | undefined;
  let probing: Promise<RuntimeSandboxBackendStatus | undefined> | undefined;
  const refreshBackendStatus = (): Promise<RuntimeSandboxBackendStatus | undefined> => {
    if (!install.backendStatus) return Promise.resolve(undefined);
    probing ??= install.backendStatus().then((status) => (backend = displayBackendStatus(status)), () => backend)
      .finally(() => { probing = undefined; });
    return probing;
  };
  const withBackend = <T extends object>(value: T): T => backend ? { ...value, backendCapabilities: backend } : value;
  const config = (file: ReturnType<typeof defaults>): RuntimePermissionDefaults => withBackend({
    ...runtimePermissionConfig(file), revision: file.revision, globalRevision: file.globalRevision,
    classifier: file.classifier, migrationNoticePending: !file.migrationNoticeShown,
  });

  async function ensure(rootSessionId: SessionId) {
    if (store.rootSessionId(rootSessionId) !== rootSessionId) throw new SessionAccessError(rootSessionId);
    const existing = store.permissionEvent(rootSessionId);
    if (existing) return existing;
    const snapshot = defaults().migratedDefault;
    try {
      await events.append({ id: crypto.randomUUID(), type: "session.permission_mode_changed", sessionId: rootSessionId, time: timestampNow(),
        payload: { sessionId: rootSessionId, sessionOnly: true, mode: snapshot.profile, source: "migrated-default", snapshot, expectedRevision: 0, revision: 1 } });
    } catch (error) {
      if (!(error instanceof SessionInputConflictError) || !store.permissionEvent(rootSessionId)) throw error;
    }
    return store.permissionEvent(rootSessionId)!;
  }

  async function settings(sessionId: SessionId): Promise<ReviewSettings> {
    const event = await ensure(store.rootSessionId(sessionId));
    return { ...event.snapshot, rootSessionId: event.sessionId, revision: event.revision, globalRevision: defaults().globalRevision };
  }

  /** Prompt text only: a session not yet recorded falls back to the personal default. Gates never use this. */
  async function promptSettings(sessionId: SessionId): Promise<ReviewSettings> {
    // `allowMissing` returns the id itself only when that session row is absent.
    if (store.rootSessionId(sessionId, true) === sessionId && !store.hasSession(sessionId)) {
      const file = defaults();
      return { ...snapshotOf(file), revision: 0, globalRevision: file.globalRevision };
    }
    return settings(sessionId);
  }

  const sessionConfig = (event: Pick<Awaited<ReturnType<typeof ensure>>, "snapshot" | "sessionId" | "revision">): RuntimeSessionPermissions => {
    const scope = sessionLoopbackScope(backend);
    return withBackend({
      ...runtimePermissionConfig(event.snapshot), rootSessionId: event.sessionId, revision: event.revision,
      classifier: event.snapshot.classifier, globalRevision: defaults().globalRevision,
      allowSessionLoopback: event.snapshot.allowSessionLoopback === true, ...(scope ? { sessionLoopback: scope } : {}),
    });
  };

  async function setDefaults(profile: RuntimePermissionProfileId | undefined, options: RuntimePermissionUpdateOptions, condition?: PermissionWriteCondition) {
    if (profile !== undefined) assertSupportedPermissionProfile(profile);
    const fence = condition ? parsePermissionWriteCondition(condition) : { expectedRevision: defaults().revision };
    const updated = config(await updatePermissionDefaults(chiliHome, profile, options, fence));
    await install.onChanged?.();
    return updated;
  }

  /** One CAS-fenced snapshot change of a root session: its mode or its session loopback. */
  async function updateSession(rootSessionId: SessionId, change: { profile?: RuntimePermissionProfileId; allowSessionLoopback?: boolean }, input: PermissionWriteCondition) {
    const condition = parsePermissionWriteCondition(input);
    store.assertSessionOwnership(rootSessionId);
    const current = await ensure(rootSessionId);
    const profile = change.profile ?? current.snapshot.profile;
    const loopback = change.allowSessionLoopback ?? current.snapshot.allowSessionLoopback === true;
    const matches = (prior: NonNullable<ReturnType<typeof store.permissionEvent>>) => prior.expectedRevision === condition.expectedRevision
      && prior.mode === profile && (prior.snapshot.allowSessionLoopback === true) === loopback;
    const replay = () => {
      const prior = store.permissionEvent(rootSessionId, condition.idempotencyKey);
      if (prior && !matches(prior)) throw new SessionInputConflictError("Permission idempotency key already used");
      return prior;
    };
    const receipt = replay();
    // A retried request reports success only after the original change's tightening completed.
    if (receipt) { await changesInFlight.get(rootSessionId); return sessionConfig(receipt); }
    const { allowSessionLoopback: _previous, ...base } = current.snapshot;
    const snapshot = { ...base, profile, ...(loopback ? { allowSessionLoopback: true } : {}) };
    const payload = { sessionId: rootSessionId, sessionOnly: true as const, mode: profile, source: "session" as const,
      snapshot, ...condition, revision: condition.expectedRevision + 1 };
    try {
      await events.append({ type: "session.permission_mode_changed", id: crypto.randomUUID(), sessionId: rootSessionId, time: timestampNow(), payload });
    } catch (error) {
      if (!(error instanceof SessionInputConflictError)) throw error;
      const prior = replay();
      if (!prior) throw error;
      await changesInFlight.get(rootSessionId);
      return sessionConfig(prior);
    }
    // Awaited: a tightening is only reported after processes beyond the new boundary are gone.
    const change$ = Promise.resolve(install.onChanged?.({ rootSessionId, previous: current.snapshot.profile, next: profile,
      loopback: { previous: current.snapshot.allowSessionLoopback === true, next: loopback } }));
    changesInFlight.set(rootSessionId, change$);
    try { await change$; } finally { if (changesInFlight.get(rootSessionId) === change$) changesInFlight.delete(rootSessionId); }
    return sessionConfig(payload);
  }

  return {
    settings,
    promptSettings,
    setDefaults,
    newSnapshot(profile?: RuntimePermissionProfileId) {
      const snapshot = snapshotOf(defaults());
      snapshot.profile = profile ?? initialMode ?? snapshot.profile;
      assertSupportedPermissionProfile(snapshot.profile);
      return snapshot;
    },
    consumeMigrationNotice: () => consumeMigrationNotice(chiliHome),
    refreshBackendStatus,
    get: () => {
      void refreshBackendStatus();
      return config(defaults());
    },
    async set(profile: RuntimePermissionProfileId, options: RuntimePermissionUpdateOptions = {}, condition?: PermissionWriteCondition) {
      return setDefaults(profile, options, condition);
    },
    async getSession(rootSessionId: SessionId) {
      store.assertSessionOwnership(rootSessionId);
      const event = await ensure(rootSessionId);
      // Never wait for a probe here: session creation and turns read this too.
      void refreshBackendStatus();
      return sessionConfig(event);
    },
    async setSession(rootSessionId: SessionId, profile: RuntimePermissionProfileId, input: PermissionWriteCondition) {
      assertSupportedPermissionProfile(profile);
      return updateSession(rootSessionId, { profile }, input);
    },
    async setSessionLoopback(rootSessionId: SessionId, enabled: boolean, input: PermissionWriteCondition) {
      if (typeof enabled !== "boolean") throw new TypeError("allowSessionLoopback must be a boolean");
      // Turning it on needs a backend that can enforce it; turning it off always works.
      if (enabled && !sessionLoopbackScope(await refreshBackendStatus() ?? backend)) {
        throw new SessionInputConflictError("Session loopback needs a working sandbox backend on this host (macOS Seatbelt or Linux bwrap).");
      }
      return updateSession(rootSessionId, { allowSessionLoopback: enabled }, input);
    },
  };
}
