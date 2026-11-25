import type { PermissionWriteCondition, RuntimePermissionDefaults, RuntimeSandboxBackendStatus, RuntimeSessionPermissions, RuntimePermissionProfileId, RuntimePermissionUpdateOptions, SessionId } from "@chili/protocol";
import { parsePermissionWriteCondition, timestampNow } from "@chili/protocol";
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

  const sessionConfig = (event: Awaited<ReturnType<typeof ensure>>): RuntimeSessionPermissions => withBackend({
    ...runtimePermissionConfig(event.snapshot), rootSessionId: event.sessionId, revision: event.revision,
    classifier: event.snapshot.classifier, globalRevision: defaults().globalRevision,
  });

  async function setDefaults(profile: RuntimePermissionProfileId | undefined, options: RuntimePermissionUpdateOptions, condition?: PermissionWriteCondition) {
    if (profile !== undefined) assertSupportedPermissionProfile(profile);
    const fence = condition ? parsePermissionWriteCondition(condition) : { expectedRevision: defaults().revision };
    const updated = config(await updatePermissionDefaults(chiliHome, profile, options, fence));
    await install.onChanged?.();
    return updated;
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
      const condition = parsePermissionWriteCondition(input);
      assertSupportedPermissionProfile(profile);
      store.assertSessionOwnership(rootSessionId);
      const current = await ensure(rootSessionId);
      const replay = () => {
        const prior = store.permissionEvent(rootSessionId, condition.idempotencyKey);
        if (prior && (prior.expectedRevision !== condition.expectedRevision || prior.mode !== profile)) {
          throw new SessionInputConflictError("Permission idempotency key already used");
        }
        return prior;
      };
      const receipt = replay();
      // A retried request reports success only after the original change's tightening completed.
      if (receipt) { await changesInFlight.get(rootSessionId); return sessionConfig(receipt); }
      const payload = { sessionId: rootSessionId, sessionOnly: true as const, mode: profile, source: "session" as const,
        snapshot: { ...current.snapshot, profile }, ...condition, revision: condition.expectedRevision + 1 };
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
      const change = Promise.resolve(install.onChanged?.({ rootSessionId, previous: current.snapshot.profile, next: profile }));
      changesInFlight.set(rootSessionId, change);
      try { await change; } finally { if (changesInFlight.get(rootSessionId) === change) changesInFlight.delete(rootSessionId); }
      return sessionConfig(payload);
    },
  };
}
