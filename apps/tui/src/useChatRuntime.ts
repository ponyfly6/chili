import { setTimeout as delay } from "node:timers/promises";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  chatSessionView,
  RuntimeHttpError,
  type ChatApprovalRow,
  type ChatSessionView,
  type HttpRuntimeClient,
  type RuntimeSessionSummary,
} from "@chili/sdk";
import type {
  ApprovalDecisionAction,
  DelegationPolicy,
  MessageImageContent,
  RuntimeDelegationConfig,
  RuntimeMcpAddServerRequest,
  RuntimeMcpAuthRequest,
  RuntimeMcpAuthResponse,
  RuntimeMcpLogoutResponse,
  RuntimeMcpReloadResponse,
  RuntimeMcpRemoveServerResponse,
  RuntimeMcpServerDescriptor,
  RuntimeMcpStatusResponse,
  RuntimeMcpToolsResponse,
  RuntimeModelConfig,
  RuntimePermissionConfig,
  RuntimePermissionProfileId,
  RuntimeCommandCatalog,
  RuntimeSkillMention,
  ServiceTier,
  SessionId,
} from "@chili/protocol";
import { useRuntimeEvents, type RuntimeEventsState, type RuntimeTuiOptions } from "./useRuntimeEvents.js";
import type { ModelCandidate, ModelSelection, ReasoningLevel } from "./model-state.js";

export type ChatRequestStatus = "idle" | "pending" | "accepted" | "success" | "error";

export interface ChatRuntimeFeedback {
  status: ChatRequestStatus;
  message: string;
  acceptedSessionId?: SessionId;
  acceptedAgainstStatusEventId?: string | null;
}

export function acceptedFeedbackMatchesStatus(
  feedback: ChatRuntimeFeedback | undefined,
  chatView: Pick<ChatSessionView, "sessionId" | "statusEventId">,
): boolean {
  if (feedback?.status !== "accepted" || feedback.acceptedAgainstStatusEventId === undefined) return false;
  if (feedback.acceptedSessionId && chatView.sessionId && feedback.acceptedSessionId !== chatView.sessionId) return false;
  return (chatView.statusEventId ?? null) === feedback.acceptedAgainstStatusEventId;
}

export interface ChatRuntimeState extends RuntimeEventsState {
  activeSessionId?: SessionId;
  chatView: ChatSessionView;
  chatFeedback?: ChatRuntimeFeedback;
  modelCandidates?: readonly ModelCandidate[];
  modelConfig?: RuntimeModelConfig;
  delegationConfig?: RuntimeDelegationConfig;
  permissionConfig?: RuntimePermissionConfig;
  commandList?: RuntimeCommandCatalog;
  mcpStatus?: RuntimeMcpStatusResponse;
  canSubmit: boolean;
  submitBlockedReason?: string;
  submitPrompt: (text: string, options?: ChatSubmitOptions) => Promise<boolean>;
  submitCommand: (commandId: string, args: string, options?: ChatCommandSubmitOptions) => Promise<boolean>;
  setRuntimeModel?: (selection: ModelSelection) => Promise<boolean>;
  setRuntimeReasoning?: (level: ReasoningLevel) => Promise<boolean>;
  setRuntimeServiceTier?: (serviceTier: ServiceTier) => Promise<boolean>;
  setRuntimeDelegationPolicy?: (policy: DelegationPolicy) => Promise<RuntimeDelegationConfig | undefined>;
  refreshModelConfig?: () => Promise<void>;
  refreshDelegationConfig?: () => Promise<RuntimeDelegationConfig | undefined>;
  refreshPermissionConfig?: () => Promise<void>;
  reloadCommands?: () => Promise<RuntimeCommandCatalog | undefined>;
  refreshMcpStatus?: () => Promise<RuntimeMcpStatusResponse | undefined>;
  getMcpServer?: (server: string) => Promise<RuntimeMcpServerDescriptor | undefined>;
  reloadMcp?: () => Promise<RuntimeMcpReloadResponse | undefined>;
  addMcpServer?: (input: RuntimeMcpAddServerRequest) => Promise<RuntimeMcpServerDescriptor | undefined>;
  removeMcpServer?: (server: string) => Promise<RuntimeMcpRemoveServerResponse | undefined>;
  listMcpTools?: (server: string) => Promise<RuntimeMcpToolsResponse | undefined>;
  authMcpServer?: (server: string, request?: RuntimeMcpAuthRequest) => Promise<RuntimeMcpAuthResponse | undefined>;
  logoutMcpServer?: (server: string) => Promise<RuntimeMcpLogoutResponse | undefined>;
  setRuntimePermissionProfile?: (profile: RuntimePermissionProfileId) => Promise<boolean>;
  /** Session loopback of the current root conversation (design §5, N4). */
  setSessionLoopback?: (enabled: boolean) => Promise<boolean>;
  startNewSession: () => Promise<void>;
  listSessions: () => Promise<RuntimeSessionSummary[]>;
  resumeSession: (session: Pick<RuntimeSessionSummary, "id">) => Promise<boolean>;
  renameSession: (title: string) => Promise<RuntimeSessionSummary | undefined>;
  interruptActiveSession: () => Promise<void>;
  stopAgent: (agentId: string) => Promise<void>;
  resumeAgent: (agentId: string) => Promise<void>;
  /** Stop one background process, or every process of a session, owned by `sessionId`. */
  stopProcesses?: (sessionId: SessionId, processId?: string) => Promise<boolean>;
  /** Decide a human approval card of this conversation (design §6.1). */
  resolveApproval?: (approval: ChatApprovalRow, action: ApprovalDecisionAction, feedback?: string) => Promise<boolean>;
  /** Approve once an action the automatic reviewer denied; never runs it (design §6.2). */
  correctDeniedCall?: (callId: string) => Promise<boolean>;
}

export interface ChatSubmitOptions {
  modelSelection?: ModelSelection | undefined;
  reasoningLevel?: ReasoningLevel | undefined;
  serviceTier?: ServiceTier | undefined;
  displayText?: string | undefined;
  images?: readonly MessageImageContent[] | undefined;
  skillMentions?: readonly RuntimeSkillMention[] | undefined;
}

export interface ChatCommandSubmitOptions {
  modelSelection?: ModelSelection | undefined;
  reasoningLevel?: ReasoningLevel | undefined;
  serviceTier?: ServiceTier | undefined;
}

export interface UseChatRuntimeInput {
  client: HttpRuntimeClient;
  options: RuntimeTuiOptions;
}

interface McpSessionScope {
  epoch: number;
  sessionId: SessionId | undefined;
}

interface SelectedSessionScope {
  epoch: number;
  sessionId: SessionId | undefined;
  cwd?: string;
}

interface SessionRequestScope {
  epoch: number;
  sessionId: SessionId | undefined;
}

export function useChatRuntime(input: UseChatRuntimeInput): ChatRuntimeState {
  const { client, options } = input;
  const [activeSessionId, setActiveSessionId] = useState<SessionId | undefined>();
  const [sessionSelectionPending, setSessionSelectionPending] = useState(options.sessionId !== undefined);
  const sessionSelectionEpochRef = useRef(0);
  const selectedSessionScopeRef = useRef<SelectedSessionScope>({
    epoch: 0,
    sessionId: options.sessionId,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });
  const eventRuntime = useRuntimeEvents(input);
  const [submitPending, setSubmitPending] = useState(false);
  const [chatFeedback, setChatFeedback] = useState<ChatRuntimeFeedback | undefined>();
  const [modelCandidates, setModelCandidates] = useState<readonly ModelCandidate[]>([]);
  const [modelConfig, setModelConfig] = useState<RuntimeModelConfig | undefined>();
  const modelConfigEpochRef = useRef(0);
  const [delegationConfig, setDelegationConfig] = useState<RuntimeDelegationConfig | undefined>();
  const delegationConfigEpochRef = useRef(0);
  const [permissionConfig, setPermissionConfig] = useState<RuntimePermissionConfig | undefined>();
  const [commandList, setCommandList] = useState<RuntimeCommandCatalog | undefined>();
  const commandCatalogEpochRef = useRef(0);
  const [mcpStatus, setMcpStatus] = useState<RuntimeMcpStatusResponse | undefined>();
  const mcpScopeRef = useRef<McpSessionScope>({ epoch: 0, sessionId: undefined });
  const mcpStatusEpochRef = useRef(0);
  const requestAbortRefs = useRef(new Set<AbortController>());
  const refreshedForStreamingRef = useRef(false);
  const hydratedRecoveryRevisionRef = useRef(0);

  const selectActiveSession = useCallback((sessionId: SessionId | undefined, cwd?: string): void => {
    selectedSessionScopeRef.current = {
      epoch: selectedSessionScopeRef.current.epoch + 1,
      sessionId,
      ...(cwd ? { cwd } : {}),
    };
    modelConfigEpochRef.current += 1;
    commandCatalogEpochRef.current += 1;
    mcpScopeRef.current = {
      epoch: mcpScopeRef.current.epoch + 1,
      sessionId,
    };
    mcpStatusEpochRef.current += 1;
    setModelConfig(undefined);
    setModelCandidates([]);
    setCommandList(undefined);
    setMcpStatus(undefined);
    setActiveSessionId(sessionId);
  }, []);

  const invalidateSelectedSession = useCallback((sessionId?: SessionId): void => {
    selectedSessionScopeRef.current = {
      epoch: selectedSessionScopeRef.current.epoch + 1,
      sessionId,
    };
    modelConfigEpochRef.current += 1;
    delegationConfigEpochRef.current += 1;
    commandCatalogEpochRef.current += 1;
    mcpScopeRef.current = {
      epoch: mcpScopeRef.current.epoch + 1,
      sessionId,
    };
    mcpStatusEpochRef.current += 1;
  }, []);

  const captureSessionRequestScope = useCallback((
    sessionId: SessionId | undefined = selectedSessionScopeRef.current.sessionId,
  ): SessionRequestScope => ({
    epoch: selectedSessionScopeRef.current.epoch,
    sessionId,
  }), []);

  const isSessionRequestScopeCurrent = useCallback((scope: SessionRequestScope): boolean => (
    selectedSessionScopeRef.current.epoch === scope.epoch
    && selectedSessionScopeRef.current.sessionId === scope.sessionId
  ), []);

  const abortPendingRequests = useCallback((): void => {
    for (const controller of requestAbortRefs.current) controller.abort();
    requestAbortRefs.current.clear();
  }, []);

  useEffect(() => {
    const sessionId = options.sessionId;
    const epoch = ++sessionSelectionEpochRef.current;
    selectActiveSession(undefined);
    delegationConfigEpochRef.current += 1;
    setDelegationConfig(undefined);
    if (!sessionId) {
      setSessionSelectionPending(false);
      return;
    }

    const controller = new AbortController();
    requestAbortRefs.current.add(controller);
    setSessionSelectionPending(true);
    setChatFeedback({ status: "pending", message: "loading saved chat" });
    void (async () => {
      try {
        const session = requireResumableSession(await client.listSessions(), sessionId);
        if (controller.signal.aborted || sessionSelectionEpochRef.current !== epoch) return;
        await client.openSession(sessionId, controller.signal);
        if (controller.signal.aborted || sessionSelectionEpochRef.current !== epoch) return;
        const [events, messages] = await Promise.all([
          client.sessionEvents({ sessionId, limit: 5_000, signal: controller.signal }),
          client.messages(sessionId, controller.signal),
        ]);
        if (controller.signal.aborted || sessionSelectionEpochRef.current !== epoch) return;
        eventRuntime.hydrateEvents(events);
        eventRuntime.hydrateMessages(messages);
        selectActiveSession(sessionId, session.cwd);
        setChatFeedback(undefined);
      } catch (error) {
        if (
          !controller.signal.aborted
          && sessionSelectionEpochRef.current === epoch
          && !isAbortError(error)
        ) {
          setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
        }
      } finally {
        requestAbortRefs.current.delete(controller);
        if (sessionSelectionEpochRef.current === epoch) setSessionSelectionPending(false);
      }
    })();
    return () => {
      controller.abort();
      requestAbortRefs.current.delete(controller);
    };
  }, [client, options.baseUrl, options.sessionId, selectActiveSession, eventRuntime.hydrateEvents, eventRuntime.hydrateMessages]);

  useEffect(() => {
    if (!activeSessionId || eventRuntime.recoveryRevision <= hydratedRecoveryRevisionRef.current) return;
    hydratedRecoveryRevisionRef.current = eventRuntime.recoveryRevision;
    const scope = captureSessionRequestScope(activeSessionId);
    const controller = new AbortController();
    requestAbortRefs.current.add(controller);
    // Recovery snapshots intentionally bound old/large history. Refill only the
    // selected conversation once per recovery without changing its live cursor.
    void client.messages(activeSessionId, controller.signal).then((messages) => {
      if (!controller.signal.aborted && isSessionRequestScopeCurrent(scope)) eventRuntime.hydrateMessages(messages);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted && isSessionRequestScopeCurrent(scope) && !isAbortError(error)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
    }).finally(() => requestAbortRefs.current.delete(controller));
    return () => {
      controller.abort();
      requestAbortRefs.current.delete(controller);
    };
  }, [activeSessionId, captureSessionRequestScope, client, eventRuntime.hydrateMessages, eventRuntime.recoveryRevision, isSessionRequestScopeCurrent, options.baseUrl]);

  const chatView = useMemo(() => {
    const request: Parameters<typeof chatSessionView>[1] = { limit: 120, requireSession: true };
    if (activeSessionId) request.sessionId = activeSessionId;
    return chatSessionView(eventRuntime.runtimeView, request);
  }, [activeSessionId, eventRuntime.revision, eventRuntime.runtimeView]);

  const visibleSessionId = activeSessionId ?? chatView.sessionId;
  if (
    visibleSessionId
    && chatView.sessionId === visibleSessionId
    && chatView.cwd
    && selectedSessionScopeRef.current.sessionId === visibleSessionId
    && selectedSessionScopeRef.current.cwd !== chatView.cwd
  ) {
    selectedSessionScopeRef.current = {
      ...selectedSessionScopeRef.current,
      cwd: chatView.cwd,
    };
  }

  useEffect(() => {
    setChatFeedback((current) => {
      if (current?.status !== "accepted" || current.acceptedAgainstStatusEventId === undefined) return current;
      if (current.acceptedSessionId && !chatView.sessionId) return current;
      return acceptedFeedbackMatchesStatus(current, chatView)
        ? current
        : undefined;
    });
  }, [chatView.sessionId, chatView.statusEventId]);

  useEffect(() => {
    if (sessionSelectionPending || !chatView.sessionId || activeSessionId === chatView.sessionId) return;
    selectActiveSession(chatView.sessionId, chatView.cwd);
  }, [activeSessionId, chatView.cwd, chatView.sessionId, selectActiveSession, sessionSelectionPending]);

  useEffect(() => {
    if (activeSessionId !== undefined || sessionSelectionPending) return;
    const sessionId = chatView.sessionId;
    if (mcpScopeRef.current.sessionId === sessionId) return;
    mcpScopeRef.current = {
      epoch: mcpScopeRef.current.epoch + 1,
      sessionId,
    };
    mcpStatusEpochRef.current += 1;
    setMcpStatus(undefined);
  }, [activeSessionId, chatView.sessionId, sessionSelectionPending]);

  const running = chatView.status === "running" || chatView.status === "waiting_for_approval" || chatView.status === "cancelling";
  const canSubmit = !sessionSelectionPending && !submitPending && !running && chatView.pendingApprovals.length === 0;

  const withAbort = useCallback(<T,>(run: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const controller = new AbortController();
    requestAbortRefs.current.add(controller);
    return run(controller.signal).finally(() => {
      requestAbortRefs.current.delete(controller);
    });
  }, []);

  const captureMcpScope = useCallback((): McpSessionScope => mcpScopeRef.current, []);
  const isMcpScopeCurrent = useCallback((scope: McpSessionScope): boolean => (
    mcpScopeRef.current.epoch === scope.epoch
    && mcpScopeRef.current.sessionId === scope.sessionId
  ), []);

  const refreshModelConfigForSession = useCallback(async (sessionIdOverride?: SessionId): Promise<void> => {
    const sessionId = sessionIdOverride ?? activeSessionId ?? chatView.sessionId;
    const sessionScope = sessionId ? captureSessionRequestScope(sessionId) : undefined;
    if (sessionScope && !isSessionRequestScopeCurrent(sessionScope)) return;
    const epoch = ++modelConfigEpochRef.current;
    try {
      await withAbort(async (signal) => {
        const models = await client.listModels();
        if (
          signal.aborted
          || modelConfigEpochRef.current !== epoch
          || (sessionScope !== undefined && !isSessionRequestScopeCurrent(sessionScope))
        ) return;
        if (!sessionId) {
          setModelConfig(undefined);
          setModelCandidates(models);
          return;
        }
        const config = await client.getModelConfig({ sessionId, signal });
        if (
          signal.aborted
          || modelConfigEpochRef.current !== epoch
          || !sessionScope
          || !isSessionRequestScopeCurrent(sessionScope)
        ) return;
        setModelConfig(config);
        setModelCandidates(config.models.length > 0 ? config.models : models);
      });
    } catch (error) {
      if (
        !isAbortError(error)
        && modelConfigEpochRef.current === epoch
        && (sessionScope === undefined || isSessionRequestScopeCurrent(sessionScope))
      ) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
    }
  }, [activeSessionId, captureSessionRequestScope, chatView.sessionId, client, isSessionRequestScopeCurrent, options.baseUrl, withAbort]);

  const refreshModelConfig = useCallback(async (): Promise<void> => {
    await refreshModelConfigForSession();
  }, [refreshModelConfigForSession]);

  useEffect(() => {
    void refreshModelConfig();
  }, [refreshModelConfig]);

  const refreshDelegationConfigForSession = useCallback(async (
    sessionIdOverride?: SessionId,
  ): Promise<RuntimeDelegationConfig | undefined> => {
    const sessionId = sessionIdOverride ?? activeSessionId ?? chatView.sessionId;
    if (!sessionId) {
      delegationConfigEpochRef.current += 1;
      setDelegationConfig(undefined);
      return undefined;
    }
    const sessionScope = captureSessionRequestScope(sessionId);
    if (!isSessionRequestScopeCurrent(sessionScope)) return undefined;
    const epoch = ++delegationConfigEpochRef.current;
    try {
      const config = await withAbort((signal) => client.getDelegationConfig({ sessionId, signal }));
      if (
        delegationConfigEpochRef.current === epoch
        && isSessionRequestScopeCurrent(sessionScope)
      ) {
        setDelegationConfig(config);
        return config;
      }
      return undefined;
    } catch (error) {
      if (!isAbortError(error) && isSessionRequestScopeCurrent(sessionScope)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return undefined;
    }
  }, [activeSessionId, captureSessionRequestScope, chatView.sessionId, client, isSessionRequestScopeCurrent, options.baseUrl, withAbort]);

  const refreshDelegationConfig = useCallback(async (): Promise<RuntimeDelegationConfig | undefined> => {
    return refreshDelegationConfigForSession();
  }, [refreshDelegationConfigForSession]);

  useEffect(() => {
    void refreshDelegationConfig();
  }, [refreshDelegationConfig]);

  const refreshPermissionConfig = useCallback(async (): Promise<void> => {
    const sessionId = activeSessionId ?? chatView.sessionId;
    const scope = captureSessionRequestScope(sessionId);
    try {
      const config = await withAbort<RuntimePermissionConfig>((signal) => sessionId ? client.getSessionPermissions({ sessionId, signal }) : client.getPermissionDefaults({ signal }));
      if (isSessionRequestScopeCurrent(scope)) setPermissionConfig(config);
    } catch (error) {
      if (!isAbortError(error) && isSessionRequestScopeCurrent(scope)) setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
    }
  }, [activeSessionId, chatView.sessionId, captureSessionRequestScope, isSessionRequestScopeCurrent, client, options.baseUrl, withAbort]);

  useEffect(() => {
    void refreshPermissionConfig();
  }, [refreshPermissionConfig]);

  const refreshCommands = useCallback(async (): Promise<RuntimeCommandCatalog | undefined> => {
    const epoch = ++commandCatalogEpochRef.current;
    const sessionId = activeSessionId ?? chatView.sessionId;
    try {
      return await withAbort(async (signal) => {
        const commands = await client.listCommands({ ...(sessionId ? { sessionId } : {}), signal });
        if (!signal.aborted && commandCatalogEpochRef.current === epoch) setCommandList(commands);
        return commands;
      });
    } catch (error) {
      if (!isAbortError(error) && commandCatalogEpochRef.current === epoch) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return undefined;
    }
  }, [activeSessionId, chatView.sessionId, client, options.baseUrl, withAbort]);

  useEffect(() => {
    void refreshCommands();
  }, [refreshCommands]);

  const reloadCommands = useCallback(async (): Promise<RuntimeCommandCatalog | undefined> => {
    const epoch = ++commandCatalogEpochRef.current;
    const sessionId = activeSessionId ?? chatView.sessionId;
    try {
      return await withAbort(async (signal) => {
        const commands = await client.reloadCommands({ ...(sessionId ? { sessionId } : {}), signal });
        if (!signal.aborted && commandCatalogEpochRef.current === epoch) setCommandList(commands);
        return commands;
      });
    } catch (error) {
      if (!isAbortError(error) && commandCatalogEpochRef.current === epoch) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return undefined;
    }
  }, [activeSessionId, chatView.sessionId, client, options.baseUrl, withAbort]);

  const refreshMcpStatusForScope = useCallback(async (
    scope: McpSessionScope,
  ): Promise<RuntimeMcpStatusResponse | undefined> => {
    if (!isMcpScopeCurrent(scope)) return undefined;
    const statusEpoch = ++mcpStatusEpochRef.current;
    try {
      return await withAbort(async (signal) => {
        const status = await client.mcpStatus({
          ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
          signal,
        });
        if (signal.aborted || !isMcpScopeCurrent(scope)) return undefined;
        if (mcpStatusEpochRef.current === statusEpoch) {
          setMcpStatus(status);
        }
        return status;
      });
    } catch (error) {
      if (
        !isAbortError(error)
        && isMcpScopeCurrent(scope)
        && mcpStatusEpochRef.current === statusEpoch
      ) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return undefined;
    }
  }, [client, isMcpScopeCurrent, options.baseUrl, withAbort]);

  const refreshMcpStatus = useCallback(async (): Promise<RuntimeMcpStatusResponse | undefined> => {
    return refreshMcpStatusForScope(captureMcpScope());
  }, [captureMcpScope, refreshMcpStatusForScope]);

  useEffect(() => {
    void refreshMcpStatus();
  }, [activeSessionId, chatView.sessionId, refreshMcpStatus]);

  useEffect(() => {
    if (eventRuntime.connection.status !== "streaming") {
      refreshedForStreamingRef.current = false;
      return;
    }
    if (refreshedForStreamingRef.current) return;
    refreshedForStreamingRef.current = true;
    setChatFeedback((current) => current?.status === "error" ? undefined : current);
    void refreshModelConfig();
    void refreshDelegationConfig();
    void refreshPermissionConfig();
    void refreshCommands();
    void refreshMcpStatus();
  }, [refreshCommands, refreshDelegationConfig, refreshMcpStatus, refreshModelConfig, refreshPermissionConfig, eventRuntime.connection.status]);

  const getMcpServer = useCallback(async (server: string): Promise<RuntimeMcpServerDescriptor | undefined> => {
    const scope = captureMcpScope();
    const statusEpoch = ++mcpStatusEpochRef.current;
    try {
      return await withAbort(async (signal) => {
        const descriptor = await client.mcpServer({
          server,
          ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
          signal,
        });
        if (signal.aborted || !isMcpScopeCurrent(scope)) return undefined;
        if (mcpStatusEpochRef.current === statusEpoch) {
          setMcpStatus((current) => upsertMcpServer(current, descriptor));
        }
        return descriptor;
      });
    } catch (error) {
      if (
        !isAbortError(error)
        && isMcpScopeCurrent(scope)
        && mcpStatusEpochRef.current === statusEpoch
      ) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return undefined;
    }
  }, [captureMcpScope, client, isMcpScopeCurrent, options.baseUrl, withAbort]);

  const reloadMcp = useCallback(async (): Promise<RuntimeMcpReloadResponse | undefined> => {
    const scope = captureMcpScope();
    const statusEpoch = ++mcpStatusEpochRef.current;
    setChatFeedback({ status: "pending", message: "reloading MCP" });
    try {
      const result = await withAbort(async (signal) => client.reloadMcp({
        ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
        signal,
      }));
      if (!isMcpScopeCurrent(scope)) return undefined;
      if (mcpStatusEpochRef.current === statusEpoch) {
        setMcpStatus(statusFromMcpServers(result.servers));
        setChatFeedback({ status: "success", message: "MCP reloaded" });
      }
      return result;
    } catch (error) {
      if (
        !isAbortError(error)
        && isMcpScopeCurrent(scope)
        && mcpStatusEpochRef.current === statusEpoch
      ) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return undefined;
    }
  }, [captureMcpScope, client, isMcpScopeCurrent, options.baseUrl, withAbort]);

  const addMcpServer = useCallback(async (server: RuntimeMcpAddServerRequest): Promise<RuntimeMcpServerDescriptor | undefined> => {
    const scope = captureMcpScope();
    mcpStatusEpochRef.current += 1;
    setChatFeedback({ status: "pending", message: "adding MCP server" });
    try {
      const descriptor = await withAbort(async (signal) => client.addMcpServer({ ...server, signal }));
      if (!isMcpScopeCurrent(scope)) return undefined;
      await refreshMcpStatusForScope(scope);
      if (!isMcpScopeCurrent(scope)) return undefined;
      setChatFeedback({ status: "success", message: "MCP server added" });
      return descriptor;
    } catch (error) {
      if (!isAbortError(error) && isMcpScopeCurrent(scope)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return undefined;
    }
  }, [captureMcpScope, client, isMcpScopeCurrent, options.baseUrl, refreshMcpStatusForScope, withAbort]);

  const removeMcpServer = useCallback(async (server: string): Promise<RuntimeMcpRemoveServerResponse | undefined> => {
    const scope = captureMcpScope();
    mcpStatusEpochRef.current += 1;
    setChatFeedback({ status: "pending", message: "removing MCP server" });
    try {
      const result = await withAbort(async (signal) => client.removeMcpServer({ server, signal }));
      if (!isMcpScopeCurrent(scope)) return undefined;
      if (result.removed) {
        await refreshMcpStatusForScope(scope);
      }
      if (!isMcpScopeCurrent(scope)) return undefined;
      setChatFeedback({ status: "success", message: result.removed ? "MCP server removed" : "MCP server was not found" });
      return result;
    } catch (error) {
      if (!isAbortError(error) && isMcpScopeCurrent(scope)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return undefined;
    }
  }, [captureMcpScope, client, isMcpScopeCurrent, options.baseUrl, refreshMcpStatusForScope, withAbort]);

  const listMcpTools = useCallback(async (server: string): Promise<RuntimeMcpToolsResponse | undefined> => {
    const scope = captureMcpScope();
    try {
      const result = await withAbort(async (signal) => client.listMcpTools({
        server,
        ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
        signal,
      }));
      return isMcpScopeCurrent(scope) ? result : undefined;
    } catch (error) {
      if (!isAbortError(error) && isMcpScopeCurrent(scope)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return undefined;
    }
  }, [captureMcpScope, client, isMcpScopeCurrent, options.baseUrl, withAbort]);

  const authMcpServer = useCallback(async (server: string, request: RuntimeMcpAuthRequest = {}): Promise<RuntimeMcpAuthResponse | undefined> => {
    const scope = captureMcpScope();
    mcpStatusEpochRef.current += 1;
    setChatFeedback({ status: "pending", message: "authenticating MCP server" });
    try {
      const result = await withAbort(async (signal) => client.authMcpServer({ server, ...request, ...(scope.sessionId ? { sessionId: scope.sessionId } : {}), signal }));
      if (!isMcpScopeCurrent(scope)) return undefined;
      setChatFeedback({ status: "success", message: result.status === "pending" ? "MCP auth pending" : `MCP auth ${result.status}` });
      void refreshMcpStatusForScope(scope);
      if (result.status === "pending") {
        void withAbort(async (signal) => {
          const deadline = Date.now() + 305_000;
          while (isMcpScopeCurrent(scope) && Date.now() < deadline) {
            await delay(1_000, undefined, { signal });
            if (!isMcpScopeCurrent(scope)) return;
            const state = await client.mcpServer({ server, ...(scope.sessionId ? { sessionId: scope.sessionId } : {}), signal });
            if (!isMcpScopeCurrent(scope)) return;
            if (state.auth?.error) throw new Error(state.auth.error);
            if (state.auth?.authenticated) {
              await refreshMcpStatusForScope(scope);
              if (isMcpScopeCurrent(scope)) setChatFeedback({ status: "success", message: `MCP ${server} authenticated` });
              return;
            }
          }
        }).catch((error: unknown) => {
          if (!isAbortError(error) && isMcpScopeCurrent(scope)) setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
        });
      }
      return result;
    } catch (error) {
      if (!isAbortError(error) && isMcpScopeCurrent(scope)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return undefined;
    }
  }, [captureMcpScope, client, isMcpScopeCurrent, options.baseUrl, refreshMcpStatusForScope, withAbort]);

  const logoutMcpServer = useCallback(async (server: string): Promise<RuntimeMcpLogoutResponse | undefined> => {
    const scope = captureMcpScope();
    mcpStatusEpochRef.current += 1;
    setChatFeedback({ status: "pending", message: "logging out MCP server" });
    try {
      const result = await withAbort(async (signal) => client.logoutMcpServer({ server, ...(scope.sessionId ? { sessionId: scope.sessionId } : {}), signal }));
      if (!isMcpScopeCurrent(scope)) return undefined;
      setChatFeedback({ status: "success", message: result.loggedOut ? "MCP server logged out" : "MCP server had no auth session" });
      void refreshMcpStatusForScope(scope);
      return result;
    } catch (error) {
      if (!isAbortError(error) && isMcpScopeCurrent(scope)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return undefined;
    }
  }, [captureMcpScope, client, isMcpScopeCurrent, options.baseUrl, refreshMcpStatusForScope, withAbort]);

  const ensureSession = useCallback(async (signal: AbortSignal): Promise<{ sessionId: SessionId }> => {
    if (sessionSelectionPending) throw new Error("Wait for the requested session to finish loading.");
    let sessionId = activeSessionId ?? chatView.sessionId;
    if (!sessionId) {
      const created = await client.createSession({
        ...(options.cwd ? { cwd: options.cwd } : {}),
        signal,
      });
      sessionId = created.sessionId;
      selectActiveSession(sessionId, options.cwd);
    }
    if (!sessionId) throw new Error("Unable to determine a session.");
    return { sessionId };
  }, [activeSessionId, chatView.sessionId, client, options.cwd, selectActiveSession, sessionSelectionPending]);

  const setRuntimeDelegationPolicy = useCallback(async (
    policy: DelegationPolicy,
  ): Promise<RuntimeDelegationConfig | undefined> => {
    if (sessionSelectionPending) {
      setChatFeedback({ status: "error", message: "Wait for the requested session to finish loading." });
      return undefined;
    }
    try {
      const updated = await withAbort(async (signal) => {
        let sessionId = activeSessionId ?? chatView.sessionId;
        if (!sessionId) {
          const created = await client.createSession({
            ...(options.cwd ? { cwd: options.cwd } : {}),
            signal,
          });
          sessionId = created.sessionId;
          selectActiveSession(sessionId, options.cwd);
        }
        if (!sessionId) throw new Error("Unable to determine a session.");
        const sessionScope = captureSessionRequestScope(sessionId);
        if (!isSessionRequestScopeCurrent(sessionScope)) return undefined;
        const epoch = ++delegationConfigEpochRef.current;
        const config = await client.setDelegationPolicy({
          sessionId,
          policy,
          signal,
        });
        if (signal.aborted || !isSessionRequestScopeCurrent(sessionScope)) return undefined;
        return { config, epoch, sessionScope };
      });
      if (!updated || !isSessionRequestScopeCurrent(updated.sessionScope)) return undefined;
      if (delegationConfigEpochRef.current === updated.epoch) setDelegationConfig(updated.config);
      setChatFeedback({ status: "success", message: `agent delegation ${policy}` });
      return updated.config;
    } catch (error) {
      if (!isAbortError(error)) setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      return undefined;
    }
  }, [activeSessionId, captureSessionRequestScope, chatView.sessionId, client, isSessionRequestScopeCurrent, options.baseUrl, options.cwd, selectActiveSession, sessionSelectionPending, withAbort]);

  const submitPrompt = useCallback(async (text: string, submitOptions: ChatSubmitOptions = {}): Promise<boolean> => {
    const trimmed = text.trim();
    if (!trimmed || sessionSelectionPending || submitPending || running || chatView.pendingApprovals.length > 0) return false;
    const acceptedAgainstStatusEventId = chatView.statusEventId ?? null;
    let requestScope = captureSessionRequestScope();
    setSubmitPending(true);
    setChatFeedback({ status: "pending", message: "sending prompt" });
    try {
      const accepted = await withAbort(async (signal) => {
        let sessionId = activeSessionId ?? chatView.sessionId;
        const executionCwd = chatView.cwd
          ?? (sessionId === undefined ? options.cwd : undefined);
        if (!sessionId) {
          const created = await client.createSession({
            ...(options.cwd ? { cwd: options.cwd } : {}),
            signal,
          });
          sessionId = created.sessionId;
          selectActiveSession(sessionId, options.cwd);
        }
        if (!sessionId) {
          throw new Error("Unable to determine a session for this prompt.");
        }
        const sessionScope = captureSessionRequestScope(sessionId);
        requestScope = sessionScope;
        if (!isSessionRequestScopeCurrent(sessionScope)) return undefined;
        const request = {
          sessionId,
          text: trimmed,
          ...(submitOptions.displayText ? { displayText: submitOptions.displayText } : {}),
          ...(executionCwd ? { cwd: executionCwd } : {}),
          ...(submitOptions.modelSelection ? { modelSelection: submitOptions.modelSelection } : {}),
          ...(submitOptions.reasoningLevel ? { reasoningLevel: submitOptions.reasoningLevel } : {}),
          ...(submitOptions.serviceTier ? { serviceTier: submitOptions.serviceTier } : {}),
          ...(submitOptions.images && submitOptions.images.length > 0 ? { images: [...submitOptions.images] } : {}),
          ...(submitOptions.skillMentions && submitOptions.skillMentions.length > 0 ? { skillMentions: [...submitOptions.skillMentions] } : {}),
          signal,
        };
        await client.submitPromptAsync(request);
        if (signal.aborted || !isSessionRequestScopeCurrent(sessionScope)) return undefined;
        return { sessionId, sessionScope };
      });
      if (!accepted || !isSessionRequestScopeCurrent(accepted.sessionScope)) return false;
      setChatFeedback({
        status: "accepted",
        message: "prompt queued",
        acceptedSessionId: accepted.sessionId,
        acceptedAgainstStatusEventId,
      });
      return true;
    } catch (error) {
      if (!isAbortError(error) && isSessionRequestScopeCurrent(requestScope)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return false;
    } finally {
      setSubmitPending(false);
    }
  }, [activeSessionId, captureSessionRequestScope, chatView.cwd, chatView.pendingApprovals.length, chatView.sessionId, chatView.statusEventId, client, isSessionRequestScopeCurrent, options.baseUrl, options.cwd, running, selectActiveSession, sessionSelectionPending, submitPending, withAbort]);

  const submitCommand = useCallback(async (
    commandId: string,
    args: string,
    submitOptions: ChatCommandSubmitOptions = {},
  ): Promise<boolean> => {
    const normalizedCommandId = commandId.trim();
    if (!normalizedCommandId || sessionSelectionPending || submitPending || running || chatView.pendingApprovals.length > 0) return false;
    const acceptedAgainstStatusEventId = chatView.statusEventId ?? null;
    let requestScope = captureSessionRequestScope();
    setSubmitPending(true);
    setChatFeedback({ status: "pending", message: "sending command" });
    try {
      const accepted = await withAbort(async (signal) => {
        let sessionId = activeSessionId ?? chatView.sessionId;
        const executionCwd = chatView.cwd
          ?? (sessionId === undefined ? options.cwd : undefined);
        if (!sessionId) {
          const created = await client.createSession({
            ...(options.cwd ? { cwd: options.cwd } : {}),
            signal,
          });
          sessionId = created.sessionId;
          selectActiveSession(sessionId, options.cwd);
        }
        if (!sessionId) {
          throw new Error("Unable to determine a session for this command.");
        }
        const sessionScope = captureSessionRequestScope(sessionId);
        requestScope = sessionScope;
        if (!isSessionRequestScopeCurrent(sessionScope)) return undefined;
        await client.submitCommandAsync({
          sessionId,
          commandId: normalizedCommandId,
          ...(args.trim().length > 0 ? { args: args.trim() } : {}),
          ...(executionCwd ? { cwd: executionCwd } : {}),
          ...(submitOptions.modelSelection ? { modelSelection: submitOptions.modelSelection } : {}),
          ...(submitOptions.reasoningLevel ? { reasoningLevel: submitOptions.reasoningLevel } : {}),
          ...(submitOptions.serviceTier ? { serviceTier: submitOptions.serviceTier } : {}),
          signal,
        });
        if (signal.aborted || !isSessionRequestScopeCurrent(sessionScope)) return undefined;
        return { sessionId, sessionScope };
      });
      if (!accepted || !isSessionRequestScopeCurrent(accepted.sessionScope)) return false;
      setChatFeedback({
        status: "accepted",
        message: "command queued",
        acceptedSessionId: accepted.sessionId,
        acceptedAgainstStatusEventId,
      });
      return true;
    } catch (error) {
      if (!isAbortError(error) && isSessionRequestScopeCurrent(requestScope)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return false;
    } finally {
      setSubmitPending(false);
    }
  }, [activeSessionId, captureSessionRequestScope, chatView.cwd, chatView.pendingApprovals.length, chatView.sessionId, chatView.statusEventId, client, isSessionRequestScopeCurrent, options.baseUrl, options.cwd, running, selectActiveSession, sessionSelectionPending, submitPending, withAbort]);

  const setRuntimeModel = useCallback(async (selection: ModelSelection): Promise<boolean> => {
    let mutationScope = captureSessionRequestScope();
    try {
      const updated = await withAbort(async (signal) => {
        const session = await ensureSession(signal);
        const sessionScope = captureSessionRequestScope(session.sessionId);
        mutationScope = sessionScope;
        if (!isSessionRequestScopeCurrent(sessionScope)) return undefined;
        await client.setModel({
          ...session,
          modelSelection: selection,
          signal,
        });
        if (signal.aborted || !isSessionRequestScopeCurrent(sessionScope)) return undefined;
        return { sessionId: session.sessionId, sessionScope };
      });
      if (!updated || !isSessionRequestScopeCurrent(updated.sessionScope)) return false;
      setChatFeedback({ status: "success", message: "model selected" });
      await refreshModelConfigForSession(updated.sessionId);
      return true;
    } catch (error) {
      if (!isAbortError(error) && isSessionRequestScopeCurrent(mutationScope)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return false;
    }
  }, [captureSessionRequestScope, client, ensureSession, isSessionRequestScopeCurrent, options.baseUrl, refreshModelConfigForSession, withAbort]);

  const setRuntimeReasoning = useCallback(async (level: ReasoningLevel): Promise<boolean> => {
    let mutationScope = captureSessionRequestScope();
    try {
      const updated = await withAbort(async (signal) => {
        const session = await ensureSession(signal);
        const sessionScope = captureSessionRequestScope(session.sessionId);
        mutationScope = sessionScope;
        if (!isSessionRequestScopeCurrent(sessionScope)) return undefined;
        await client.setReasoning({
          ...session,
          reasoningLevel: level,
          signal,
        });
        if (signal.aborted || !isSessionRequestScopeCurrent(sessionScope)) return undefined;
        return { sessionId: session.sessionId, sessionScope };
      });
      if (!updated || !isSessionRequestScopeCurrent(updated.sessionScope)) return false;
      setChatFeedback({ status: "success", message: "thinking level selected" });
      await refreshModelConfigForSession(updated.sessionId);
      return true;
    } catch (error) {
      if (!isAbortError(error) && isSessionRequestScopeCurrent(mutationScope)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return false;
    }
  }, [captureSessionRequestScope, client, ensureSession, isSessionRequestScopeCurrent, options.baseUrl, refreshModelConfigForSession, withAbort]);

  const setRuntimeServiceTier = useCallback(async (serviceTier: ServiceTier): Promise<boolean> => {
    let mutationScope = captureSessionRequestScope();
    try {
      const updated = await withAbort(async (signal) => {
        const session = await ensureSession(signal);
        const sessionScope = captureSessionRequestScope(session.sessionId);
        mutationScope = sessionScope;
        if (!isSessionRequestScopeCurrent(sessionScope)) return undefined;
        await client.setServiceTier({
          ...session,
          serviceTier,
          signal,
        });
        if (signal.aborted || !isSessionRequestScopeCurrent(sessionScope)) return undefined;
        return { sessionId: session.sessionId, sessionScope };
      });
      if (!updated || !isSessionRequestScopeCurrent(updated.sessionScope)) return false;
      setChatFeedback({ status: "success", message: serviceTier === "fast" ? "fast mode enabled" : "standard mode selected" });
      await refreshModelConfigForSession(updated.sessionId);
      return true;
    } catch (error) {
      if (!isAbortError(error) && isSessionRequestScopeCurrent(mutationScope)) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return false;
    }
  }, [captureSessionRequestScope, client, ensureSession, isSessionRequestScopeCurrent, options.baseUrl, refreshModelConfigForSession, withAbort]);

  const setRuntimePermissionProfile = useCallback(async (profile: RuntimePermissionProfileId): Promise<boolean> => {
    try {
      const updated = await withAbort(async (signal) => {
        const { sessionId } = await ensureSession(signal);
        const scope = captureSessionRequestScope(sessionId);
        if (!isSessionRequestScopeCurrent(scope)) return false;
        const current = permissionConfig?.rootSessionId === sessionId ? permissionConfig : await client.getSessionPermissions({ sessionId, signal });
        if (current.revision === undefined) throw new Error("Upgrade the runtime before changing session permissions.");
        const config = await client.setSessionPermissions({ sessionId, profile, expectedRevision: current.revision, idempotencyKey: crypto.randomUUID(), signal });
        if (signal.aborted || !isSessionRequestScopeCurrent(scope)) return false;
        setPermissionConfig(config);
        return true;
      });
      if (!updated) return false;
      setChatFeedback({ status: "success", message: "permissions updated" });
      return true;
    } catch (error) {
      if (!isAbortError(error)) setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      return false;
    }
  }, [client, ensureSession, permissionConfig, captureSessionRequestScope, isSessionRequestScopeCurrent, options.baseUrl, withAbort]);

  const setSessionLoopback = useCallback(async (enabled: boolean): Promise<boolean> => {
    try {
      const updated = await withAbort(async (signal) => {
        const { sessionId } = await ensureSession(signal);
        const scope = captureSessionRequestScope(sessionId);
        if (!isSessionRequestScopeCurrent(scope)) return false;
        const current = permissionConfig?.rootSessionId === sessionId ? permissionConfig : await client.getSessionPermissions({ sessionId, signal });
        if (current.revision === undefined) throw new Error("Upgrade the runtime before changing session permissions.");
        // Off returns only after commands that relied on it have been stopped.
        const config = await client.setSessionPermissions({ sessionId, allowSessionLoopback: enabled, expectedRevision: current.revision, idempotencyKey: crypto.randomUUID(), signal });
        if (signal.aborted || !isSessionRequestScopeCurrent(scope)) return false;
        setPermissionConfig(config);
        return true;
      });
      if (!updated) return false;
      setChatFeedback({ status: "success", message: enabled ? "session loopback on" : "session loopback off" });
      return true;
    } catch (error) {
      if (!isAbortError(error)) setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      return false;
    }
  }, [client, ensureSession, permissionConfig, captureSessionRequestScope, isSessionRequestScopeCurrent, options.baseUrl, withAbort]);

  const interruptActiveSession = useCallback(async () => {
    if (!activeSessionId) return;
    setChatFeedback({ status: "pending", message: "interrupting session" });
    try {
      await withAbort((signal) => client.interruptSession({
        sessionId: activeSessionId,
        reason: "Interrupted from TUI",
        signal,
      }));
      setChatFeedback({ status: "success", message: "interrupt sent" });
    } catch (error) {
      if (!isAbortError(error)) setChatFeedback({ status: "error", message: toError(error).message });
    }
  }, [activeSessionId, client, withAbort]);

  const startNewSession = useCallback(async () => {
    const sessionSelectionEpoch = ++sessionSelectionEpochRef.current;
    abortPendingRequests();
    setSessionSelectionPending(true);
    setSubmitPending(false);
    setChatFeedback(undefined);
    selectActiveSession(undefined);
    delegationConfigEpochRef.current += 1;
    setDelegationConfig(undefined);
    try {
      const created = await withAbort((signal) => client.createSession({
        ...(options.cwd ? { cwd: options.cwd } : {}),
        signal,
      }));
      if (sessionSelectionEpochRef.current !== sessionSelectionEpoch) return;
      selectActiveSession(created.sessionId, options.cwd);
      await refreshDelegationConfigForSession(created.sessionId);
      if (sessionSelectionEpochRef.current === sessionSelectionEpoch) setChatFeedback(undefined);
    } catch (error) {
      if (
        sessionSelectionEpochRef.current === sessionSelectionEpoch
        && !isAbortError(error)
      ) {
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
    } finally {
      if (sessionSelectionEpochRef.current === sessionSelectionEpoch) setSessionSelectionPending(false);
    }
  }, [abortPendingRequests, client, options.baseUrl, options.cwd, refreshDelegationConfigForSession, selectActiveSession, withAbort]);

  const listSessions = useCallback(async (): Promise<RuntimeSessionSummary[]> => {
    try {
      return await client.listSessions();
    } catch (error) {
      if (!isAbortError(error)) setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      throw error;
    }
  }, [client, options.baseUrl]);

  const resumeSession = useCallback(async (
    session: Pick<RuntimeSessionSummary, "id">,
  ): Promise<boolean> => {
    if (running) {
      setChatFeedback({ status: "error", message: "Cannot resume another session while the current session is running." });
      return false;
    }
    const previousScope = {
      sessionId: activeSessionId ?? chatView.sessionId,
      cwd: chatView.cwd,
    };
    const sessionSelectionEpoch = ++sessionSelectionEpochRef.current;
    abortPendingRequests();
    invalidateSelectedSession(session.id);
    setSessionSelectionPending(true);
    setSubmitPending(false);
    setChatFeedback({ status: "pending", message: "loading saved chat" });
    try {
      const resumable = requireResumableSession(await client.listSessions(), session.id);
      if (sessionSelectionEpochRef.current !== sessionSelectionEpoch) return false;
      await withAbort((signal) => client.openSession(session.id, signal));
      if (sessionSelectionEpochRef.current !== sessionSelectionEpoch) return false;
      const [events, messages] = await withAbort((signal) => Promise.all([
        client.sessionEvents({ sessionId: session.id, limit: 5_000, signal }),
        client.messages(session.id, signal),
      ]));
      if (sessionSelectionEpochRef.current !== sessionSelectionEpoch) return false;
      eventRuntime.hydrateEvents(events);
      eventRuntime.hydrateMessages(messages);
      selectActiveSession(session.id, resumable.cwd);
      await refreshDelegationConfigForSession(session.id);
      if (sessionSelectionEpochRef.current !== sessionSelectionEpoch) return false;
      setChatFeedback({ status: "success", message: "saved chat resumed" });
      return true;
    } catch (error) {
      if (
        sessionSelectionEpochRef.current === sessionSelectionEpoch
        && !isAbortError(error)
      ) {
        invalidateSelectedSession(previousScope.sessionId);
        selectedSessionScopeRef.current = {
          ...selectedSessionScopeRef.current,
          sessionId: previousScope.sessionId,
          ...(previousScope.cwd ? { cwd: previousScope.cwd } : {}),
        };
        setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      }
      return false;
    } finally {
      if (sessionSelectionEpochRef.current === sessionSelectionEpoch) setSessionSelectionPending(false);
    }
  }, [abortPendingRequests, activeSessionId, chatView.cwd, chatView.sessionId, client, invalidateSelectedSession, options.baseUrl, refreshDelegationConfigForSession, running, selectActiveSession, eventRuntime.hydrateEvents, eventRuntime.hydrateMessages, withAbort]);

  const renameSession = useCallback(async (title: string): Promise<RuntimeSessionSummary | undefined> => {
    setChatFeedback({ status: "pending", message: "renaming saved chat" });
    try {
      const renamed = await withAbort(async (signal) => {
        const session = await ensureSession(signal);
        return client.renameSession({ ...session, title, signal });
      });
      setChatFeedback({ status: "success", message: `renamed to ${renamed.title ?? title}` });
      return renamed;
    } catch (error) {
      if (!isAbortError(error)) setChatFeedback({ status: "error", message: runtimeErrorMessage(error, options.baseUrl) });
      return undefined;
    }
  }, [client, ensureSession, options.baseUrl, withAbort]);

  useEffect(() => () => {
    sessionSelectionEpochRef.current += 1;
    selectedSessionScopeRef.current = {
      epoch: selectedSessionScopeRef.current.epoch + 1,
      sessionId: undefined,
    };
    modelConfigEpochRef.current += 1;
    mcpScopeRef.current = {
      epoch: mcpScopeRef.current.epoch + 1,
      sessionId: mcpScopeRef.current.sessionId,
    };
    mcpStatusEpochRef.current += 1;
    for (const controller of requestAbortRefs.current) controller.abort();
    requestAbortRefs.current.clear();
  }, []);

  const stopAgent = useCallback(async (agentId: string): Promise<void> => {
    const sessionId = selectedSessionScopeRef.current.sessionId;
    if (!sessionId) throw new Error("Start a session before stopping an agent.");
    await client.stopAgent({ sessionId, agentId });
  }, [client]);

  const resumeAgent = useCallback(async (agentId: string): Promise<void> => {
    const sessionId = selectedSessionScopeRef.current.sessionId;
    if (!sessionId) throw new Error("Start a session before resuming an agent.");
    await client.resumeAgent({ sessionId, agentId });
  }, [client]);

  // While this TUI shows a root conversation it is that conversation's
  // interactive approval client; the host closes cards nobody can answer.
  const approvalRootSessionId = activeSessionId ?? chatView.sessionId;
  useEffect(() => {
    if (!approvalRootSessionId || typeof client.attachApprovalClient !== "function") return;
    const controller = new AbortController();
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          await client.attachApprovalClient({ interactive: true, rootSessionId: approvalRootSessionId, kind: "tui", signal: controller.signal });
        } catch (error) {
          // Not a writable root here, or a host without approvals: stop. Otherwise reconnect.
          if (error instanceof RuntimeHttpError && [403, 404, 501].includes(error.status)) return;
        }
        if (controller.signal.aborted) return;
        await delay(1_500, undefined, { signal: controller.signal }).catch(() => undefined);
      }
    })();
    return () => controller.abort();
  }, [approvalRootSessionId, client]);

  const resolveApproval = useCallback(async (approval: ChatApprovalRow, action: ApprovalDecisionAction, feedback?: string): Promise<boolean> => {
    const rootSessionId = approval.rootSessionId ?? activeSessionId ?? chatView.sessionId;
    const revision = approval.revision;
    if (!rootSessionId || revision === undefined || !approval.card) {
      setChatFeedback({ status: "error", message: "This approval cannot be decided here." });
      return false;
    }
    setChatFeedback({ status: "pending", message: "submitting approval decision" });
    try {
      await withAbort((signal) => client.resolveApproval({
        rootSessionId,
        approvalId: approval.id,
        revision,
        action,
        ...(feedback === undefined ? {} : { feedback }),
        // Repeated presses of the same button are one decision.
        idempotencyKey: `tui_${approval.id}_${revision}_${action}`,
        signal,
      }));
      setChatFeedback({ status: "success", message: approvalDecisionMessage(action) });
      return true;
    } catch (error) {
      if (isAbortError(error)) return false;
      setChatFeedback({ status: "error", message: error instanceof RuntimeHttpError && error.status === 409
        ? "This approval was already decided or closed."
        : runtimeErrorMessage(error, options.baseUrl) });
      return false;
    }
  }, [activeSessionId, chatView.sessionId, client, options.baseUrl, withAbort]);

  const correctDeniedCall = useCallback(async (callId: string): Promise<boolean> => {
    const rootSessionId = activeSessionId ?? chatView.sessionId;
    if (!rootSessionId) {
      setChatFeedback({ status: "error", message: "No conversation is active." });
      return false;
    }
    try {
      await withAbort((signal) => client.correctDeniedCall({ rootSessionId, callId, signal }));
      setChatFeedback({ status: "success", message: "Approved this exact action once. Nothing ran now; only an identical call is approved, once." });
      return true;
    } catch (error) {
      if (isAbortError(error)) return false;
      setChatFeedback({ status: "error", message: error instanceof RuntimeHttpError && (error.status === 404 || error.status === 409)
        ? error.message
        : runtimeErrorMessage(error, options.baseUrl) });
      return false;
    }
  }, [activeSessionId, chatView.sessionId, client, options.baseUrl, withAbort]);

  const stopProcesses = useCallback(async (sessionId: SessionId, processId?: string): Promise<boolean> => {
    const result = processId
      ? await client.stopProcess({ sessionId, processId })
      : await client.stopSessionProcesses({ sessionId });
    return result.stopped;
  }, [client]);

  return useMemo(() => ({
    ...eventRuntime,
    stopAgent,
    resumeAgent,
    stopProcesses,
    resolveApproval,
    correctDeniedCall,
    ...(activeSessionId ? { activeSessionId } : {}),
    chatView,
    ...(chatFeedback ? { chatFeedback } : {}),
    modelCandidates,
    ...(modelConfig ? { modelConfig } : {}),
    ...(delegationConfig ? { delegationConfig } : {}),
    ...(permissionConfig ? { permissionConfig } : {}),
    ...(commandList ? { commandList } : {}),
    ...(mcpStatus ? { mcpStatus } : {}),
    canSubmit,
    submitPrompt,
    submitCommand,
    setRuntimeModel,
    setRuntimeReasoning,
    setRuntimeServiceTier,
    setRuntimeDelegationPolicy,
    refreshModelConfig,
    refreshDelegationConfig,
    refreshPermissionConfig,
    reloadCommands,
    refreshMcpStatus,
    getMcpServer,
    reloadMcp,
    addMcpServer,
    removeMcpServer,
    listMcpTools,
    authMcpServer,
    logoutMcpServer,
    setRuntimePermissionProfile,
    setSessionLoopback,
    startNewSession,
    listSessions,
    resumeSession,
    renameSession,
    interruptActiveSession,
  }), [activeSessionId, canSubmit, chatFeedback, chatView, interruptActiveSession, modelCandidates, modelConfig, delegationConfig, permissionConfig, commandList, mcpStatus, refreshModelConfig, refreshDelegationConfig, refreshPermissionConfig, reloadCommands, refreshMcpStatus, getMcpServer, reloadMcp, addMcpServer, removeMcpServer, listMcpTools, authMcpServer, logoutMcpServer, setRuntimeModel, setRuntimePermissionProfile, setSessionLoopback, setRuntimeReasoning, setRuntimeServiceTier, setRuntimeDelegationPolicy, startNewSession, listSessions, resumeSession, renameSession, submitCommand, submitPrompt, eventRuntime, stopAgent, resumeAgent, stopProcesses, resolveApproval, correctDeniedCall]);
}

function upsertMcpServer(current: RuntimeMcpStatusResponse | undefined, server: RuntimeMcpServerDescriptor): RuntimeMcpStatusResponse {
  const servers = current?.servers.filter((item) => item.name !== server.name) ?? [];
  servers.push(server);
  servers.sort((left, right) => left.name.localeCompare(right.name));
  return statusFromMcpServers(servers);
}

function statusFromMcpServers(servers: readonly RuntimeMcpServerDescriptor[]): RuntimeMcpStatusResponse {
  return {
    servers: [...servers],
    summary: {
      total: servers.length,
      running: servers.filter((server) => server.status === "running").length,
      disabled: servers.filter((server) => !server.enabled || server.status === "disabled").length,
      authRequired: servers.filter((server) => server.status === "auth_required" || server.auth?.required && !server.auth.authenticated).length,
      errored: servers.filter((server) => server.status === "error").length,
    },
  };
}

function approvalDecisionMessage(action: ApprovalDecisionAction): string {
  if (action === "allow_once") return "approved once";
  if (action === "allow_session") return "approved for this command in this session";
  if (action === "allow_always") return "approved always";
  if (action === "deny_with_feedback") return "denied with feedback; this turn will stop";
  return "approval denied";
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function requireResumableSession(
  sessions: readonly RuntimeSessionSummary[],
  sessionId: SessionId,
): RuntimeSessionSummary {
  const session = sessions.find((candidate) => candidate.id === sessionId);
  if (!session) throw new Error(`Saved chat not found: ${sessionId}`);
  if (session.status !== "active") {
    throw new Error(`Session ${sessionId} is archived and cannot be resumed.`);
  }
  if (session.agent) {
    throw new Error(`Session ${sessionId} belongs to an agent and cannot be resumed directly.`);
  }
  return session;
}

function runtimeErrorMessage(error: unknown, baseUrl: string): string {
  const message = toError(error).message;
  if (/unable to connect|fetch failed|econnrefused|connection refused/i.test(message)) {
    return `Runtime offline at ${baseUrl}. Start serve or check --url.`;
  }
  return message;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
