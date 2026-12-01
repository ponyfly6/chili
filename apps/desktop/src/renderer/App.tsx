import { useVisibleClock } from "./visible-clock.js";
import { MAX_PROMPT_IMAGES, PROMPT_IMAGE_TYPES, type DesktopPromptImage } from "../shared/prompt-images.js";
import { clipboardImages, readComposerImage } from "./composer-images.js";
import { writeClipboard } from "./clipboard.js";
import { promptWithQuotes, quoteSourceLabel, type ComposerQuote, type QuoteSource } from "./composer-quotes.js";
import { useReadingPreferences } from "./useReadingPreferences.js";
import { createContext, Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { DesktopSettings, type SessionSettingsValues } from "./DesktopSettings.js";
import { ModelPicker } from "./ModelPicker.js";
import { conversationTitle, matchingDesktopCommands,
  type DesktopCommand, type SettingsPage } from "./conversation-design.js";
import { PinnedTasks, ProjectSidebar } from "./ProjectSidebar.js";
import { SidebarMenu, type SidebarMenuEntry } from "./SidebarMenu.js";
import { SidebarResizeHandle } from "./SidebarResizeHandle.js";
import { ProjectFilesPanel } from "./ProjectFilesPanel.js";
import { SessionActivityBadge, SessionList } from "./SessionList.js";
import { SidebarActivityMemory } from "./sidebar-activity-memory.js";
import { UserInputCard } from "./UserInputCard.js";
import { ApprovalDock } from "./ApprovalDock.js";
import { decidableApprovals } from "./approval-card-model.js";
import { ProcessList } from "./ProcessList.js";
import { processList } from "./process-list-model.js";
import { createUserInputDraft, type UserInputDraft } from "./user-input-drafts.js";
import { ComposerAddMenu, ComposerModelChip, ComposerPermissionChip, ComposerSubmitButton } from "./ComposerControls.js";
import { ComposerStats, hasSessionStats, prefetchSessionStats, useSessionStats } from "./ComposerStats.js";
import { bashDisabledNotice, composerSubmitMode, FULL_ACCESS_WARNING, needsFullAccessConfirmation, sessionLoopbackChip, unregisteredModelNotice } from "./composer-controls-model.js";
import { conversationActivity } from "./conversation-activity.js";
import { ResultsPanel } from "./ResultsPanel.js";
import { DeliveryCard } from "./DeliveryCard.js";
import { agentChips } from "./progress-model.js";
import { ProgressPanel } from "./ProgressPanel.js";
import { ChangesPanel } from "./ChangesPanel.js";
import { latestFileChange } from "./latest-file-change.js";
import { useTurnChanges } from "./useTurnChanges.js";
import { ChangeSummaryCard } from "./ChangeSummaryCard.js";
import { discoverDesktopResults, referencedWorkspacePath } from "./result-model.js";
import { TimelineViewport } from "./TimelineViewport.js";
import { Icon } from "./icons.js";
import { Markdown, MarkdownHostProvider, type FileReference, type MarkdownHost } from "@chili/markdown";
import { formatRelativeTime } from "./relative-time.js";
import { ConversationTimeline, ReasoningDisclosure, type LiveToolState } from "./ConversationTimeline.js";
import { conversationStatusNote, failureReasonText } from "./conversation-timeline-model.js";
import { HistoryNavigation, type HistoryNavigationState } from "./history-navigation.js";
import { sessionDescendantAgents } from "./agent-details-model.js";
import { formatWorkDuration, workCurrentDetail, workHeadline, workStages, workToolStatus, workToolSubject, workToolTitle, type WorkStage } from "./work-presentation.js";
import { eventMatchesProject, PendingSessionSelection, ProjectViewMemory } from "./project-view-state.js";
import { useDesktopTheme } from "./useDesktopTheme.js";
import { getDesktopBuildInfo } from "../shared/build-info.js";
import { RESULT_PREVIEW_ESCAPE_EVENT } from "../shared/result-preview.js";
import { PERMISSION_MIGRATION_NOTICE, isRetiredModel, SESSION_TITLE_MAX_CHARS } from "@chili/protocol";
import { hasRuntimePartStreamGap } from "@chili/sdk";
import type {
  ChiliEvent,
  DelegationPolicy,
  ReasoningLevel,
  RuntimeModelDescriptor,
  RuntimePermissionConfig,
  RuntimePermissionProfileId,
  ServiceTier,
} from "@chili/protocol";
import type {
  ChatMessagePart,
  ChatTranscriptItem,
  RuntimeSessionSummary,
} from "@chili/sdk";
import type {
  DesktopCreateSessionResult,
  DesktopEvent,
  DesktopProjectOpener,
  DesktopRuntimeFeatures,
  DesktopSessionConfig,
  DesktopState,
  RuntimeSnapshot,
} from "../shared/contracts.js";
import { correctionIdempotencyKey, isModelDeniedCall, type ToolCorrectionStatus } from "./tool-correction-model.js";
import type { ControlTransport } from "./transport.js";
import {
  RecoveryInProgressError,
  ResyncRetryLimitError,
  SupersededProjectionRequestError,
  ResyncCoordinator,
  type CoordinatedProjection,
  type ResyncBarrier,
  type SequencedProjectionFrame,
} from "./resync-coordinator.js";
import { createLatestRequestGate } from "./latest-request.js";
import { TaskWarmups } from "./task-warmup.js";
import { isCompositionKey, trappedTabTarget } from "./keyboard-navigation.js";
import {
  sessionConfigAfterSelectionChange,
  sessionConfigResponseForSelection,
} from "./session-config-state.js";
import {
  canEditComposer,
  canOpenSession,
  canSwitchWorkspace,
  draftScopeChanged,
  nextBoundedRetryAttempt,
  preferredSessionAfterRecovery,
  selectWorkspaceEscapingPausedResync,
  sidecarRecoveryGuidance,
  workspaceSelectionChangesScope,
} from "./interaction-model.js";
import { IndependentRefreshScheduler } from "./refresh-scheduler.js";
import { carrySidePanel, type ConversationPanel, type SidePanelState } from "./side-panel-model.js";
import { historyKey, prefetchHistory, rememberedHistory } from "./message-history.js";
import {
  appendRuntimeEvent,
  desktopTimelineItems,
  presentSession,
  runtimeEventRelated,
  visibleToolLiveOutput,
  type DesktopTimelineItem,
  type DesktopWorkItem,
} from "./view-model.js";
import {
  availableReasoningLevels,
  availableServiceTiers,
  canExposeTaskActions,
  canResumeTask,
  createNewTaskDraft,
  createSessionModelSettingsDraft,
  filterSessions,
  hydrateNewTaskChoices,
  isSessionReadOnly,
  modelFromKey,
  modelKey,
  newTaskSubmission,
  reconcileNewTaskModel,
  sessionAfterListRefresh,
  validateNewTaskDraft,
  type NewTaskDraft,
  type ReasoningSelection,
  type ServiceTierSelection,
  type SessionListStatus,
} from "./task-console-model.js";

type DesktopProjection = CoordinatedProjection<DesktopState, RuntimeSessionSummary, RuntimeSnapshot>;
const MAX_OUTER_RESYNC_RETRIES = 4;
const OUTER_RESYNC_RETRY_DELAY_MS = 500;
/**
 * Longest a project switch keeps showing the previous project before it shows the new one
 * loading. Longer than a cold start, because the wipe-and-rebuild it falls back to reads as a
 * flash; no longer, because the held window ignores every click and looks frozen.
 */
const PROJECT_SWITCH_HOLD_MS = 4_000;
/** Longest a project switch waits for the destination's first page and settings. */
const PROJECT_SWITCH_WARM_MS = 250;
/** Longest a task switch keeps the current conversation while the new one's first page loads. */
const SESSION_OPEN_HOLD_MS = 300;

const ActionNoticeContext = createContext<ReactNode>(null);

export function App({ transport: hostTransport }: { transport: ControlTransport }) {
  const buildInfo = getDesktopBuildInfo();
  const { appearance, changeAppearance, saveFailed: themeSaveFailed, saving: themeSaving } = useDesktopTheme();
  const [settingsPage, setSettingsPage] = useState<SettingsPage>("general");
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [commandIndex, setCommandIndex] = useState(0);
  const { preferences, saving: preferencesSaving, saveFailed: preferenceSaveFailed, savePreferences } = useReadingPreferences();
  const [projection, setProjection] = useState<DesktopProjection>({
    epoch: 0,
    diffRevision: 0,
    state: {
      sidecar: { phase: "idle", attempt: 0 },
      queuedBySession: {},
    },
    sessions: [],
  });
  const imageQueue = useRef<File[][]>([]);
  const [readingImages, setReadingImages] = useState(false);
  const imagePicker = useRef<HTMLInputElement>(null);
  const [imageDrafts, setImageDrafts] = useState<Record<string, DesktopPromptImage[]>>({});
  /** Quoted reply or reasoning text waiting in each conversation's composer. */
  const [quoteDrafts, setQuoteDrafts] = useState<Record<string, ComposerQuote[]>>({});
  const [composer, setComposer] = useState("");
  const [inputDrafts, setInputDrafts] = useState<Record<string, UserInputDraft>>({});
  const [sidePanel, setSidePanel] = useState<SidePanelState>();
  const panelReturnFocus = useRef<HTMLElement | null>(null);
  const [resultTargets, setResultTargets] = useState<Record<string, string>>({});
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const transport = useMemo(() => projection.state.projectId && hostTransport.forProject
    ? hostTransport.forProject(projection.state.projectId) : hostTransport, [hostTransport, projection.state.projectId]);
  const projectViews = useRef(new ProjectViewMemory());
  const sidebarActivity = useRef(new SidebarActivityMemory());
  const [, setActivityVersion] = useState(0);
  const requestedProjectSession = useRef(new PendingSessionSelection());
  const [error, setError] = useState<string>();
  const [copyNotice, setCopyNotice] = useState<string>();
  const [working, setWorking] = useState(false);
  const [loadingSession, setLoadingSession] = useState(false);
  const [resyncing, setResyncing] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 640);
  const [preferredSidebarWidth, setPreferredSidebarWidth] = useState<number>();
  const [preferredPanelWidth, setPreferredPanelWidth] = useState<number | undefined>(readSidePanelWidth);
  const [panelExpanded, setPanelExpanded] = useState(false);
  const maxSidebarWidth = Math.max(180, Math.min(400, viewportWidth - 360));
  const sidebarWidth = Math.min(maxSidebarWidth, Math.max(180, preferredSidebarWidth ?? (viewportWidth > 1080 ? 224 : 208)));
  const [resyncRetryAvailable, setResyncRetryAvailable] = useState(false);
  const [sessionQuery, setSessionQuery] = useState("");
  const [sessionListStatus, setSessionListStatus] = useState<SessionListStatus>("active");
  const sessionListStatusRef = useRef(sessionListStatus);
  sessionListStatusRef.current = sessionListStatus;
  const [taskMenuId, setTaskMenuId] = useState<string>();
  /** Where the open conversation menu floats: beside its ··· button or at the right-click point. */
  const [taskMenuAt, setTaskMenuAt] = useState<{ x: number; y: number }>();
  const [projectOpeners, setProjectOpeners] = useState<DesktopProjectOpener[]>([]);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [newTaskChoicesLoading, setNewTaskChoicesLoading] = useState(false);
  const [newTaskChoicesReady, setNewTaskChoicesReady] = useState(false);
  const [newTaskDraft, setNewTaskDraft] = useState<NewTaskDraft>(() => createNewTaskDraft());
  /** A new conversation is only a draft until its first message creates the session. */
  const draftingNewRef = useRef(false);
  /** Explicit composer choices for the next new conversation; unset means the runtime default. */
  const [newChatChoice, setNewChatChoice] = useState<{ modelKey: string; reasoningLevel: ReasoningSelection; serviceTier?: ServiceTier }>();
  const [models, setModels] = useState<RuntimeModelDescriptor[]>([]);
  const [migrationNotice, setMigrationNotice] = useState(false);
  const [permissionDefaults, setPermissionDefaults] = useState<RuntimePermissionConfig>();
  const [draftMode, setDraftMode] = useState<RuntimePermissionProfileId>();
  const [newTaskPermissionConfig, setNewTaskPermissionConfig] = useState<RuntimePermissionConfig>();
  const [sessionConfigState, setSessionConfig] = useState<DesktopSessionConfig>();
  const knownSessionConfigs = useRef(new Map<string, DesktopSessionConfig>());
  // A project switch keeps the previous project's view until the resync barrier publishes the
  // new project's complete first view (sessions, selection, snapshot, settings, first page).
  const [pendingProjectId, setPendingProjectId] = useState<string>();
  /** The task the pending project will open, highlighted in the sidebar as soon as it is clicked. */
  const [pendingSessionId, setPendingSessionId] = useState<string>();
  /** Each project's task count when it was last open, so its 展开更多会话 keeps its number. */
  const taskTotals = useRef(new Map<string, number>());
  // `published`: the new project is on screen; the switch ends once its sync settles.
  const pendingProject = useRef<{ state?: DesktopState; fallback?: ReturnType<typeof setTimeout>; published?: boolean }>({});
  const applyPendingProjectRef = useRef<() => void>(() => undefined);
  /** "New session in <project>": the switch publishes straight into that project's new-task screen. */
  const newTaskAfterSwitch = useRef<string | undefined>(undefined);
  const lastShownSessionConfig = useRef<DesktopSessionConfig | undefined>(undefined);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<RuntimeSessionSummary>();
  const [archiveTarget, setArchiveTarget] = useState<RuntimeSessionSummary>();
  const [deleteTarget, setDeleteTarget] = useState<RuntimeSessionSummary>();
  const [fullAccessConfirmOpen, setFullAccessConfirmOpen] = useState(false);
  const taskMenuButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const taskMenuRef = useRef<HTMLDivElement | null>(null);
  const dialogReturnFocusRef = useRef<HTMLElement | null>(null);
  const selectedRef = useRef<string | undefined>(undefined);
  const projectionRef = useRef(projection);
  const projectionRefreshes = useMemo(() => new IndependentRefreshScheduler(), []);
  // Deleting a conversation emits its last events before the reply arrives, and a session list read
  // in flight may still name it. Conversations this window deleted are never listed or reloaded again.
  const removedSessions = useRef(new Set<string>());
  const withoutRemoved = useCallback((sessions: RuntimeSessionSummary[]) => (
    removedSessions.current.size ? sessions.filter((session) => !removedSessions.current.has(String(session.id))) : sessions), []);
  const configRefreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resyncRetryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const resyncRetryAttempts = useRef(0);
  const manualResyncRetry = useRef<() => void>(() => undefined);
  const selectWorkspaceWithRecoveryEscape = useRef<(select: () => Promise<DesktopState>) => Promise<DesktopState>>(
    (select) => select(),
  );
  const actionInFlightRef = useRef(false);
  const configRequestGate = useRef(createLatestRequestGate());
  const newTaskChoicesGate = useRef(createLatestRequestGate());
  const workspaceRef = useRef<string | undefined>(undefined);
  const sidecarPhaseRef = useRef<DesktopState["sidecar"]["phase"]>("idle");
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const closeSidebar = useCallback(() => {
    if (sidebarRef.current?.contains(document.activeElement) || document.activeElement?.classList.contains("sidebar-resize-handle")) {
      sidebarToggleRef.current?.focus({ preventScroll: true });
    }
    setSidebarOpen(false);
  }, []);
  const toggleSidebar = useCallback(() => {
    if (sidebarOpen) closeSidebar();
    else setSidebarOpen(true);
  }, [sidebarOpen, closeSidebar]);

  const desktop = projection.state;
  const sessions = projection.sessions;
  const selectedId = projection.selectedId;
  useEffect(() => {
    if (desktop.sidecar.phase !== "healthy") return;
    void transport.selectApprovalRoot?.(selectedId).catch(() => undefined);
    return () => { void transport.selectApprovalRoot?.().catch(() => undefined); };
  }, [desktop.sidecar.phase, transport, selectedId]);
  const snapshot = projection.snapshot;
  // The last snapshot seen (or prefetched) for recent tasks. Opening one shows it while the fresh
  // snapshot loads, so the header, agent strip and change count land with the transcript.
  const knownSnapshots = useRef(new Map<string, KnownSnapshot>());
  if (selectedId && snapshot?.sessionId === selectedId) {
    rememberSnapshot(knownSnapshots.current, historyKey(projection.state.projectId ?? projection.state.workspace, selectedId), snapshot);
  }
  const descendantAgents = useMemo(() => sessionDescendantAgents(snapshot?.agents, selectedId), [snapshot?.agents, selectedId]);
  // The agent strip comes from the snapshot, which lands just after a remembered transcript;
  // a revisited task shows its last known strip until then instead of growing a frame later.
  const knownAgentChips = useRef(new Map<string, ReturnType<typeof agentChips>>());
  const liveAgentChips = useMemo(() => agentChips(descendantAgents), [descendantAgents]);
  if (selectedId && snapshot?.sessionId === selectedId) knownAgentChips.current.set(selectedId, liveAgentChips);
  const shownAgentChips = selectedId && snapshot?.sessionId !== selectedId ? knownAgentChips.current.get(selectedId) ?? liveAgentChips : liveAgentChips;
  useEffect(() => {
    projectViews.current.remember(desktop.workspace, selectedId, composer);
  }, [desktop.workspace, selectedId, composer]);
  const sessionConfig = sessionConfigState
    ? sessionConfigResponseForSelection(selectedId, sessionConfigState)
    : undefined;
  selectedRef.current = selectedId;
  projectionRef.current = projection;
  const setDesktop = useCallback((next: DesktopState | ((current: DesktopState) => DesktopState)) => {
    setProjection((current) => ({
      ...current,
      state: typeof next === "function" ? next(current.state) : next,
    }));
  }, []);
  const setSessions = useCallback((sessionsNext: RuntimeSessionSummary[]) => {
    setProjection((current) => ({ ...current, sessions: sessionsNext }));
  }, []);
  const setSelectedId = useCallback((selectedNext: string | undefined) => {
    const selectedPrevious = selectedRef.current;
    selectedRef.current = selectedNext;
    setSessionConfig((current) => sessionConfigAfterSelectionChange(selectedPrevious, selectedNext, current));
    setProjection((current) => {
      const { selectedId: _selectedId, ...withoutSelection } = current;
      return selectedNext ? { ...withoutSelection, selectedId: selectedNext } : withoutSelection;
    });
  }, []);
  const setSnapshot = useCallback((next: RuntimeSnapshot | undefined | ((current: RuntimeSnapshot | undefined) => RuntimeSnapshot | undefined)) => {
    setProjection((current) => {
      const snapshotNext = typeof next === "function" ? next(current.snapshot) : next;
      const { snapshot: _snapshot, ...withoutSnapshot } = current;
      return snapshotNext ? { ...withoutSnapshot, snapshot: snapshotNext } : withoutSnapshot;
    });
  }, []);
  const projectTransport = useCallback((state = projectionRef.current.state) => state.projectId && hostTransport.forProject
    ? hostTransport.forProject(state.projectId) : hostTransport, [hostTransport]);
  const coordinator = useMemo(() => new ResyncCoordinator<DesktopState, RuntimeSessionSummary, RuntimeSnapshot, DesktopEvent>({
    loadState: () => hostTransport.state(),
    listSessions: (state) => projectTransport(state).listSessions().then(withoutRemoved),
    loadSnapshot: async (sessionId, state) => {
      const scoped = projectTransport(state);
      const warm = state && state.workspace !== workspaceRef.current ? warmSessionView(scoped, historyKey(state.projectId ?? state.workspace, sessionId), sessionId,
        (config) => rememberSessionConfig(knownSessionConfigs.current, sessionId, config)) : undefined;
      const [snapshot] = await Promise.all([scoped.snapshot(sessionId), warm]);
      return snapshot;
    },
    preferredSessionId: (state) => {
      return requestedProjectSession.current.read(state.projectId)
        ?? (state.workspace === workspaceRef.current ? selectedRef.current ?? projectViews.current.read(state.workspace)?.sessionId
          : projectViews.current.read(state.workspace)?.sessionId);
    },
    canListSessions: (state) => Boolean(state.workspace) && state.sidecar.phase === "healthy",
    authorityKey: (state) => state.workspace,
    sessionId: (session) => String(session.id),
    isSessionActive: (session) => session.status === "active",
    snapshotSessionId: (value) => value.sessionId,
    snapshotEventIds: (value) => value.events.map((event) => event.id),
    frameEventId: (frame) => frame.type === "runtime.event" ? frame.event.id : undefined,
    frameRequiresRehydrate: requiresSnapshotRehydrate,
    frameRelatedToSnapshot: (frame, value) => frame.type === "runtime.event" && runtimeEventRelated(value, frame.event),
    applyFrameToSnapshot: (value, frame) => frame.type === "runtime.event"
      ? appendRuntimeEvent(value, frame.event)
      : value,
    applyFrames: applyDesktopFrames,
    publish: (next) => {
      const newTask = newTaskAfterSwitch.current !== undefined && newTaskAfterSwitch.current === next.state.projectId
        && workspaceRef.current !== next.state.workspace;
      if (newTask) newTaskAfterSwitch.current = undefined;
      // Like background list refreshes, a resync must not pull the user out of an unsent new
      // conversation by selecting a task they did not ask for.
      const keepNewTask = !newTask && draftingNewRef.current && selectedRef.current === undefined
        && workspaceRef.current === next.state.workspace && !requestedProjectSession.current.read(next.state.projectId);
      const noSelection = newTask || keepNewTask;
      const { selectedId: nextSelected, snapshot: nextSnapshot, ...rest } = next;
      const published: DesktopProjection = {
        ...rest,
        ...(!noSelection && nextSelected !== undefined ? { selectedId: nextSelected } : {}),
        ...(!noSelection && nextSnapshot !== undefined ? { snapshot: nextSnapshot } : {}),
        diffRevision: Math.max(next.diffRevision, projectionRef.current.diffRevision + 1),
      };
      if (newTask) draftingNewRef.current = true;
      if (draftScopeChanged(
        { workspace: workspaceRef.current, sessionId: selectedRef.current },
        { workspace: published.state.workspace, sessionId: published.selectedId },
      )) {
        setComposer(projectViews.current.readDraft(published.state.workspace, published.selectedId) ?? "");
      }
      const projectChanged = workspaceRef.current !== published.state.workspace;
      if (projectChanged) {
        clearTimeout(pendingProject.current.fallback);
        pendingProject.current = { published: true };
        setNewTaskOpen(false);
        setSettingsOpen(false);
        setRenameTarget(undefined);
        setArchiveTarget(undefined);
        setDeleteTarget(undefined);
        setTaskMenuId(undefined);
      }
      workspaceRef.current = published.state.workspace;
      sidecarPhaseRef.current = published.state.sidecar.phase;
      const previousSelectedId = selectedRef.current;
      selectedRef.current = published.selectedId;
      if (published.selectedId) {
        draftingNewRef.current = false;
        requestedProjectSession.current.consume(published.state.projectId, published.selectedId);
      }
      setSessionConfig((current) => projectChanged ? undefined : sessionConfigAfterSelectionChange(
        previousSelectedId,
        published.selectedId,
        current,
      ));
      if (published.snapshot) sidebarActivity.current.seed(published.state.projectId ?? published.state.workspace, published.snapshot);
      projectionRef.current = published;
      setProjection(published);
      setLoadingSession(false);
    },
    complete: async ({ barrierId }) => barrierId
      ? hostTransport.completeResync(barrierId)
      : { status: "completed" },
    statusChanged: (status) => setResyncing(status.actionsDisabled),
  }), [hostTransport, projectTransport, withoutRemoved]);
  const presentation = useMemo(
    () => snapshot && snapshot.sessionId === selectedId ? presentSession(snapshot) : undefined,
    [selectedId, snapshot],
  );
  const historyScope = JSON.stringify([desktop.projectId, desktop.workspace, selectedId]);
  const [historyState, setHistoryState] = useState<HistoryNavigationState>({ loading: false, canGoNewer: false });
  const history = useMemo(() => new HistoryNavigation(setHistoryState), []);
  useLayoutEffect(() => {
    const scoped = projectTransport(desktop);
    history.configure(historyScope, selectedId, scoped.history?.bind(scoped));
    return () => history.live();
  }, [history, historyScope, selectedId, projectTransport]);
  const historyPage = historyState.scope === historyScope ? historyState.page : undefined;
  const timelinePresentation = useMemo(() => historyPage ? presentSession(historyPage) : presentation, [historyPage, presentation]);
  const timelineItems = useMemo(
    () => timelinePresentation ? desktopTimelineItems(timelinePresentation.chat, timelinePresentation.runtime) : [],
    [timelinePresentation],
  );
  // One transport per project: a new one each render would restart the timeline's
  // transport-keyed reads (outline, tool details) on every parent update.
  const conversationTransport = useMemo(() => projectTransport(desktop), [projectTransport, desktop.projectId]);
  const sessionStats = useSessionStats(conversationTransport, selectedId, snapshot, presentation?.chat.status === "running");
  const sessionBusy = presentation?.chat.status === "running"
    || presentation?.chat.status === "waiting_for_approval"
    || presentation?.chat.status === "cancelling";
  const selectedSession = sessions.find((session) => session.id === selectedId);
  const selectedReadOnly = isSessionReadOnly(selectedSession);
  const healthy = desktop.sidecar.phase === "healthy";
  const actionsDisabled = working || resyncing || loadingSession;
  // Opening another task while one loads simply supersedes it, so navigation stays enabled
  // (and undimmed) during a switch; mutations still wait for the selection to settle.
  const navigationDisabled = working || resyncing;
  const runtimeActionsDisabled = actionsDisabled || !healthy || selectedReadOnly;
  const composerEditable = canEditComposer({ selectedId: selectedId ?? (healthy ? "new" : undefined), healthy, resyncing, loadingSession, working: working && !readingImages, readOnly: selectedReadOnly });
  const workspaceSwitchEnabled = canSwitchWorkspace({ working, loadingSession, resyncing, resyncRetryAvailable });
  const sidecarGuidance = sidecarRecoveryGuidance(desktop.sidecar);
  const selectedTitle = selectedSession?.title || selectedSession?.preview || "新会话";
  const projectLabel = workspaceLabel(desktop.workspace);
  const activeProject = desktop.projects?.find((project) => project.id === desktop.projectId);
  const pinnedIds = useMemo(() => new Set(activeProject?.pinnedTasks.map((task) => task.id) ?? []), [activeProject]);
  const visibleSessions = useMemo(() => {
    const filtered = filterSessions(sessions, sessionQuery, sessionListStatus);
    // Pinned conversations live in the 置顶 section unless the person is searching or browsing archives.
    return !sessionQuery.trim() && sessionListStatus === "active" ? filtered.filter((session) => !pinnedIds.has(String(session.id))) : filtered;
  }, [pinnedIds, sessionListStatus, sessionQuery, sessions]);
  const canResumeSession = canResumeTask(presentation?.chat.status, selectedReadOnly, snapshot?.inputQueue?.paused);
  // Any phase short of healthy (including a project whose runtime has not started yet) is
  // "connecting", never the empty new-conversation screen.
  const workspaceStarting = Boolean(desktop.workspace) && desktop.sidecar.phase !== "healthy" && desktop.sidecar.phase !== "error";
  // A sync in progress does not hide a new conversation the person opened on purpose.
  const settledEmptyConversation = !loadingSession && (!resyncing || (draftingNewRef.current && !selectedId)) && !workspaceStarting && !historyPage
    && !(transport.conversationPage && selectedId)
    && timelineItems.length === 0;
  // While a project switch is held, the layout (new-conversation or transcript) stays as it was
  // until the new project's view replaces it in one commit.
  const holdingProjectLayout = Boolean(pendingProjectId) && !pendingProject.current.published;
  if (desktop.projectId && sessionListStatus === "active" && !sessionQuery.trim() && sessions.length) {
    taskTotals.current.set(desktop.projectId, visibleSessions.length);
  }
  const heldEmptyConversation = useRef(settledEmptyConversation);
  if (!holdingProjectLayout) heldEmptyConversation.current = settledEmptyConversation;
  const emptyConversation = holdingProjectLayout ? heldEmptyConversation.current : settledEmptyConversation;
  const conversationScope = JSON.stringify([desktop.projectId, desktop.workspace, selectedId]);
  const images = imageDrafts[conversationScope] ?? [];
  const quotes = quoteDrafts[conversationScope] ?? [];
  const hasDraft = Boolean(composer.trim() || images.length || quotes.length);
  const resultTarget = resultTargets[conversationScope];
  const approvalCards = useMemo(() => selectedId && snapshot?.sessionId === selectedId && !selectedReadOnly
    ? decidableApprovals(snapshot.pendingApprovals, selectedId) : [], [selectedId, selectedReadOnly, snapshot]);
  const activity = conversationActivity({ status: presentation?.chat.status, paused: snapshot?.inputQueue?.paused ?? false,
    pendingApprovals: approvalCards.length,
    pendingQuestions: presentation?.pendingInputs.length ?? 0, readOnly: selectedReadOnly });
  const results = useMemo(() => desktop.workspace && presentation
    ? discoverDesktopResults(presentation.chat.items, desktop.workspace) : [], [desktop.workspace, presentation]);
  const changeTarget = useMemo(() => snapshot?.sessionId === selectedId
    ? latestFileChange(snapshot, presentation?.runtime) : undefined, [snapshot, selectedId, presentation]);
  const hasResults = results.length > 0 && Boolean(transport.readResult);
  const turnChanges = useTurnChanges(transport, changeTarget, String(projection.diffRevision), !sessionBusy);
  const [runtimeFeatures, setRuntimeFeatures] = useState<DesktopRuntimeFeatures>();
  useEffect(() => {
    setRuntimeFeatures(undefined);
    if (!healthy || !transport.runtimeFeatures) return;
    let current = true;
    void transport.runtimeFeatures().then((features) => { if (current) setRuntimeFeatures(features); }, () => undefined);
    return () => { current = false; };
  }, [healthy, transport]);
  const [corrections, setCorrections] = useState<{ scope: string; byCall: Record<string, ToolCorrectionStatus> }>({ scope: "", byCall: {} });
  const correctDeniedCall = useCallback(async (callId: string) => {
    const scope = conversationScope;
    const rootSessionId = selectedId;
    if (!rootSessionId || !transport.correctDeniedCall) return;
    const set = (status: ToolCorrectionStatus) => setCorrections((current) => ({ scope,
      byCall: { ...(current.scope === scope ? current.byCall : {}), [callId]: status } }));
    set({ kind: "submitting" });
    try {
      await transport.correctDeniedCall(rootSessionId, callId, correctionIdempotencyKey(callId));
      set({ kind: "recorded" });
    } catch (cause) {
      set({ kind: "failed", message: messageFor(cause) });
    }
  }, [conversationScope, selectedId, transport]);
  const liveTool = useCallback((callId: string): LiveToolState | undefined => {
    const call = presentation?.runtime.toolCalls[callId];
    if (!call) return undefined;
    const output = visibleToolLiveOutput(call.output, call.liveOutput);
    const finished = call.status === "completed" || call.status === "failed" || call.status === "cancelled";
    const corrected = corrections.scope === conversationScope ? corrections.byCall[callId] : undefined;
    // Design §6.2: only the full approval model's explicit deny is correctable, never hard denials or vetoes.
    const correctable = runtimeFeatures?.correctDeniedCall === true && !selectedReadOnly && isModelDeniedCall(call);
    return { ...(output ? { output } : {}), ...(finished && call.startedAt ? { durationMs: Math.max(0, call.updatedAt - call.startedAt) } : {}),
      ...(correctable || corrected ? { correction: { status: corrected ?? { kind: "available" }, correct: () => void correctDeniedCall(callId) } } : {}) };
  }, [conversationScope, correctDeniedCall, corrections, presentation, runtimeFeatures, selectedReadOnly]);
  const livePartText = useCallback((messageId: string, partId: string): string | undefined => {
    const part = presentation?.runtime.messages[messageId]?.parts.find((candidate) => String(candidate.id) === partId);
    return part && (part.type === "text" || part.type === "reasoning") ? part.text : undefined;
  }, [presentation]);
  const processes = useMemo(() => presentation && selectedId
    ? processList({ runtime: presentation.runtime, rootSessionId: selectedId, agents: descendantAgents }) : undefined,
  [descendantAgents, presentation, selectedId]);
  const activePanel = useMemo(() => carrySidePanel(sidePanel, conversationScope), [conversationScope, sidePanel]);
  const narrowPanel = viewportWidth <= 1000;
  // The side panel can be dragged wider or narrower, but the conversation keeps a usable column.
  const stageWidth = viewportWidth - (sidebarOpen && viewportWidth > 640 ? sidebarWidth : 0);
  const maxPanelWidth = stageWidth - MIN_CONVERSATION_WIDTH;
  const panelResizable = !narrowPanel && maxPanelWidth >= MIN_SIDE_PANEL_WIDTH;
  const panelWidth = panelResizable && preferredPanelWidth !== undefined
    ? Math.min(maxPanelWidth, Math.max(MIN_SIDE_PANEL_WIDTH, preferredPanelWidth)) : undefined;
  const showPanelExpanded = panelExpanded && Boolean(activePanel) && !narrowPanel;
  const workItems = useMemo(() => timelineItems.filter((item): item is DesktopWorkItem => item.kind === "work"), [timelineItems]);
  const deliveriesByItem = useMemo(() => {
    const bySource = new Map(results.map((result) => [result.messageId, result]));
    return new Map(timelineItems.map((item) => [item.id, (item.kind === "work" ? item.items : [item])
      .flatMap((entry) => { const result = bySource.get(entry.id); return result ? [result] : []; })]));
  }, [results, timelineItems]);
  const openPanel = (view: ConversationPanel, path?: string) => {
    panelReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSidePanel({ scope: conversationScope, view, ...(path ? { path } : {}) });
  };
  /** File references in replies open in the project files view (or, without one, the files panel), at their line. */
  const openFileReference = (reference: FileReference) => {
    panelReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const path = desktop.workspace ? referencedWorkspacePath(reference.path, desktop.workspace) ?? reference.path : reference.path;
    if (transport.listProjectDirectory && !path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path)) {
      setSidePanel({ scope: conversationScope, view: "project", path, revealKey: Date.now(), ...(reference.line ? { line: reference.line } : {}) });
      return;
    }
    setSidePanel({ scope: conversationScope, view: "files", path, reference: true, ...(reference.line ? { line: reference.line } : {}) });
  };
  const openFileReferenceRef = useRef(openFileReference);
  openFileReferenceRef.current = openFileReference;
  const markdownHost = useMemo<MarkdownHost>(() => ({
    openFile: (reference) => openFileReferenceRef.current(reference),
    copyText: async (text) => { if (!(await writeClipboard(text))) throw new Error("复制失败"); },
  }), []);
  const closePanel = () => {
    setSidePanel(undefined);
    setPanelExpanded(false);
    const target = panelReturnFocus.current;
    requestAnimationFrame(() => { if (target?.isConnected) target.focus({ preventScroll: true }); });
  };
  useEffect(() => { setSidePanel((current) => carrySidePanel(current, conversationScope)); }, [conversationScope]);
  const commands = commandsOpen && !images.length && !quotes.length && !selectedReadOnly ? matchingDesktopCommands(composer.startsWith("/") ? composer : "/") : [];
  useEffect(() => {
    setCommandsOpen(false);
  }, [desktop.projectId, selectedId]);

  const openSettings = (page: SettingsPage = "general") => {
    setSettingsPage(page);
    setSettingsOpen(true);
    setCommandsOpen(false);
  };

  // Sized before paint for typed text and for drafts restored by a task switch alike, so a tall
  // draft never lingers (or shrinks a frame late) in another task.
  useLayoutEffect(() => {
    const field = composerRef.current;
    if (!field) return;
    field.style.height = "";
    if (!composer) return;
    field.style.height = "auto";
    field.style.height = `${Math.min(field.scrollHeight, 190)}px`;
  }, [composer, conversationScope]);

  useEffect(() => {
    let previousWidth = window.innerWidth;
    const handleResize = (): void => {
      const width = window.innerWidth;
      setViewportWidth(width);
      if (previousWidth > 640 && width <= 640) closeSidebar();
      previousWidth = width;
    };
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [closeSidebar]);

  useEffect(() => {
    if (!taskMenuId) return;
    const menu = taskMenuRef.current;
    const trigger = taskMenuButtonRefs.current.get(taskMenuId);
    if (!menu || !trigger) {
      setTaskMenuId(undefined);
      return;
    }
    const focusFrame = window.requestAnimationFrame(() => menuItems(menu)[0]?.focus());
    const closeAndRestore = (): void => {
      setTaskMenuId(undefined);
      window.requestAnimationFrame(() => {
        if (canRestoreFocus(trigger)) trigger.focus();
      });
    };
    const handlePointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Node) || menu.contains(event.target) || trigger.contains(event.target)) return;
      setTaskMenuId(undefined);
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeAndRestore();
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [taskMenuId]);

  useEffect(() => {
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isCompositionKey(event) && settingsOpen && !working && !themeSaving && !preferencesSaving) { event.preventDefault(); setSettingsOpen(false); }
    };
    window.addEventListener("keydown", dismiss);
    return () => window.removeEventListener("keydown", dismiss);
  }, [settingsOpen, working, themeSaving, preferencesSaving]);

  const reloadSessionConfig = useCallback(async (sessionId = selectedRef.current) => {
    if (!sessionId || sidecarPhaseRef.current !== "healthy") return;
    const isCurrent = configRequestGate.current.begin();
    const owner = projectionRef.current.state.projectId;
    try {
      const next = await projectTransport().sessionConfig(sessionId);
      if (isCurrent() && selectedRef.current === sessionId && projectionRef.current.state.projectId === owner) {
        const accepted = sessionConfigResponseForSelection(selectedRef.current, next);
        if (accepted) {
          setSessionConfig(accepted);
          setModels(accepted.model.models);
        }
      }
    } catch (cause) {
      if (isCurrent()) setError(messageFor(cause));
    }
  }, [projectTransport]);
  // Account and endpoint changes alter which models the composer can offer.
  const reloadModelChoices = useCallback(() => {
    if (selectedRef.current) { void reloadSessionConfig(selectedRef.current); return; }
    void projectTransport().listModels().then(setModels).catch(() => undefined);
  }, [projectTransport, reloadSessionConfig]);

  useEffect(() => {
    if (!selectedId || !healthy || resyncing) {
      configRequestGate.current.invalidate();
      setSessionConfig(undefined);
      return;
    }
    void reloadSessionConfig(selectedId);
    return () => configRequestGate.current.invalidate();
  }, [healthy, reloadSessionConfig, resyncing, selectedId]);

  // Shown once (design §1 迁移): the host records it as shown only after the person confirms.
  useEffect(() => {
    if (!healthy) return;
    let current = true;
    void transport.permissionConfig().then((config) => { if (current && config.migrationNoticePending) setMigrationNotice(true); }).catch(() => {});
    return () => { current = false; };
  }, [healthy, transport]);
  const confirmMigrationNotice = useCallback(() => {
    setMigrationNotice(false);
    void transport.consumePermissionMigrationNotice().catch(() => {});
  }, [transport]);

  useEffect(() => {
    setDraftMode(undefined);
    setFullAccessConfirmOpen(false);
  }, [selectedId, transport]);

  useEffect(() => {
    if (!settingsOpen || settingsPage !== "permissions" || !healthy) return;
    let current = true;
    setPermissionDefaults(undefined);
    void transport.permissionConfig().then((value) => { if (current) setPermissionDefaults(value); })
      .catch((cause) => { if (current) setError(messageFor(cause)); });
    return () => { current = false; };
  }, [settingsOpen, settingsPage, healthy, transport]);

  // A new conversation has no session config yet; its composer choices come from the runtime catalog.
  useEffect(() => {
    if (selectedId || !healthy || resyncing || loadingSession) return;
    let current = true;
    void Promise.all([transport.listModels(), transport.permissionConfig()]).then(([catalog, permission]) => {
      if (!current) return;
      setModels(catalog);
      setNewTaskPermissionConfig(permission);
    }).catch(() => undefined);
    return () => { current = false; };
  }, [healthy, loadingSession, resyncing, selectedId, transport]);

  const openSession = useCallback(async (
    sessionId: string,
    options: { background?: boolean } = {},
  ) => {
    if (!canOpenSession({
      healthy: sidecarPhaseRef.current === "healthy",
      resyncing: coordinator.status().syncing,
    })) return;
    if (draftScopeChanged(
      { workspace: workspaceRef.current, sessionId: selectedRef.current },
      { workspace: workspaceRef.current, sessionId },
    )) {
      setComposer(projectViews.current.readDraft(workspaceRef.current, sessionId) ?? "");
    }
    draftingNewRef.current = false;
    setSelectedId(sessionId);
    const state = projectionRef.current.state;
    const snapshotKey = historyKey(state.projectId ?? state.workspace, sessionId);
    if (!options.background) {
      setSnapshot(freshSnapshot(knownSnapshots.current, snapshotKey, SNAPSHOT_SEED_MAX_AGE_MS));
      setLoadingSession(true);
    }
    setError(undefined);
    try {
      const next = await coordinator.refreshSessionSnapshot(sessionId,
        options.background ? undefined : () => projectTransport().openSession(sessionId));
      if (selectedRef.current === sessionId) {
        sidebarActivity.current.seed(projectionRef.current.state.projectId ?? workspaceRef.current, next);
        setSnapshot(next);
      }
    } catch (cause) {
      if (!(cause instanceof SupersededProjectionRequestError) && !(cause instanceof RecoveryInProgressError)) {
        // The snapshot on screen may be a remembered one. Once loading ends its controls unlock,
        // so it must not stand in for the state this read failed to fetch.
        if (!options.background) {
          knownSnapshots.current.delete(snapshotKey);
          if (selectedRef.current === sessionId) setSnapshot(undefined);
        }
        setError(messageFor(cause));
      }
    } finally {
      if (!options.background && selectedRef.current === sessionId && !coordinator.status().syncing) {
        setLoadingSession(false);
      }
    }
  }, [coordinator, setSelectedId, setSnapshot, projectTransport]);

  // Hovering a task reads what its first frame needs (latest messages, settings, usage strip),
  // so opening it paints all of them at once.
  const warmups = useRef(new TaskWarmups());
  const taskWarmup = useCallback((transport: ControlTransport, scope: string | undefined, sessionId: string) => {
    const key = historyKey(scope, sessionId);
    // What is still missing is decided when the read starts: a hover may wait its turn.
    const read = () => Promise.allSettled([
      warmSession(transport, key, sessionId, knownSessionConfigs.current.has(sessionId),
        (config) => rememberSessionConfig(knownSessionConfigs.current, sessionId, config)),
      freshSnapshot(knownSnapshots.current, key, SNAPSHOT_REFRESH_AGE_MS) ? undefined : transport.snapshot(sessionId).then((next) => {
        if (next.sessionId === sessionId) rememberSnapshot(knownSnapshots.current, key, next);
      }),
    ]);
    return { key, read };
  }, []);
  const prefetchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const prefetchSession = useCallback((sessionId: string | undefined) => {
    clearTimeout(prefetchTimer.current);
    warmups.current.forgetWaiting();
    const state = projectionRef.current.state;
    const transport = projectTransport(state);
    if (!sessionId || sessionId === selectedRef.current || sidecarPhaseRef.current !== "healthy") return;
    const { key, read } = taskWarmup(transport, state.projectId ?? state.workspace, sessionId);
    prefetchTimer.current = setTimeout(() => warmups.current.whenIdle(key, read), 60);
  }, [projectTransport, taskWarmup]);
  // Hovering another folder (or one of its tasks) warms the task a switch would open there.
  const prefetchProject = useCallback((projectId: string, sessionId: string | undefined) => {
    clearTimeout(prefetchTimer.current);
    const project = projectionRef.current.state.projects?.find((candidate) => candidate.id === projectId);
    if (!project || project.phase !== "healthy" || !hostTransport.forProject || projectId === projectionRef.current.state.projectId) return;
    const target = sessionId ?? projectViews.current.read(project.path)?.sessionId ?? project.recentTasks[0]?.id;
    if (!target) return;
    const { key, read } = taskWarmup(hostTransport.forProject(projectId), projectId, target);
    prefetchTimer.current = setTimeout(() => warmups.current.whenIdle(key, read), 60);
  }, [hostTransport, taskWarmup]);
  useEffect(() => () => clearTimeout(prefetchTimer.current), []);

  // Opening a task whose messages were never read keeps the current conversation on screen until
  // its first page arrives (briefly), so the switch is one frame instead of blank-then-content.
  const [openingSessionId, setOpeningSessionId] = useState<string>();
  const openingRequest = useRef(0);
  /** Abandons a task still waiting to open, so it cannot replace what the person chose after it. */
  const cancelOpening = useCallback(() => {
    openingRequest.current += 1;
    setOpeningSessionId(undefined);
  }, []);
  const openSessionSmoothly = useCallback(async (sessionId: string) => {
    const request = ++openingRequest.current;
    clearTimeout(prefetchTimer.current);
    const state = projectionRef.current.state;
    const scoped = projectTransport(state);
    const key = historyKey(state.projectId ?? state.workspace, sessionId);
    const cold = !rememberedHistory(key) || !knownSessionConfigs.current.has(sessionId) || !hasSessionStats(sessionId)
      || !freshSnapshot(knownSnapshots.current, key, SNAPSHOT_SEED_MAX_AGE_MS);
    const hold = sessionId !== selectedRef.current && cold && sidecarPhaseRef.current === "healthy";
    // A task opened without waiting also ends the wait of the one it supersedes.
    setOpeningSessionId(hold ? sessionId : undefined);
    if (hold) {
      // Joins the read its hover started instead of issuing every request a second time.
      const warmup = taskWarmup(scoped, state.projectId ?? state.workspace, sessionId);
      await Promise.race([
        warmups.current.now(warmup.key, warmup.read),
        new Promise((resolve) => setTimeout(resolve, SESSION_OPEN_HOLD_MS)),
      ]);
      if (request !== openingRequest.current) return;
      setOpeningSessionId(undefined);
    }
    await openSession(sessionId);
  }, [openSession, projectTransport, taskWarmup]);

  const refreshSessions = useCallback(async (preferredId?: string) => {
    if (preferredId) requestedProjectSession.current.request(projectionRef.current.state.projectId, preferredId);
    if (sidecarPhaseRef.current !== "healthy") return;
    let token;
    try {
      token = coordinator.beginRequest("sessions");
      const next = withoutRemoved(await projectTransport().listSessions({ status: "all" }))
        .sort((left, right) => right.updatedAt - left.updatedAt);
      coordinator.acceptResponse(token);
      setSessions(next);
      const current = selectedRef.current;
      const projectId = projectionRef.current.state.projectId;
      const requested = requestedProjectSession.current.read(projectId);
      preferredId = requested ?? (!current ? projectViews.current.read(workspaceRef.current)?.sessionId : undefined);
      // Background list refreshes must not pull the user out of an unsent new conversation.
      const target = draftingNewRef.current && !current && !requested
        ? undefined
        : sessionAfterListRefresh(next, current, preferredId, sessionListStatusRef.current);
      if (requested) requestedProjectSession.current.consume(projectId, requested);
      if (!target) {
        setComposer(projectViews.current.readDraft(workspaceRef.current, undefined) ?? "");
        setSelectedId(undefined);
        setSnapshot(undefined);
      } else if (target !== current || preferredId) {
        await openSession(target);
      }
    } catch (cause) {
      if (!(cause instanceof SupersededProjectionRequestError) && !(cause instanceof RecoveryInProgressError)) {
        setError(messageFor(cause));
      }
    }
  }, [coordinator, openSession, setSelectedId, setSessions, setSnapshot, projectTransport, withoutRemoved]);

  const reloadSelected = useCallback(async () => {
    const current = selectedRef.current;
    if (current && !removedSessions.current.has(current)) await openSession(current, { background: true });
  }, [openSession]);

  // Message-page views refresh from the store; their intentionally shortened display
  // seeds cannot be used to infer a gap in the full legacy event-stream prefix.
  const streamHasGap = !transport.conversationPage && presentation ? hasRuntimePartStreamGap(presentation.runtime) : false;
  useEffect(() => {
    if (streamHasGap && healthy && !resyncing) void reloadSelected();
  }, [streamHasGap, healthy, resyncing, selectedId, reloadSelected]);

  useEffect(() => {
    let disposed = false;
    let recoveryGeneration = 0;
    let automaticRetriesPaused = false;
    let activeResyncBarrier: ResyncBarrier | undefined;
    const clearResyncRetryTimer = (): void => {
      if (resyncRetryTimer.current) clearTimeout(resyncRetryTimer.current);
      resyncRetryTimer.current = undefined;
    };
    const finishResync = (generation: number, outcome: "completed" | "superseded"): void => {
      if (disposed || generation !== recoveryGeneration || outcome !== "completed") return;
      automaticRetriesPaused = false;
      activeResyncBarrier = undefined;
      resyncRetryAttempts.current = 0;
      setResyncRetryAvailable(false);
      setError(undefined);
    };
    const pauseResync = (generation: number, cause: unknown): void => {
      if (disposed || generation !== recoveryGeneration || !coordinator.status().syncing) return;
      automaticRetriesPaused = true;
      setLoadingSession(false);
      setResyncRetryAvailable(true);
      setError(`Unable to resync: ${messageFor(cause)} Automatic retries paused; retry sync or switch workspace.`);
    };
    const scheduleResyncRetry = (generation: number, cause: unknown): void => {
      if (disposed || generation !== recoveryGeneration || !coordinator.status().syncing) return;
      if (cause instanceof ResyncRetryLimitError) {
        pauseResync(generation, cause);
        return;
      }
      const attempt = nextBoundedRetryAttempt(resyncRetryAttempts.current, MAX_OUTER_RESYNC_RETRIES);
      if (attempt === undefined) {
        pauseResync(generation, cause);
        return;
      }
      automaticRetriesPaused = false;
      resyncRetryAttempts.current = attempt;
      setError(`Unable to resync: ${messageFor(cause)} Retrying ${attempt}/${MAX_OUTER_RESYNC_RETRIES}…`);
      resyncRetryTimer.current = setTimeout(
        () => retryResync(generation, false),
        OUTER_RESYNC_RETRY_DELAY_MS,
      );
    };
    const retryResync = (generation: number, resetCompletionBudget: boolean): void => {
      if (disposed || generation !== recoveryGeneration || !coordinator.status().syncing) return;
      void Promise.resolve()
        .then(() => coordinator.retry(resetCompletionBudget ? { resetCompletionBudget: true } : {}))
        .then((outcome) => {
          finishResync(generation, outcome);
        })
        .catch((cause) => {
          scheduleResyncRetry(generation, cause);
        });
    };
    const startResync = (barrier: ResyncBarrier): void => {
      if (disposed) return;
      const generation = ++recoveryGeneration;
      automaticRetriesPaused = false;
      activeResyncBarrier = barrier;
      clearResyncRetryTimer();
      resyncRetryAttempts.current = 0;
      setResyncRetryAvailable(false);
      projectionRefreshes.cancel();
      setLoadingSession(Boolean(selectedRef.current));
      setError(undefined);
      void coordinator.barrier(barrier).then((outcome) => {
        finishResync(generation, outcome);
      }).catch((cause) => {
        scheduleResyncRetry(generation, cause);
      });
    };
    manualResyncRetry.current = () => {
      if (disposed || !coordinator.status().syncing) return;
      clearResyncRetryTimer();
      automaticRetriesPaused = false;
      resyncRetryAttempts.current = 0;
      setLoadingSession(Boolean(selectedRef.current));
      setResyncRetryAvailable(false);
      setError("Retrying projection sync…");
      retryResync(recoveryGeneration, true);
    };
    selectWorkspaceWithRecoveryEscape.current = (selectWorkspace) => selectWorkspaceEscapingPausedResync({
      syncing: coordinator.status().syncing,
      retryPaused: automaticRetriesPaused,
      barrier: activeResyncBarrier,
      cancelRetryTimer: clearResyncRetryTimer,
      cancelBarrier: () => {
        recoveryGeneration += 1;
        automaticRetriesPaused = false;
        activeResyncBarrier = undefined;
        resyncRetryAttempts.current = 0;
        setResyncRetryAvailable(false);
        projectionRefreshes.cancel();
        coordinator.cancel();
      },
      selectWorkspace,
      resumeBarrier: startResync,
    });
    applyPendingProjectRef.current = () => {
      const state = pendingProject.current.state;
      clearTimeout(pendingProject.current.fallback);
      pendingProject.current = { published: true };
      if (!state || disposed || coordinator.status().syncing || state.workspace === workspaceRef.current) return;
      projectionRefreshes.cancel();
      setComposer(projectViews.current.readDraft(state.workspace, undefined) ?? "");
      setNewTaskOpen(false);
      setSettingsOpen(false);
      setRenameTarget(undefined);
      setArchiveTarget(undefined);
      setDeleteTarget(undefined);
      setTaskMenuId(undefined);
      draftingNewRef.current = false;
      workspaceRef.current = state.workspace;
      sidecarPhaseRef.current = state.sidecar.phase;
      coordinator.invalidateRequests("sessions", "snapshot", "diff");
      const previousSelectedId = selectedRef.current;
      selectedRef.current = undefined;
      setSessionConfig((current) => sessionConfigAfterSelectionChange(previousSelectedId, undefined, current));
      const next = { epoch: projectionRef.current.epoch, diffRevision: projectionRef.current.diffRevision + 1, state, sessions: [] };
      projectionRef.current = next;
      setProjection(next);
      setLoadingSession(false);
      if (state.sidecar.phase === "healthy") void refreshSessions();
    };
    const unsubscribe = hostTransport.subscribe((envelope) => {
      if (envelope.event.type === "runtime.event") {
        if (sidebarActivity.current.ingest(envelope.event.projectId ?? projectionRef.current.state.projectId ?? workspaceRef.current, envelope.event.event)) {
          setActivityVersion((version) => version + 1);
        }
      }
      if (!eventMatchesProject(envelope.event, projectionRef.current.state.projectId)) return;
      coordinator.recordFrame({ sequence: envelope.sequence, frame: envelope.event });
      const event = envelope.event;
      if (event.type === "runtime.resync") {
        const preferred = requestedProjectSession.current.read(projectionRef.current.state.projectId)
          ?? selectedRef.current ?? projectViews.current.read(workspaceRef.current)?.sessionId;
        startResync({
          sequence: envelope.sequence,
          barrierId: event.barrierId,
          ...(preferred ? { preferredSessionId: preferred } : {}),
        });
        return;
      }
      if (coordinator.status().syncing) return;
      if (event.type === "state.changed") {
        coordinator.invalidateRequests("state");
        if (workspaceRef.current !== event.state.workspace) {
          // Main ends every project activation with a resync barrier, whose publish swaps in the
          // new project's complete view. Until then the previous project stays on screen.
          projectionRefreshes.cancel();
          coordinator.invalidateRequests("sessions", "snapshot", "diff");
          holdProjectSwitch(event.state);
          return;
        }
        const previousHealthy = sidecarPhaseRef.current === "healthy";
        sidecarPhaseRef.current = event.state.sidecar.phase;
        if (event.state.sidecar.phase !== "healthy") {
          projectionRefreshes.cancel();
          coordinator.invalidateRequests("sessions", "snapshot", "diff");
        }
        setDesktop(event.state);
        if (event.state.sidecar.phase === "healthy" && !previousHealthy) {
          void refreshSessions(preferredSessionAfterRecovery(previousHealthy, true, selectedRef.current));
        }
        return;
      }
      if (event.type === "queue.changed") {
        coordinator.invalidateRequests("state");
        setDesktop((current) => ({
          ...current,
          queuedBySession: {
            ...current.queuedBySession,
            [event.sessionId]: event.count,
          },
        }));
        return;
      }
      setSnapshot((current) => {
        if (!current || !runtimeEventRelated(current, event.event)) return current;
        return appendRuntimeEvent(current, event.event);
      });
      if (refreshesSessionConfig(event.event)) {
        if (configRefreshTimer.current) clearTimeout(configRefreshTimer.current);
        configRefreshTimer.current = setTimeout(() => void reloadSessionConfig(), 120);
      }
      if (event.event.type.startsWith("session.")) {
        projectionRefreshes.sessions(() => void refreshSessions());
        if (event.event.type === "session.created" || event.event.type === "session.input_queue_changed"
          || event.event.type === "session.status_changed") {
          projectionRefreshes.snapshot(() => void reloadSelected());
        }
      } else if (event.event.type === "user_input.requested" || event.event.type === "user_input.resolved"
        || event.event.type === "user_input.cancelled") {
        projectionRefreshes.snapshot(() => void reloadSelected());
      }
    });
    let stateToken;
    try {
      stateToken = coordinator.beginRequest("state");
    } catch {
      stateToken = undefined;
    }
    if (stateToken) {
      void hostTransport.state().then((state) => {
        if (disposed || !stateToken) return;
        coordinator.acceptResponse(stateToken);
        workspaceRef.current = state.workspace;
        sidecarPhaseRef.current = state.sidecar.phase;
        projectionRef.current = { ...projectionRef.current, state };
        setDesktop(state);
        if (state.sidecar.phase === "healthy") void refreshSessions();
      }).catch((cause) => {
        if (!disposed && !(cause instanceof SupersededProjectionRequestError)) setError(messageFor(cause));
      });
    }
    return () => {
      disposed = true;
      recoveryGeneration += 1;
      automaticRetriesPaused = false;
      activeResyncBarrier = undefined;
      manualResyncRetry.current = () => undefined;
      selectWorkspaceWithRecoveryEscape.current = (select) => select();
      unsubscribe();
      projectionRefreshes.cancel();
      if (configRefreshTimer.current) clearTimeout(configRefreshTimer.current);
      configRefreshTimer.current = undefined;
      clearResyncRetryTimer();
      coordinator.cancel();
    };
  }, [coordinator, projectionRefreshes, refreshSessions, reloadSelected, reloadSessionConfig, setDesktop, setSnapshot, hostTransport]);

  const chooseWorkspace = async (projectId?: string, sessionId?: string, options: { newTask?: boolean } = {}) => runAction(async () => {
    cancelOpening();
    draftingNewRef.current = false;
    if (projectId && sessionId) requestedProjectSession.current.request(projectId, sessionId);
    else requestedProjectSession.current.clear();
    newTaskAfterSwitch.current = options.newTask ? projectId : undefined;
    // Immediate feedback on the target while the current project stays on screen.
    if (projectId && projectId !== projectionRef.current.state.projectId) {
      pendingProject.current.published = false;
      const target = projectionRef.current.state.projects?.find((project) => project.id === projectId);
      setPendingSessionId(options.newTask ? undefined : sessionId ?? (target ? projectViews.current.read(target.path)?.sessionId : undefined));
      setPendingProjectId(projectId);
    }
    coordinator.invalidateRequests();
    let stateToken;
    try {
      const state = await selectWorkspaceWithRecoveryEscape.current(async () => {
        stateToken = coordinator.beginRequest("state");
        if (projectId) {
          if (!transport.activateProject) throw new Error("Project switching is unavailable");
          return transport.activateProject(projectId);
        }
        return transport.selectWorkspace();
      });
      if (!stateToken || !coordinator.isRequestCurrent(stateToken)) return;
      // Compare against the live workspace ref: the barrier may already have published the switch.
      if (workspaceSelectionChangesScope(workspaceRef.current, state.workspace)) {
        holdProjectSwitch(state);
        return;
      }
      sidecarPhaseRef.current = state.sidecar.phase;
      setDesktop(state);
      if (state.sidecar.phase === "healthy" && !coordinator.status().syncing && Boolean(sessionId)) await refreshSessions();
    } finally {
      if (!pendingProject.current.state && !pendingProject.current.published) setPendingProjectId(undefined);
    }
  });

  const holdProjectSwitch = useCallback((state: DesktopState) => {
    const pending = pendingProject.current;
    pending.published = false;
    pending.state = state;
    setPendingProjectId(state.projectId ?? state.workspace);
    if (state.sidecar.phase === "error") { applyPendingProjectRef.current(); return; }
    pending.fallback ??= setTimeout(() => applyPendingProjectRef.current(), PROJECT_SWITCH_HOLD_MS);
  }, []);
  useEffect(() => () => clearTimeout(pendingProject.current.fallback), []);
  // The switch ends when the new project's sync has settled, so controls it briefly disables
  // while finishing never dim.
  useEffect(() => {
    if (!pendingProjectId || !pendingProject.current.published || resyncing || working || loadingSession) return;
    pendingProject.current = {};
    setPendingProjectId(undefined);
  }, [pendingProjectId, resyncing, working, loadingSession]);

  const openAdvancedTask = useCallback(() => {
    setTaskMenuId(undefined);
    setNewTaskDraft(createNewTaskDraft(models));
    setNewTaskOpen(true);
    setNewTaskPermissionConfig(undefined);
    setNewTaskChoicesLoading(true);
    setNewTaskChoicesReady(false);
    const choicesCurrent = newTaskChoicesGate.current.begin();
    void Promise.all([
      models.length > 0 ? Promise.resolve(models) : transport.listModels(),
      transport.permissionConfig(),
    ]).then(([catalog, permission]) => {
      if (!choicesCurrent()) return;
      setModels(catalog);
      setNewTaskPermissionConfig(permission);
      setNewTaskDraft((current) => hydrateNewTaskChoices(current, catalog, permission.profile));
      setNewTaskChoicesReady(true);
    }).catch((cause) => {
      if (choicesCurrent()) setError(`Unable to load runtime choices: ${messageFor(cause)}`);
    }).finally(() => {
      if (choicesCurrent()) setNewTaskChoicesLoading(false);
    });
  }, [models, transport]);

  const closeNewTask = useCallback(() => {
    if (actionInFlightRef.current) return;
    newTaskChoicesGate.current.invalidate();
    setNewTaskChoicesLoading(false);
    setNewTaskOpen(false);
  }, []);

  const createSession = async () => {
    if (newTaskChoicesLoading || !newTaskChoicesReady) return;
    const validation = validateNewTaskDraft(newTaskDraft, models);
    if (!validation.valid) return;
    await runAction(async () => {
      const created = await transport.createSession(newTaskSubmission(newTaskDraft, models));
      newTaskChoicesGate.current.invalidate();
      setNewTaskOpen(false);
      setSessionListStatus("active");
      await refreshSessions(created.sessionId);
      if (created.failure) throw new Error(createFailureMessage(created));
    });
  };

  const openNewTask = useCallback(() => {
    if (!healthy || navigationDisabled) return;
    cancelOpening();
    // The first message creates the session, so abandoned drafts never pile up in the sidebar.
    draftingNewRef.current = true;
    requestedProjectSession.current.clear();
    configRequestGate.current.invalidate();
    history.live();
    setSessionListStatus("active");
    setSessionQuery("");
    setTaskMenuId(undefined);
    setSidePanel(undefined);
    setCommandsOpen(false);
    setSelectedId(undefined);
    setSnapshot(undefined);
    setLoadingSession(false);
    setComposer(projectViews.current.readDraft(workspaceRef.current, undefined) ?? "");
    if (window.innerWidth <= 640) closeSidebar();
    requestAnimationFrame(() => composerRef.current?.focus());
  }, [healthy, navigationDisabled, history, setSelectedId, setSnapshot, closeSidebar, cancelOpening]);
  const openNewTaskRef = useRef(openNewTask);
  openNewTaskRef.current = openNewTask;

  useEffect(() => {
    let current = true;
    void transport.projectOpeners?.().then((openers) => { if (current) setProjectOpeners(openers); }, () => undefined);
    return () => { current = false; };
  }, [transport]);

  const setPinned = (projectId: string, sessionId: string, title: string, pinned: boolean) => runAction(async () => {
    if (!transport.pinSession) return;
    setDesktop(await transport.pinSession(projectId, sessionId, title, pinned));
  });

  /** Branch a conversation and open the branch, so the original stays as it was. */
  const forkSession = (session: RuntimeSessionSummary) => runAction(async () => {
    if (!transport.forkSession) return;
    const forked = await transport.forkSession(String(session.id));
    await refreshSessions(String(forked.id));
    await openSession(String(forked.id));
  });

  // A copy action always confirms or reports failure; a silent miss leaves the previous clipboard to be pasted.
  const copyText = (text: string, done: string) => {
    void writeClipboard(text).then((copied) => {
      if (copied) setCopyNotice(done);
      else setError("没能写入剪贴板，请重试。");
    });
  };
  useEffect(() => {
    if (!copyNotice) return;
    const timer = setTimeout(() => setCopyNotice(undefined), 1800);
    return () => clearTimeout(timer);
  }, [copyNotice]);

  /** Forget a folder in the sidebar; an active folder hands over to another one first. */
  const removeProject = async (projectId: string) => {
    if (!transport.removeProject) return;
    const other = desktop.projects?.find((project) => project.id !== projectId);
    if (projectId === desktop.projectId && other) await chooseWorkspace(other.id);
    await runAction(async () => { setDesktop(await transport.removeProject!(projectId)); });
  };

  const sessionMenuEntries = (session: RuntimeSessionSummary): SidebarMenuEntry[] => {
    const id = String(session.id);
    const title = session.title || session.preview || "新会话";
    const readOnly = isSessionReadOnly(session);
    const pinned = pinnedIds.has(id);
    const returnFocus = () => { dialogReturnFocusRef.current = taskMenuButtonRefs.current.get(id) ?? null; };
    return [
      ...(!readOnly && desktop.projectId && transport.pinSession ? [{ id: "pin", label: pinned ? "取消置顶" : "置顶会话", icon: "pin", shortcut: "P",
        onSelect: () => void setPinned(desktop.projectId!, id, title, !pinned) } as const] : []),
      ...(!readOnly ? [{ id: "rename", label: "重命名", icon: "pencil", shortcut: "R", onSelect: () => { returnFocus(); setRenameTarget(session); } } as const] : []),
      ...(!readOnly && transport.forkSession ? [{ id: "fork", label: "分叉会话", icon: "fork", shortcut: "F", onSelect: () => void forkSession(session) } as const] : []),
      "separator",
      { id: "copy-id", label: "复制会话 ID", icon: "copy", onSelect: () => copyText(id, "已复制会话 ID") },
      "separator",
      ...(!readOnly ? [{ id: "archive", label: "归档会话", icon: "archive", shortcut: "A", onSelect: () => { returnFocus(); setArchiveTarget(session); } } as const] : []),
      { id: "delete", label: "删除会话", icon: "trash", danger: true, onSelect: () => { returnFocus(); setDeleteTarget(session); } },
    ];
  };

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() === "b") {
        event.preventDefault();
        if (!event.repeat && !event.isComposing) toggleSidebar();
        return;
      }
      if (event.key === ",") { event.preventDefault(); if (!document.querySelector('[role="dialog"]')) { setSettingsPage("general"); setSettingsOpen(true); } return; }
      if (event.key.toLowerCase() !== "n") return;
      event.preventDefault();
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (healthy && !actionsDisabled) openNewTask();
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [actionsDisabled, healthy, openNewTask, toggleSidebar]);

  const renameSession = async (session: RuntimeSessionSummary, title: string) => {
    const normalized = title.trim();
    if (!normalized || isSessionReadOnly(session)) return;
    await runAction(async () => {
      await transport.renameSession(String(session.id), normalized);
      setRenameTarget(undefined);
      await refreshSessions(String(session.id));
    });
  };

  const archiveSession = async (session: RuntimeSessionSummary) => {
    if (isSessionReadOnly(session)) return;
    await runAction(async () => {
      const owner = projectionRef.current.state;
      await transport.archiveSession(String(session.id));
      setArchiveTarget(undefined);
      if (removeSessionFromView(String(session.id), "archive", owner)) await refreshSessions();
    });
  };

  const deleteSession = async (session: RuntimeSessionSummary) => {
    const sessionId = String(session.id);
    let deleted = false;
    removedSessions.current.add(sessionId);
    try {
      await runAction(async () => {
        const owner = projectionRef.current.state;
        await transport.deleteSession(sessionId);
        deleted = true;
        setDeleteTarget(undefined);
        if (removeSessionFromView(sessionId, "delete", owner)) await refreshSessions();
      });
    } finally {
      if (!deleted) removedSessions.current.delete(sessionId);
    }
  };

  const removeSessionFromView = (sessionId: string, action: "archive" | "delete", owner: DesktopState): boolean => {
    requestedProjectSession.current.consume(owner.projectId, sessionId);
    projectViews.current.forgetSession(owner.workspace, sessionId);
    sidebarActivity.current.forgetSession(owner.projectId ?? owner.workspace, sessionId);
    const draftPrefix = `${JSON.stringify([owner.workspace, sessionId]).slice(0, -1)},`;
    setInputDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith(draftPrefix))));
    const scope = JSON.stringify([owner.projectId, owner.workspace, sessionId]);
    setResultTargets((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== scope)));
    if (projectionRef.current.state.workspace !== owner.workspace) return false;
    coordinator.invalidateRequests("sessions", "snapshot", "diff");
    projectionRefreshes.cancel();
    setSessions(projectionRef.current.sessions.flatMap((session) => session.id !== sessionId ? [session]
      : action === "archive" ? [{ ...session, status: "archived" as const }] : []));
    setDesktop((current) => ({
      ...current,
      queuedBySession: Object.fromEntries(Object.entries(current.queuedBySession).filter(([id]) => id !== sessionId)),
      ...(current.projects ? { projects: current.projects.map((project) => project.id === owner.projectId
        ? { ...project, recentTasks: project.recentTasks.filter((task) => task.id !== sessionId) } : project) } : {}),
    }));
    if (selectedRef.current !== sessionId) return true;
    configRequestGate.current.invalidate();
    setSelectedId(undefined);
    setSnapshot(undefined);
    setComposer(projectViews.current.readDraft(owner.workspace, undefined) ?? "");
    setSidePanel(undefined);
    setCommandsOpen(false);
    setSettingsOpen(false);
    setLoadingSession(false);
    return true;
  };

  const resumeSession = async () => {
    if (!selectedId || selectedReadOnly) return;
    await runAction(async () => {
      const next = await coordinator.refreshSessionSnapshot(
        selectedId,
        () => transport.resumeSession(selectedId),
      );
      setSnapshot(next);
      await reloadSessionConfig(selectedId);
      requestAnimationFrame(() => composerRef.current?.focus());
    });
  };

  const saveSessionSettings = async (values: SessionSettingsValues) => {
    if (!permissionDefaults) return;
    await runAction(async () => {
      const permission = permissionDefaults;
      const currentReviewerKey = permission.reviewerModel ? modelKey(permission.reviewerModel) : "";
      if (values.permissionProfile !== permission.profile
        || values.reviewInstructions !== permission.reviewInstructions
        || values.reviewerModelKey !== currentReviewerKey || JSON.stringify(values.classifier) !== JSON.stringify(permission.classifier)) {
        const catalog = models.length > 0 ? models : sessionConfig?.model.models ?? [];
        const reviewer = modelFromKey(catalog, values.reviewerModelKey)
          ?? (values.reviewerModelKey === currentReviewerKey ? permission.reviewerModel : undefined);
        if (values.reviewerModelKey && !reviewer) throw new TypeError("请选择可用的审查模型。");
        if (permission.revision === undefined) throw new Error("请升级运行时后修改权限。");
        const updated = await transport.setPermission(values.permissionProfile, {
          expectedRevision: permission.revision, idempotencyKey: crypto.randomUUID(), classifier: values.classifier,
          reviewInstructions: values.reviewInstructions.trim() ? values.reviewInstructions : permission.reviewInstructions,
          reviewerModel: reviewer ? { provider: reviewer.provider, model: reviewer.model } : null,
        });
        setNewTaskPermissionConfig(updated);
        setPermissionDefaults(updated);
      }
      if (selectedId && sessionConfig && !selectedReadOnly && values.delegationPolicy && values.delegationPolicy !== sessionConfig.delegation.policy) await transport.setDelegation(selectedId, values.delegationPolicy);
      setSettingsOpen(false);
      if (selectedId) await reloadSessionConfig(selectedId);
    });
  };

  const reloadMcp = async () => {
    if (!selectedId || selectedReadOnly) return;
    await runAction(async () => {
      await transport.reloadMcp(selectedId);
      await reloadSessionConfig(selectedId);
    });
  };

  const changeMcpConnection = async (server: string, connect: boolean) => {
    if (!selectedId || selectedReadOnly) return;
    const operation = connect ? transport.connectMcp : transport.disconnectMcp;
    if (!operation) return;
    await runAction(async () => {
      let result;
      try { result = await operation(server, selectedId); }
      catch (cause) {
        await reloadSessionConfig(selectedId).catch(() => undefined);
        if (messageFor(cause).includes("Session is already running:")) {
          throw new Error("当前会话正在运行，结束后即可更改工具连接。");
        }
        throw new Error(connect ? "连接失败，请检查本机配置后重试。" : "暂时无法断开连接，请重试。");
      }
      await reloadSessionConfig(selectedId);
      if (connect && result.status !== "running") {
        throw new Error(result.status === "auth_required" ? "需要先在本机配置中完成授权，再重试连接。" : "连接未成功，可以检查配置后重试。");
      }
    });
  };

  const chooseCommand = (command: DesktopCommand) => {
    if (selectedReadOnly) return;
    setCommandsOpen(false);
    setCommandIndex(0);
    if (command.group === "prompt") {
      setComposer(command.prompt);
      composerRef.current?.focus();
    } else {
      if (/^\/[^\s]*$/.test(composer)) setComposer("");
      if (command.group === "settings") openSettings(command.page);
      else if (command.group === "advanced") openAdvancedTask();
    }
  };

  const attachImages = (files: File[]) => {
    if (!composerEditable || !files.length) return;
    const queue = imageQueue.current;
    if (actionInFlightRef.current && !queue.length) return;
    composerRef.current?.focus();
    queue.push(files);
    if (queue.length > 1) return;
    void runAction(async () => {
      setReadingImages(true);
      setCommandsOpen(false);
      let count = images.length;
      try {
        while (queue.length) {
          const batch = queue[0]!;
          try {
            if (count + batch.length > MAX_PROMPT_IMAGES) throw new Error(`每条消息最多可添加 ${MAX_PROMPT_IMAGES} 张图片。`);
            const added: DesktopPromptImage[] = [];
            for (const file of batch) added.push(await readComposerImage(file));
            setImageDrafts((current) => ({ ...current, [conversationScope]: [...(current[conversationScope] ?? []), ...added] }));
            count += added.length;
          } catch (cause) {
            setError(messageFor(cause));
          }
          queue.shift();
        }
      } finally {
        queue.length = 0;
        setReadingImages(false);
      }
    });
  };

  const addQuote = (text: string, source: QuoteSource) => {
    if (!composerEditable) return;
    setQuoteDrafts((current) => ({ ...current, [conversationScope]: [...(current[conversationScope] ?? []), { id: crypto.randomUUID(), text, source }] }));
    requestAnimationFrame(() => composerRef.current?.focus());
  };
  const removeQuote = (id: string) => {
    setQuoteDrafts((current) => ({ ...current, [conversationScope]: (current[conversationScope] ?? []).filter((quote) => quote.id !== id) }));
    composerRef.current?.focus();
  };
  /** Sent quotes leave the composer; a conversation that never started keeps them for the retry. */
  const finishQuoteDraft = (retrySessionId?: string) => {
    if (!quotes.length) return;
    setQuoteDrafts((current) => {
      const next = { ...current };
      delete next[conversationScope];
      if (retrySessionId) next[JSON.stringify([desktop.projectId, desktop.workspace, retrySessionId])] = quotes;
      return next;
    });
  };

  const finishImageDraft = (retrySessionId?: string) => {
    if (!images.length) return;
    setImageDrafts((current) => {
      const next = { ...current };
      delete next[conversationScope];
      if (retrySessionId) next[JSON.stringify([desktop.projectId, desktop.workspace, retrySessionId])] = images;
      return next;
    });
  };

  const submit = async () => {
    const draft = composer.trim();
    if (!hasDraft || !composerEditable || actionInFlightRef.current) return;
    const localCommand = matchingDesktopCommands(draft).find((command) => `/${command.id}` === draft.toLowerCase());
    if (!images.length && localCommand) { chooseCommand(localCommand); return; }
    const text = resultTarget ? `请修改文件「${resultTarget}」：\n${draft}` : draft;
    setCommandsOpen(false);
    history.live();
    await runAction(async () => {
      if (localModel && isRetiredModel(localModel.provider, localModel.model)) {
        throw new Error(`${localModel.model} 已停用。请在输入框下方选择其他模型后发送。`);
      }
      const model = modelFromKey(composerCatalog, composerModelKey);
      if (images.length && ((model?.inputCapabilities && !model.inputCapabilities.includes("image"))
        || (!model && sessionConfig?.model.modelOrigin === "unregistered"))) {
        throw new Error(`${model?.displayName ?? model?.model ?? localModel?.model ?? "当前模型"} 仅支持文字。请在输入框下方选择支持图片的模型后发送。`);
      }
      const title = conversationTitle(text || quotes[0]?.text || images[0]?.filename || "");
      const prompt = promptWithQuotes(quotes, text);
      if (!selectedId) {
        const chosen = newChatChoice || images.length ? model : undefined;
        const workspace = desktop.workspace;
        const permissionProfile = draftMode ?? newTaskPermissionConfig?.profile;
        const created = await transport.createSession({ title, prompt, ...(permissionProfile ? { permissionProfile } : {}), ...(images.length ? { images } : {}),
          ...(chosen ? { modelSelection: { provider: chosen.provider, model: chosen.model } } : {}),
          ...(chosen && newChatChoice?.reasoningLevel ? { reasoningLevel: newChatChoice.reasoningLevel } : {}),
          ...(chosen && newChatChoice?.serviceTier ? { serviceTier: newChatChoice.serviceTier } : {}) });
        setSessionListStatus("active");
        if (created.startState !== "not_started") projectViews.current.remember(workspace, undefined, "");
        finishImageDraft(created.startState === "not_started" ? created.sessionId : undefined);
        finishQuoteDraft(created.startState === "not_started" ? created.sessionId : undefined);
        await refreshSessions(created.sessionId);
        // Never offer a one-click retry when the runtime may already have accepted the prompt.
        setComposer(created.startState === "not_started" ? text : "");
        if (created.failure) throw new Error(createFailureMessage(created));
      } else {
        if (selectedSession?.title === "新会话" && !presentation?.chat.items.some((item) => item.kind === "message" && item.role === "user")) {
          await transport.renameSession(selectedId, title);
        }
        await transport.send(selectedId, prompt, "followup", images.length ? images : undefined);
        finishImageDraft();
        finishQuoteDraft();
        projectViews.current.remember(desktop.workspace, selectedId, "");
        setResultTargets((current) => {
          if (current[conversationScope] !== resultTarget) return current;
          const next = { ...current };
          delete next[conversationScope];
          return next;
        });
        if (projectionRef.current.state.workspace === desktop.workspace && selectedRef.current === selectedId) setComposer("");
      }
      requestAnimationFrame(() => composerRef.current?.focus());
    });
  };

  const stop = async () => {
    if (!selectedId || selectedReadOnly) return;
    await runAction(async () => {
      await transport.stop(selectedId);
    });
  };

  // A task's settings load after it is opened. Until then the composer (still disabled) keeps
  // showing the task's last known settings, or the previous task's, instead of collapsing to
  // placeholders for a frame and shifting its controls.
  if (selectedId && sessionConfig) rememberSessionConfig(knownSessionConfigs.current, selectedId, sessionConfig);
  const shownSessionConfig = sessionConfig ?? (selectedId ? knownSessionConfigs.current.get(selectedId) ?? lastShownSessionConfig.current : undefined);
  if (shownSessionConfig) lastShownSessionConfig.current = shownSessionConfig;
  const permissionConfig = selectedId ? shownSessionConfig?.permission : newTaskPermissionConfig;
  const composerMode = selectedId ? permissionConfig?.profile : draftMode ?? permissionConfig?.profile;
  const bashNotice = selectedReadOnly ? undefined : bashDisabledNotice(permissionConfig, composerMode);
  const composerCatalog = models.length ? models : shownSessionConfig?.model.models ?? [];
  const localModel = shownSessionConfig?.model.modelSelection;
  const missingLocalModel = localModel && !composerCatalog.some((model) => modelKey(model) === modelKey(localModel)) ? localModel : undefined;
  const unregisteredNotice = selectedId && !selectedReadOnly ? unregisteredModelNotice(sessionConfig?.model) : undefined;
  const suggestedModelKey = unregisteredNotice?.suggestedModel ? modelKey(unregisteredNotice.suggestedModel) : undefined;
  const suggestedModelEntry = suggestedModelKey ? modelFromKey(composerCatalog, suggestedModelKey) : undefined;
  const composerModelKey = selectedId
    ? shownSessionConfig ? createSessionModelSettingsDraft(composerCatalog, shownSessionConfig.model).modelKey : ""
    : newChatChoice?.modelKey ?? createNewTaskDraft(composerCatalog).modelKey;
  const composerReasoning = selectedId ? shownSessionConfig?.model.reasoningLevel ?? "" : newChatChoice?.reasoningLevel ?? "";
  const composerReasoningLevels = missingLocalModel && composerModelKey === modelKey(missingLocalModel)
    ? shownSessionConfig?.model.availableReasoningLevels ?? []
    : composerModelKey ? availableReasoningLevels(composerCatalog, composerModelKey) : [];
  const composerServiceTier = selectedId ? shownSessionConfig?.model.serviceTier ?? "" : newChatChoice?.serviceTier ?? "";
  const composerServiceTiers = composerModelKey ? availableServiceTiers(composerCatalog, composerModelKey) : [];
  const composerChoicesDisabled = runtimeActionsDisabled || (selectedId ? !sessionConfig : !healthy);

  const changeComposerModel = (key: string) => {
    if (!selectedId) {
      const levels = availableReasoningLevels(composerCatalog, key);
      const tiers = availableServiceTiers(composerCatalog, key);
      setNewChatChoice((current) => ({ modelKey: key,
        reasoningLevel: current?.reasoningLevel && levels.includes(current.reasoningLevel) ? current.reasoningLevel : "",
        ...(current?.serviceTier && tiers.includes(current.serviceTier) ? { serviceTier: current.serviceTier } : {}) }));
      return;
    }
    const model = modelFromKey(composerCatalog, key);
    if (!model || selectedReadOnly) return;
    void runAction(async () => {
      await transport.setModel(selectedId, { provider: model.provider, model: model.model });
      await reloadSessionConfig(selectedId);
    });
  };

  const changeComposerReasoning = (level: ReasoningLevel) => {
    if (!selectedId) {
      setNewChatChoice((current) => ({ ...current, modelKey: current?.modelKey ?? composerModelKey, reasoningLevel: level }));
      return;
    }
    if (selectedReadOnly || level === sessionConfig?.model.reasoningLevel) return;
    void runAction(async () => {
      await transport.setReasoning(selectedId, level);
      await reloadSessionConfig(selectedId);
    });
  };

  const changeComposerServiceTier = (tier: ServiceTier) => {
    if (!selectedId) {
      setNewChatChoice((current) => ({ modelKey: current?.modelKey ?? composerModelKey, reasoningLevel: current?.reasoningLevel ?? "", serviceTier: tier }));
      return;
    }
    if (selectedReadOnly || tier === (sessionConfig?.model.serviceTier ?? "standard")) return;
    void runAction(async () => {
      await transport.setServiceTier(selectedId, tier);
      await reloadSessionConfig(selectedId);
    });
  };

  const applyComposerPermission = (profile: RuntimePermissionProfileId) => {
    if (!selectedId) { setDraftMode(profile); return; }
    void runAction(async () => {
      if (sessionConfig?.permission.revision === undefined || sessionConfig.permission.rootSessionId !== selectedId) throw new Error("请刷新当前会话的权限设置。");
      await transport.setPermission(profile, { sessionId: selectedId, expectedRevision: sessionConfig.permission.revision, idempotencyKey: crypto.randomUUID() });
      await reloadSessionConfig(selectedId);
    });
  };
  // Session loopback is no longer offered: commands that need a local service ask for approval
  // like any other network access. A session that turned it on earlier can still turn it off.
  const existingLoopback = selectedId && !selectedReadOnly ? sessionLoopbackChip(sessionConfig?.permission, composerMode) : undefined;
  const loopbackChip = existingLoopback?.on ? existingLoopback : undefined;
  const applySessionLoopback = (enabled: boolean) => {
    if (!selectedId) return;
    void runAction(async () => {
      if (sessionConfig?.permission.revision === undefined || sessionConfig.permission.rootSessionId !== selectedId) throw new Error("请刷新当前会话的权限设置。");
      // Off resolves only after the commands that relied on it have been stopped.
      await transport.setSessionLoopback(selectedId, enabled, { expectedRevision: sessionConfig.permission.revision, idempotencyKey: crypto.randomUUID() });
      await reloadSessionConfig(selectedId);
    });
  };
  const toggleSessionLoopback = () => {
    if (loopbackChip) applySessionLoopback(false);
  };
  const changeComposerPermission = (profile: RuntimePermissionProfileId) => {
    if (needsFullAccessConfirmation(composerMode, profile)) setFullAccessConfirmOpen(true);
    else applyComposerPermission(profile);
  };

  async function runAction(action: () => Promise<void>): Promise<void> {
    if (actionInFlightRef.current) return;
    actionInFlightRef.current = true;
    setWorking(true);
    setError(undefined);
    try {
      await action();
    } catch (cause) {
      setError(messageFor(cause));
    } finally {
      actionInFlightRef.current = false;
      setWorking(false);
    }
  }

  const actionNotice = error || resyncRetryAvailable ? (
    <aside className="floating-alert">
      <Icon name="warning" />
      <div className="floating-alert-content">
        <p role="alert">{error ?? "同步已暂停，运行时就绪后可重试。"}</p>
        {resyncRetryAvailable && resyncing ? (
          <div className="floating-alert-actions">
            <button type="button" className="secondary" onClick={() => manualResyncRetry.current()}>重试同步</button>
            <button type="button" className="secondary" disabled={!workspaceSwitchEnabled} onClick={() => void chooseWorkspace()}>切换目录…</button>
          </div>
        ) : null}
      </div>
      {error ? <button type="button" className="floating-alert-close" aria-label="关闭错误提示" onClick={() => setError(undefined)}><Icon name="close" /></button> : null}
    </aside>
  ) : null;

  return (
    <ActionNoticeContext.Provider value={actionNotice}>
    <MarkdownHostProvider value={markdownHost}>
    <div className="app-shell" data-settling={pendingProjectId || openingSessionId || loadingSession || resyncing
      || (selectedId && !sessionConfig && shownSessionConfig) ? "true" : undefined}>
      {migrationNotice ? <aside className="floating-alert migration-notice" role="status"><span>{PERMISSION_MIGRATION_NOTICE}</span>
        <button type="button" className="secondary" aria-label="确认迁移提示" onClick={confirmMigrationNotice}>知道了</button></aside> : null}
      <header className="titlebar">
        <div className="titlebar-leading">
          <button
            ref={sidebarToggleRef}
            className="chrome-button"
            type="button"
            data-dialog-fallback-focus="true"
            aria-label={sidebarOpen ? "Hide sidebar" : "Show sidebar"}
            aria-pressed={sidebarOpen}
            aria-keyshortcuts="Meta+B Control+B"
            title={sidebarOpen ? "收起侧边栏（⌘B）" : "展开侧边栏（⌘B）"}
            onClick={toggleSidebar}
          >
            <Icon name="sidebar" />
          </button>
          <div className="title-context">
            <span className="title-project">{projectLabel}</span>
            <span aria-hidden="true">/</span>
            {selectedSession && !selectedReadOnly ? (
              <button
                type="button"
                className="title-rename-trigger"
                aria-label={`重命名会话：${selectedTitle}`}
                title="点击重命名会话"
                disabled={actionsDisabled}
                onClick={() => {
                  dialogReturnFocusRef.current = null;
                  setRenameTarget(selectedSession);
                }}
              >
                <h1>{selectedTitle}</h1>
              </button>
            ) : <h1>{selectedId ? selectedTitle : "新会话"}</h1>}
          </div>
        </div>
        <div className="titlebar-actions">
          {selectedId ? <button type="button" className="conversation-panel-trigger" aria-pressed={activePanel?.view === "progress"} onClick={() => activePanel?.view === "progress" ? closePanel() : openPanel("progress")}><Icon name="activity" />进展</button> : null}
          {hasResults ? <button type="button" className="conversation-panel-trigger" aria-pressed={activePanel?.view === "files"} onClick={() => activePanel?.view === "files" ? closePanel() : openPanel("files")}>交付文件</button> : null}
          {selectedId && transport.listProjectDirectory ? <button type="button" className="conversation-panel-trigger" aria-pressed={activePanel?.view === "project"} onClick={() => activePanel?.view === "project" ? closePanel() : openPanel("project")}><Icon name="files" />文件</button> : null}
          {processes?.rows.length ? <button type="button" className="conversation-panel-trigger" aria-pressed={activePanel?.view === "processes"} onClick={() => activePanel?.view === "processes" ? closePanel() : openPanel("processes")}>进程{processes.running ? ` ${processes.running}` : ""}</button> : null}
          {changeTarget ? <button type="button" className="conversation-panel-trigger" aria-pressed={activePanel?.view === "changes"} onClick={() => activePanel?.view === "changes" ? closePanel() : openPanel("changes")}>改动{turnChanges?.files.length ? ` ${turnChanges.files.length}` : ""}</button> : null}
          {selectedId && !selectedReadOnly ? <button className="icon-button" aria-label="Task runtime settings" title="会话设置" disabled={runtimeActionsDisabled || !sessionConfig} onClick={() => openSettings("models")}><Icon name="more" /></button> : null}
        </div>
      </header>

      <div className="status-stack">
        {sidecarGuidance ? (
          <div className="runtime-guidance" role={desktop.sidecar.phase === "error" ? "alert" : "status"}>
            <span>{sidecarGuidance.message}</span>
            <button className="secondary" disabled={!workspaceSwitchEnabled} onClick={() => void chooseWorkspace()}>
              {sidecarGuidance.actionLabel}
            </button>
          </div>
        ) : null}
      </div>

      <main className={`workspace-grid ${sidebarOpen ? "" : "sidebar-collapsed"}`}
        style={{ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties}>
        {sidebarOpen && viewportWidth > 640 ? <SidebarResizeHandle width={sidebarWidth} minWidth={180} maxWidth={maxSidebarWidth}
          onResize={setPreferredSidebarWidth} onReset={() => setPreferredSidebarWidth(undefined)} /> : null}
        <aside id="workspace-sidebar" ref={sidebarRef} className="sidebar panel" aria-hidden={!sidebarOpen} inert={!sidebarOpen}>
          <div className="brand" aria-label="Chili">
            <ChiliMark />
            <span>Chili</span>
            {buildInfo.channel === "preview" ? <small className="desktop-build-label" data-testid="desktop-build-label" title={buildInfo.label}>{buildInfo.label}</small> : null}
          </div>
          <div className="sidebar-actions">
            <button className="new-task-button" aria-label="New task" disabled={!healthy || navigationDisabled} onClick={openNewTask}>
              <span><Icon name="plus" />新建会话</span>
              <kbd aria-hidden="true">⌘N</kbd>
            </button>
            <div className="sidebar-search" data-pinned={Boolean(sessionQuery) || sessionListStatus === "archived"}>
              <label className="session-search">
                <Icon name="search" />
                <input
                  type="search"
                  aria-label="Search tasks"
                  value={sessionQuery}
                  onChange={(event) => { setTaskMenuId(undefined); setSessionQuery(event.target.value); }}
                  onKeyDown={(event) => { if (event.key === "Escape" && !isCompositionKey(event.nativeEvent)) { setSessionQuery(""); setSessionListStatus("active"); event.currentTarget.blur(); } }}
                  placeholder="搜索会话"
                />
              </label>
              <div className="session-filters" role="tablist" aria-label="Task status">
                <button
                  type="button"
                  role="tab"
                  aria-selected={sessionListStatus === "active"}
                  className={sessionListStatus === "active" ? "active" : ""}
                  onClick={() => { setTaskMenuId(undefined); setSessionListStatus("active"); }}
                >
                  会话 <span>{sessions.filter((session) => session.status === "active").length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={sessionListStatus === "archived"}
                  className={sessionListStatus === "archived" ? "active" : ""}
                  onClick={() => { setTaskMenuId(undefined); setSessionListStatus("archived"); }}
                >
                  已归档 <span>{sessions.filter((session) => session.status === "archived").length}</span>
                </button>
              </div>
            </div>
          </div>
          <PinnedTasks projects={desktop.projects ?? []} activeId={desktop.projectId} selectedSessionId={selectedId} disabled={!workspaceSwitchEnabled}
            onOpen={(projectId, sessionId) => {
              if (projectId === desktop.projectId) void openSessionSmoothly(sessionId);
              else void chooseWorkspace(projectId, sessionId);
              if (window.innerWidth <= 640) closeSidebar();
            }}
            onUnpin={(projectId, sessionId, title) => void setPinned(projectId, sessionId, title, false)}
            onCopyId={(sessionId) => copyText(sessionId, "已复制会话 ID")} />
          <div className="directory-heading"><span>目录</span><div><button className="icon-button" aria-label="Add project" title="打开目录" disabled={!workspaceSwitchEnabled} onClick={() => void chooseWorkspace()}><Icon name="plus" /></button></div></div>
          <ProjectSidebar projects={desktop.projects ?? []} activeId={desktop.projectId} pendingId={pendingProjectId} disabled={!workspaceSwitchEnabled}
            pendingSessionId={pendingSessionId} taskTotals={taskTotals.current} onPrefetch={prefetchProject}
            selectedSessionId={selectedId} revealKey={JSON.stringify([sessionQuery, sessionListStatus])}
            onActivate={(id, sessionId) => void chooseWorkspace(id, sessionId)}
            onNewSession={openNewTask}
            actions={{
              openers: projectOpeners,
              onNewSessionIn: (projectId) => void chooseWorkspace(projectId, undefined, { newTask: true }),
              ...(transport.revealProject ? { onReveal: (projectId: string) => void runAction(async () => { await transport.revealProject!(projectId); }) } : {}),
              ...(transport.openProject ? { onOpenIn: (projectId: string, app: DesktopProjectOpener) => void runAction(async () => { await transport.openProject!(projectId, app); }) } : {}),
              onCopyPath: (path: string) => copyText(path, "已复制路径"),
              ...(transport.removeProject ? { onRemove: (projectId: string) => void removeProject(projectId) } : {}),
            }}>
          {(initialLimit) => <section className="session-section">
            <div className="section-heading">
              <p className="eyebrow">{sessionListStatus === "active" ? "Recent tasks" : "Archived tasks"}</p>
              <span>{visibleSessions.length}</span>
            </div>
            <SessionList key={JSON.stringify([desktop.projectId, sessionQuery, sessionListStatus, initialLimit])} sessions={visibleSessions} selectedId={selectedId} initialLimit={initialLimit}>
              {(session) => (
                <div className={`session-entry ${taskMenuId === session.id ? "menu-open" : ""}`} key={session.id}
                  onContextMenu={(event) => {
                    if (!canExposeTaskActions(session) || actionsDisabled) return;
                    event.preventDefault();
                    setTaskMenuAt({ x: event.clientX, y: event.clientY });
                    setTaskMenuId(String(session.id));
                  }}>
                  <button
                    className={`session-row ${(holdingProjectLayout ? undefined : openingSessionId ?? selectedId) === session.id ? "selected" : ""}`}
                    aria-busy={openingSessionId === session.id || undefined}
                    disabled={navigationDisabled || !canOpenSession({ healthy, resyncing })}
                    onPointerEnter={() => prefetchSession(session.id)}
                    onPointerLeave={() => prefetchSession(undefined)}
                    onFocus={() => prefetchSession(session.id)}
                    onClick={() => {
                      setTaskMenuId(undefined);
                      void openSessionSmoothly(session.id);
                      if (window.innerWidth <= 640) closeSidebar();
                    }}
                  >
                    <span className="session-glyph" aria-hidden="true"><Icon name={session.status === "archived" ? "archive" : "message"} /></span>
                    <span className="session-copy">
                      <span className="session-title">{session.title || session.preview || "新会话"}</span>
                      <span className="session-meta">
                        {formatRelativeTime(session.updatedAt)}
                        {(desktop.queuedBySession[session.id] ?? 0) > 0 ? ` · 待处理 ${desktop.queuedBySession[session.id]}` : ""}
                      </span>
                    </span>
                    <SessionActivityBadge
                      {...sidebarActivity.current.read(desktop.projectId ?? desktop.workspace, session.id)}
                      {...(session.id === selectedId && presentation?.chat.status && presentation.chat.status !== "unknown"
                        ? { status: presentation.chat.status } : {})}
                      queuedCount={desktop.queuedBySession[session.id] ?? 0}
                      archived={session.status === "archived"} />
                  </button>
                  {canExposeTaskActions(session) ? (
                    <>
                      <button
                        ref={(node) => {
                          const id = String(session.id);
                          if (node) taskMenuButtonRefs.current.set(id, node);
                          else taskMenuButtonRefs.current.delete(id);
                        }}
                        className="session-menu-button"
                        type="button"
                        aria-label={`Task actions for ${session.title || session.preview || "新会话"}`}
                        aria-haspopup="menu"
                        aria-expanded={taskMenuId === session.id}
                        disabled={actionsDisabled}
                        onClick={(event) => {
                          const box = event.currentTarget.getBoundingClientRect();
                          setTaskMenuAt({ x: box.right + 6, y: box.top - 6 });
                          setTaskMenuId((current) => current === String(session.id) ? undefined : String(session.id));
                        }}
                      >
                        <Icon name="more" />
                      </button>
                      {taskMenuId === session.id && taskMenuAt ? (
                        <SidebarMenu ref={taskMenuRef} label={`Task actions for ${session.title || session.preview || "新会话"}`}
                          entries={sessionMenuEntries(session)} at={taskMenuAt} onClose={() => setTaskMenuId(undefined)} />
                      ) : null}
                    </>
                  ) : null}
                </div>
              )}
            </SessionList>
              {healthy && sessions.length === 0 ? <p className="empty-copy sidebar-empty">这个目录的会话会出现在这里。</p> : null}
              {healthy && sessions.length > 0 && visibleSessions.length === 0 ? (
                <p className="empty-copy sidebar-empty">没有找到匹配的会话。</p>
              ) : null}
              {!healthy ? <p className="empty-copy sidebar-empty">{desktop.workspace ? "正在连接目录…" : "打开一个目录，开始你的第一个想法。"}</p> : null}
          </section>}
          </ProjectSidebar>
          <footer className="workspace-picker">
            <button className="sidebar-settings" aria-label="打开设置" title="设置（⌘ ,）" onClick={() => openSettings()}>
              <Icon name="settings" /><span>设置</span>
              <span className="sidebar-runtime-status" title="Local runtime status"><span className={`mini-status phase-${desktop.sidecar.phase}`} /><span>{healthy ? "本机工作空间" : desktop.sidecar.phase === "starting" || desktop.sidecar.phase === "recovering" ? "正在连接…" : "等待打开目录"}</span><span className="sr-only">{desktop.sidecar.phase}</span></span>
            </button>
          </footer>
        </aside>

        <section className={`conversation panel ${emptyConversation ? "is-empty" : ""}`}>
          {selectedReadOnly ? (
            <div className="read-only-banner" role="status">
              <Icon name="archive" />
              <span>此会话已归档，可以查看历史记录。</span>
            </div>
          ) : null}

          <div className={`conversation-stage ${activePanel && !narrowPanel ? "has-side-panel" : ""} ${showPanelExpanded ? "side-panel-expanded" : ""}`}
            style={panelWidth !== undefined ? { "--side-panel-width": `${panelWidth}px` } as CSSProperties : undefined}>
          <div className="conversation-dialogue" inert={showPanelExpanded} aria-hidden={showPanelExpanded || undefined}>
          <div className="conversation-body">
          <div className="chat-surface">
          {transport.conversationPage && selectedId && !emptyConversation ? <ConversationTimeline key={conversationScope} transport={conversationTransport} sessionId={selectedId} revision={snapshot} workspace={desktop.workspace} projectId={desktop.projectId}
            inputQueue={snapshot?.inputQueue} statusNote={conversationStatusNote(snapshot?.events ?? [], selectedId, presentation?.chat.status, presentation?.chat.statusReason)}
            agents={shownAgentChips} onOpenAgents={() => openPanel("progress")} onQuote={composerEditable ? addQuote : undefined}
            status={presentation?.chat.status} liveTool={liveTool} livePartText={livePartText} expandWork={preferences.expandWork} onOpenResult={(path) => openPanel("files", path)}
            changeCard={changeTarget && turnChanges?.files.length ? { turnId: changeTarget.turnId,
              node: <ChangeSummaryCard summary={turnChanges} onOpen={() => openPanel("changes")} /> } : undefined} /> : <>
            {historyPage ? <div className="conversation-history" role="navigation" aria-label="会话历史">
              <span>正在查看主会话历史。</span>
              <button className="secondary" disabled={historyState.loading || !historyPage.nextBeforeEventId} onClick={() => void history.older()}>更早的记录</button>
              <button className="secondary" disabled={historyState.loading || !historyState.canGoNewer} onClick={() => void history.newer()}>较新的记录</button>
              <button className="secondary" onClick={() => history.live()}>返回实时对话</button>
            </div> : snapshot?.truncated ? <div className="conversation-history" role="status">
              <span>当前显示最近的一段记录。</span>
              {projectTransport(desktop).history ? <button className="secondary" disabled={historyState.loading || !healthy || resyncing} onClick={() => void history.open()}>查看主会话历史</button> : null}
            </div> : null}
            {historyState.scope === historyScope && historyState.loading ? <p role="status">正在读取历史记录…</p> : null}
            {historyState.scope === historyScope && historyState.error ? <p className="transcript-warning" role="alert">{historyState.error}</p> : null}
          <TimelineViewport scopeKey={JSON.stringify([desktop.projectId, desktop.workspace, selectedId, historyPage ? "history" : "live", historyPage?.nextBeforeEventId])}>
            {historyPage?.truncated && !historyPage.nextBeforeEventId ? <p className="transcript-warning" role="status">部分历史记录未能完整加载。</p> : null}
            {loadingSession ? <p className="empty-copy centered">正在恢复会话…</p> : workspaceStarting && !selectedId ? <p className="empty-copy centered">正在连接 {projectLabel}…</p> : null}
            {historyPage && !loadingSession && timelineItems.length === 0 ? <p className="empty-copy centered">此页没有可显示的对话，可以继续查看更早的记录。</p> : null}
            {!loadingSession && timelineItems.map((item) => <Fragment key={`${item.kind}:${item.id}`}>
              <TimelineItem item={item} expandWork={preferences.expandWork} />
              {transport.readResult && (deliveriesByItem.get(item.id) ?? []).map((result) => <DeliveryCard key={result.id} result={result} onOpen={(path) => openPanel("files", path)} />)}
            </Fragment>)}
            {emptyConversation ? <div className="welcome-card">
              <h2>{desktop.workspace ? `在 ${projectLabel} 里想做点什么？` : "你想做点什么？"}</h2>
              {!desktop.workspace ? <button className="secondary" disabled={!workspaceSwitchEnabled} onClick={() => void chooseWorkspace()}><Icon name="folder" />打开一个目录</button> : null}
            </div> : null}
          </TimelineViewport>
          </>}
          </div>
          </div>

          {presentation && transport.resolveApproval ? (
            <ApprovalDock key={conversationScope} approvals={approvalCards} records={presentation.runtime.approvals}
              disabled={runtimeActionsDisabled} resolve={transport.resolveApproval.bind(transport)} />
          ) : null}

          {presentation && presentation.pendingInputs.length > 0 ? (
            <div className="blocking-dock">
              {presentation.pendingInputs.map((input) => {
                const draftKey = JSON.stringify([desktop.workspace, selectedId, input.id]);
                return (
                <UserInputCard
                  key={draftKey}
                  request={input}
                  draft={inputDrafts[draftKey] ?? createUserInputDraft()}
                  onDraftChange={(draft) => setInputDrafts((current) => ({ ...current, [draftKey]: draft }))}
                  disabled={runtimeActionsDisabled}
                  submit={(answers) => runAction(async () => {
                    if (selectedReadOnly) return;
                    await transport.resolveUserInput(input.id, answers);
                    setInputDrafts((current) => { const next = { ...current }; delete next[draftKey]; return next; });
                    await reloadSelected();
                  })}
                />
              ); })}
            </div>
          ) : null}

          <div className="composer-wrap">
            {resultTarget ? <div className="composer-result-target"><span>正在修改：{resultTarget}</span><button type="button" aria-label="取消修改对象" onClick={() => setResultTargets((current) => { const next = { ...current }; delete next[conversationScope]; return next; })}><Icon name="close" /></button></div> : null}
            <div className="composer">
              {commandsOpen && commands.length > 0 ? <div id="composer-commands" className="composer-command-menu" role="listbox" aria-label="斜杠命令">
                <p>按需使用</p>{commands.map((command, index) => <button id={`command-${command.id}`} key={command.id} type="button" role="option" aria-selected={index === commandIndex % commands.length}
                  onMouseDown={(event) => event.preventDefault()} onClick={() => chooseCommand(command)}><span>/{command.id}</span><small>{command.label}</small></button>)}
              </div> : null}
              {quotes.length > 0 ? <div className="composer-quotes" aria-label="引用内容">
                {quotes.map((quote) => <div className="composer-quote" key={quote.id}>
                  <small>{quoteSourceLabel(quote.source)}</small>
                  <p title={quote.text}>{quote.text}</p>
                  <button type="button" aria-label="移除引用" disabled={!composerEditable} onClick={() => removeQuote(quote.id)}><Icon name="close" /></button>
                </div>)}
              </div> : null}
              {images.length > 0 ? <div className="composer-images" aria-label="待发送图片">
                {images.map((image, index) => <div className="composer-thumbnail" key={index}>
                  <img src={`data:${image.mimeType};base64,${image.data}`} alt={image.filename} />
                  <button type="button" disabled={!composerEditable || readingImages} aria-label={`移除 ${image.filename}`}
                    onClick={() => {
                      setImageDrafts((current) => ({ ...current, [conversationScope]: images.filter((_, i) => i !== index) }));
                      composerRef.current?.focus();
                    }}><Icon name="close" /></button>
                </div>)}
              </div> : null}
              <textarea
                ref={composerRef}
                onPaste={(event) => {
                  const files = clipboardImages(event.clipboardData.files, event.clipboardData.items);
                  if (!files.length) return;
                  event.preventDefault();
                  attachImages(files);
                }}
                aria-label="Message composer"
                value={composer}
                onChange={(event) => {
                  setComposer(event.target.value);
                  setCommandsOpen(event.target.value.startsWith("/"));
                  setCommandIndex(0);
                }}
                onKeyDown={(event) => {
                  if (isCompositionKey(event.nativeEvent)) return;
                  if (commands.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                    event.preventDefault(); setCommandIndex((index) => (index + (event.key === "ArrowDown" ? 1 : -1) + commands.length) % commands.length); return;
                  }
                  // An empty composer removes the last quote as a whole, like a backspace over one token.
                  if (event.key === "Backspace" && quotes.length && !composer && event.currentTarget.selectionStart === 0) {
                    event.preventDefault(); removeQuote(quotes.at(-1)!.id); return;
                  }
                  if (event.key === "Escape") {
                    if (commandsOpen) setCommandsOpen(false);
                    else if (activity.canStop && selectedId && !runtimeActionsDisabled) { event.preventDefault(); void stop(); }
                    return;
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    if (commands.length) chooseCommand(commands[commandIndex % commands.length]!);
                    else if (composerEditable) void submit();
                  }
                }}
                placeholder={selectedReadOnly ? "已归档的会话仅供查看" : resultTarget ? "想怎么修改这个文件？" : emptyConversation ? "描述你的编码任务…"
                  : activity.canStop ? "补充说明，会在下一步读取…" : "继续对话…"}
                aria-expanded={commandsOpen && commands.length > 0}
                aria-controls={commandsOpen && commands.length > 0 ? "composer-commands" : undefined}
                aria-activedescendant={commandsOpen && commands.length > 0 ? `command-${commands[commandIndex % commands.length]!.id}` : undefined}
                disabled={!composerEditable}
                rows={2}
              />
              <div className="composer-actions">
                <div className="composer-context">
                  {!selectedReadOnly ? <>
                    <ComposerAddMenu key={conversationScope} disabled={!composerEditable}
                      onChooseImage={() => imagePicker.current?.click()} onOpenTools={() => openSettings("tools")} />
                    <input ref={imagePicker} type="file" hidden multiple accept={PROMPT_IMAGE_TYPES.join(",")}
                      onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ""; attachImages(files); }} />
                  </> : null}
                  {permissionConfig && composerMode && !selectedReadOnly ? <ComposerPermissionChip profiles={permissionConfig.profiles} value={composerMode}
                    disabled={composerChoicesDisabled} onChange={changeComposerPermission}
                    loopback={loopbackChip} onToggleLoopback={toggleSessionLoopback} /> : null}
                </div>
                <div className="composer-buttons">
                  {!selectedReadOnly ? <ComposerModelChip models={composerCatalog} modelKey={composerModelKey} reasoning={composerReasoning}
                    reasoningLevels={composerReasoningLevels} serviceTier={composerServiceTier} serviceTiers={composerServiceTiers}
                    disabled={composerChoicesDisabled || !composerCatalog.length}
                    fallback={missingLocalModel && !isRetiredModel(missingLocalModel.provider, missingLocalModel.model) ? missingLocalModel : undefined}
                    onModel={changeComposerModel} onReasoning={changeComposerReasoning} onServiceTier={changeComposerServiceTier} /> : null}
                  {activity.kind === "running" || activity.kind === "reviewing" ? <span className="sr-only" role="status">{activity.label}</span>
                    : activity.kind !== "idle" ? <span className={`composer-status state-${activity.kind}`} role="status">{activity.label}</span> : null}
                  {canResumeSession ? <button type="button" className="composer-resume" disabled={!selectedId || runtimeActionsDisabled}
                    onClick={() => void resumeSession()}>继续处理</button> : null}
                  {composerSubmitMode({ canStop: activity.canStop && Boolean(selectedId), hasDraft }) === "stop"
                    ? <ComposerSubmitButton mode="stop" disabled={runtimeActionsDisabled} onSend={() => void submit()} onStop={() => void stop()} />
                    : <ComposerSubmitButton mode="send" disabled={!hasDraft || runtimeActionsDisabled} onSend={() => void submit()} onStop={() => void stop()} />}
                </div>
              </div>
            </div>
            {bashNotice ? <p className="composer-backend-notice" role="status"><span>{bashNotice}</span>
              {composerMode !== "full-access" && !selectedReadOnly ? <button type="button" className="text-button" disabled={composerChoicesDisabled}
                onClick={() => changeComposerPermission("full-access")}>切换到完全访问</button> : null}</p> : null}
            {unregisteredNotice ? <p className="composer-backend-notice" role="status"><span>{unregisteredNotice.message}</span>
              {suggestedModelKey && suggestedModelEntry && !selectedReadOnly ? <button type="button" className="text-button" disabled={composerChoicesDisabled}
                onClick={() => changeComposerModel(suggestedModelKey)}>切换到 {suggestedModelEntry.displayName ?? suggestedModelEntry.model}</button> : null}</p> : null}
            {emptyConversation ? null : <div className="composer-footer-slot">
              {activity.hint ? <p className="composer-key-hint">{activity.hint}</p>
                : sessionStats && sessionStats.turns > 0 ? <ComposerStats stats={sessionStats} /> : null}
            </div>}
            {emptyConversation ? <div className="conversation-examples">{[
              ["解释这个项目的结构", "先通读这个目录，解释项目的整体结构、主要模块和它们之间的关系。"],
              ["找出并修复一个失败的测试", "运行这个项目的测试，找出一个失败的测试，定位原因并修复，最后再跑一遍确认通过。"],
              ["审查我未提交的改动", "审查我当前未提交的改动，指出可能的问题和可以改进的地方，先不要修改文件。"],
            ].map(([label, prompt]) => <button key={label} disabled={!composerEditable} onClick={() => { setComposer(prompt!); composerRef.current?.focus(); }}>{label}</button>)}</div> : null}
          </div>
          </div>
          {activePanel && selectedId ? <ConversationSidePanel title={activePanel.view === "progress" ? "进展" : activePanel.view === "files" ? (activePanel.reference ? "文件" : "交付文件") : activePanel.view === "processes" ? "后台进程" : activePanel.view === "project" ? "文件" : "改动"}
            narrow={narrowPanel} onClose={closePanel} returnFocus={panelReturnFocus.current}
            expanded={showPanelExpanded} onToggleExpanded={narrowPanel ? undefined : () => setPanelExpanded((value) => !value)}
            resize={panelResizable && !showPanelExpanded ? { width: panelWidth, min: MIN_SIDE_PANEL_WIDTH, max: maxPanelWidth, onResize: setPreferredPanelWidth,
              onCommit: rememberSidePanelWidth, onReset: () => { setPreferredPanelWidth(undefined); rememberSidePanelWidth(undefined); } } : undefined}>
            {activePanel.view === "progress" ? <ProgressPanel key={conversationScope} projectId={desktop.projectId} sessionId={selectedId} agents={descendantAgents}
              renderHistory={transport.conversationPage ? (agentId) => <ConversationTimeline key={`${conversationScope}:${agentId}`} transport={conversationTransport} sessionId={selectedId} targetSessionId={agentId} revision={snapshot} /> : undefined}
              workItems={workItems} pendingQuestions={presentation?.pendingInputs.length ?? 0} {...(presentation ? { runtime: presentation.runtime } : {})}
              inputQueues={Object.fromEntries(Object.entries(presentation?.runtime.sessions ?? {})
                .flatMap(([id, session]) => session.inputQueue ? [[id, session.inputQueue]] : []))} /> : null}
            {activePanel.view === "processes" && processes ? <ProcessList key={conversationScope} list={processes} stop={transport.stopProcess && !selectedReadOnly
              ? async (row) => { await transport.stopProcess!(row.sessionId, row.id); } : undefined} /> : null}
            {activePanel.view === "project" ? <ProjectFilesPanel key={JSON.stringify([desktop.projectId, desktop.workspace])} transport={transport} sessionId={selectedId}
              projectName={projectLabel || "项目"} revision={projection.diffRevision}
              reveal={activePanel.path && activePanel.revealKey ? { path: activePanel.path, key: activePanel.revealKey, ...(activePanel.line ? { line: activePanel.line } : {}) } : undefined}
              editors={projectOpeners.filter((opener): opener is "vscode" | "cursor" => opener === "vscode" || opener === "cursor")}
              {...(transport.openProjectFile ? { onOpenInEditor: (path: string, line: number | undefined, app: "vscode" | "cursor") => transport.openProjectFile!({ path, ...(line ? { line } : {}), app }) } : {})}
              renderMarkdown={(text) => <MarkdownText text={text} />} /> : null}
            {activePanel.view === "changes" ? <ChangesPanel key={conversationScope} transport={transport} sessionId={changeTarget?.sessionId ?? selectedId}
              {...(changeTarget ? { turnId: changeTarget.turnId } : {})} revision={projection.diffRevision} /> : null}
            {activePanel.view === "files" && desktop.workspace ? <ResultsPanel key={conversationScope} transport={transport} sessionId={selectedId} workspace={desktop.workspace}
              results={results} {...(activePanel.path ? { selectedPath: activePanel.path } : {})} {...(activePanel.line ? { selectedLine: activePanel.line } : {})} {...(activePanel.reference && activePanel.path ? { referencedPath: activePanel.path } : {})}
              editors={projectOpeners.filter((opener): opener is "vscode" | "cursor" => opener === "vscode" || opener === "cursor")}
              {...(transport.openProjectFile ? { onOpenInEditor: (path: string, line: number | undefined, app: "vscode" | "cursor") => transport.openProjectFile!({ path, ...(line ? { line } : {}), app }) } : {})}
              onSelect={(path) => setSidePanel({ scope: conversationScope, view: "files", path })} renderMarkdown={(text) => <MarkdownText text={text} />}
              {...(!runtimeActionsDisabled ? { onContinue: (path: string) => {
                setResultTargets((current) => ({ ...current, [conversationScope]: path }));
                if (narrowPanel) setSidePanel(undefined);
                // The narrow drawer restores its opener on unmount; then move to the single composer.
                requestAnimationFrame(() => requestAnimationFrame(() => composerRef.current?.focus()));
              } } : {})} /> : null}
          </ConversationSidePanel> : null}
          </div>
        </section>
      </main>

      {newTaskOpen ? (
        <NewTaskDialog
          draft={newTaskDraft}
          models={models}
          permissionConfig={newTaskPermissionConfig}
          disabled={working}
          choicesLoading={newTaskChoicesLoading}
          choicesReady={newTaskChoicesReady}
          onChange={setNewTaskDraft}
          onClose={closeNewTask}
          onSubmit={() => void createSession()}
        />
      ) : null}

      {renameTarget ? (
        <RenameTaskDialog
          session={renameTarget}
          disabled={working}
          returnFocus={dialogReturnFocusRef.current}
          onClose={() => !working && setRenameTarget(undefined)}
          onSubmit={(title) => void renameSession(renameTarget, title)}
        />
      ) : null}

      {archiveTarget ? (
        <ArchiveTaskDialog
          session={archiveTarget}
          disabled={working}
          archiveDisabled={String(archiveTarget.id) === selectedId && Boolean(sessionBusy)}
          returnFocus={dialogReturnFocusRef.current}
          onClose={() => !working && setArchiveTarget(undefined)}
          onArchive={() => void archiveSession(archiveTarget)}
        />
      ) : null}

      {deleteTarget ? (
        <DeleteTaskDialog
          session={deleteTarget}
          disabled={working}
          deleteDisabled={String(deleteTarget.id) === selectedId && Boolean(sessionBusy)}
          returnFocus={dialogReturnFocusRef.current}
          onClose={() => !working && setDeleteTarget(undefined)}
          onDelete={() => void deleteSession(deleteTarget)}
        />
      ) : null}
      {fullAccessConfirmOpen ? (
        <FullAccessConfirmDialog
          disabled={working}
          onClose={() => !working && setFullAccessConfirmOpen(false)}
          onConfirm={() => { setFullAccessConfirmOpen(false); applyComposerPermission("full-access"); }}
        />
      ) : null}

      {settingsOpen ? <ModalFrame labelId="desktop-settings-title" className="desktop-settings-dialog" onClose={() => setSettingsOpen(false)} closeDisabled={working || themeSaving || preferencesSaving}>
        <DesktopSettings page={settingsPage} onPage={setSettingsPage} project={projectLabel} defaults={permissionDefaults} config={sessionConfig} delegationReadOnly={selectedReadOnly}
          models={models} disabled={settingsPage === "permissions" ? actionsDisabled || !healthy : runtimeActionsDisabled} busy={working} sessionBusy={sessionBusy} appearance={appearance} onAppearance={changeAppearance}
          themeSaveFailed={themeSaveFailed} themeSaving={themeSaving || preferencesSaving} preferences={preferences} onPreferences={savePreferences} preferenceSaveFailed={preferenceSaveFailed}
          transport={transport} providersAvailable={healthy && !resyncing} onProvidersChanged={reloadModelChoices}
          onSave={(values) => void saveSessionSettings(values)} onReloadMcp={() => void reloadMcp()}
          {...(transport.connectMcp && transport.disconnectMcp ? { onMcpConnection: (server: string, connect: boolean) => void changeMcpConnection(server, connect) } : {})}
          onPrompt={(text) => { if (selectedReadOnly) return; setSettingsOpen(false); setComposer(text); requestAnimationFrame(() => composerRef.current?.focus()); }}
          onClose={() => setSettingsOpen(false)} />
      </ModalFrame> : null}
      {actionNotice}
      {copyNotice ? <div className="copy-toast" role="status">{copyNotice}</div> : null}
    </div>
    </MarkdownHostProvider>
    </ActionNoticeContext.Provider>
  );
}

function NewTaskDialog({
  draft,
  models,
  permissionConfig,
  disabled,
  choicesLoading,
  choicesReady,
  onChange,
  onClose,
  onSubmit,
}: {
  draft: NewTaskDraft;
  models: readonly RuntimeModelDescriptor[];
  permissionConfig: RuntimePermissionConfig | undefined;
  disabled: boolean;
  choicesLoading: boolean;
  choicesReady: boolean;
  onChange: (draft: NewTaskDraft) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  useDialogEscape(onClose, disabled);
  const [fullAccessAcknowledged, setFullAccessAcknowledged] = useState(false);
  const confirmFullAccess = needsFullAccessConfirmation(permissionConfig?.profile, draft.permissionProfile);
  const validation = validateNewTaskDraft(draft, models);
  const ready = validation.valid && (!confirmFullAccess || fullAccessAcknowledged);
  const reasoningLevels = availableReasoningLevels(models, draft.modelKey);
  const serviceTiers = availableServiceTiers(models, draft.modelKey);
  return (
    <ModalFrame labelId="new-task-title" className="new-task-dialog" onClose={onClose} closeDisabled={disabled}>
      <form onSubmit={(event) => { event.preventDefault(); if (ready && !disabled) onSubmit(); }}>
        <header className="modal-heading">
          <div><p className="eyebrow">New task</p><h2 id="new-task-title">Create a new task</h2><p>Configure the runtime and launch work without opening a terminal.</p></div>
          <button className="icon-button" type="button" aria-label="Close new task" disabled={disabled} onClick={onClose}><Icon name="close" /></button>
        </header>
        <div className="setup-flow" aria-label="Task setup steps">
          <span><b>1</b> Outcome</span><span><b>2</b> Runtime</span>
        </div>
        <div className="modal-scroll">
          <section className="form-section">
            <div className="form-section-heading"><span>1</span><div><h3>Outcome</h3><p>Lead with the result Chili should own.</p></div></div>
            <label className="field-label">
              <span>Task title <em>optional</em></span>
              <input
                autoFocus
                data-modal-initial-focus="true"
                aria-label="Task title"
                value={draft.title}
                maxLength={SESSION_TITLE_MAX_CHARS}
                disabled={disabled}
                onChange={(event) => onChange({ ...draft, title: event.target.value })}
                placeholder="e.g. Harden the desktop control plane"
              />
            </label>
            <label className="field-label">
              <span>What should Chili accomplish?</span>
              <textarea
                aria-label="What should Chili accomplish?"
                aria-invalid={Boolean(validation.errors.prompt)}
                aria-describedby={validation.errors.prompt ? "new-task-prompt-error" : "new-task-prompt-help"}
                value={draft.prompt}
                disabled={disabled}
                onChange={(event) => onChange({ ...draft, prompt: event.target.value })}
                placeholder="Describe a verifiable outcome, constraints, and what done means…"
                rows={5}
              />
              <small id="new-task-prompt-help">This becomes the first message in the conversation.</small>
              {validation.errors.prompt ? <small className="field-error" id="new-task-prompt-error">{validation.errors.prompt}</small> : null}
            </label>
          </section>

          <section className="form-section">
            <div className="form-section-heading"><span>2</span><div><h3>Runtime</h3><p>Choose how this task thinks, acts, and delegates.</p></div></div>
            <div className="form-grid">
              <div className="field-label field-wide">
                <span>Model</span>
                <ModelPicker
                  label="Model"
                  models={models}
                  value={draft.modelKey}
                  disabled={disabled || choicesLoading || models.length === 0}
                  placeholder={models.length ? "暂无可用模型" : "当前默认模型"}
                  invalid={Boolean(validation.errors.model)}
                  onChange={(key) => onChange(reconcileNewTaskModel(draft, models, key))}
                />
                {validation.errors.model ? <small className="field-error">{validation.errors.model}</small> : null}
              </div>
              <label className="field-label">
                <span>Reasoning</span>
                <select aria-label="Reasoning" value={draft.reasoningLevel} disabled={disabled || choicesLoading || reasoningLevels.length === 0} onChange={(event) => onChange({ ...draft, reasoningLevel: event.target.value as ReasoningSelection })}>
                  {reasoningLevels.length === 0 ? <option value="">Provider default</option> : null}
                  {reasoningLevels.map((level) => <option value={level} key={level}>{reasoningLabel(level)}</option>)}
                </select>
                {reasoningLevels.length === 0 ? <small>This provider does not expose configurable reasoning.</small> : null}
                {validation.errors.reasoningLevel ? <small className="field-error">{validation.errors.reasoningLevel}</small> : null}
              </label>
              <label className="field-label">
                <span>Service tier</span>
                <select aria-label="Service tier" value={draft.serviceTier} disabled={disabled || choicesLoading || serviceTiers.length === 0} onChange={(event) => onChange({ ...draft, serviceTier: event.target.value as ServiceTierSelection })}>
                  {serviceTiers.length === 0 ? <option value="">Provider default</option> : null}
                  {serviceTiers.map((tier) => <option value={tier} key={tier}>{humanizeStatus(tier)}</option>)}
                </select>
                {serviceTiers.length === 0 ? <small>This provider does not expose a configurable service tier.</small> : null}
                {validation.errors.serviceTier ? <small className="field-error">{validation.errors.serviceTier}</small> : null}
              </label>
              <label className="field-label">
                <span>Runtime permission profile</span>
                <select aria-label="Permission profile" value={draft.permissionProfile} disabled={disabled || choicesLoading} onChange={(event) => onChange({ ...draft, permissionProfile: event.target.value as RuntimePermissionProfileId })}>
                  {!permissionConfig ? <option value={draft.permissionProfile}>Loading runtime permission…</option> : null}
                  {(permissionConfig?.profiles ?? []).map((profile) => (
                    <option key={profile.id} value={profile.id} disabled={Boolean(profile.disabledReason)}>{profile.label} · {profile.description}</option>
                  ))}
                </select>
                <small className="scope-warning"><Icon name="shield" />Saved as your default and applied to every task in this workspace.</small>
              </label>
              {confirmFullAccess ? <label className="field-label risk-acknowledgement">
                <span><input type="checkbox" aria-label="确认开启完全访问" checked={fullAccessAcknowledged} disabled={disabled} onChange={(event) => setFullAccessAcknowledged(event.target.checked)} /> 我了解风险</span>
                <small className="danger-text">{FULL_ACCESS_WARNING}</small>
              </label> : null}
              <label className="field-label">
                <span>Delegation</span>
                <select aria-label="Delegation" value={draft.delegationPolicy} disabled={disabled || choicesLoading} onChange={(event) => onChange({ ...draft, delegationPolicy: event.target.value as DelegationPolicy })}>
                  <option value="proactive">Proactive · delegate freely</option>
                  <option value="explicit">Explicit · only when asked</option>
                  <option value="off">Off · root agent only</option>
                </select>
              </label>
            </div>
          </section>
        </div>
        <footer className="modal-actions">
          <span>{choicesLoading ? "Loading model and runtime permission choices…" : !choicesReady ? "Runtime choices could not be loaded. Close and try again." : "One task starts with one turn."}</span>
          <div><button className="secondary" type="button" disabled={disabled} onClick={onClose}>Cancel</button><button className="primary create-run-button" type="submit" disabled={disabled || choicesLoading || !choicesReady || !ready}>Create & run</button></div>
        </footer>
      </form>
    </ModalFrame>
  );
}

function RenameTaskDialog({
  session,
  disabled,
  returnFocus,
  onClose,
  onSubmit,
}: {
  session: RuntimeSessionSummary;
  disabled: boolean;
  returnFocus: HTMLElement | null;
  onClose: () => void;
  onSubmit: (title: string) => void;
}) {
  const [title, setTitle] = useState(session.title ?? session.preview ?? "");
  useDialogEscape(onClose, disabled);
  return (
    <ModalFrame labelId="rename-task-title" className="compact-dialog" onClose={onClose} closeDisabled={disabled} returnFocus={returnFocus}>
      <form onSubmit={(event) => { event.preventDefault(); if (title.trim() && !disabled) onSubmit(title); }}>
        <header className="modal-heading"><div><p className="eyebrow">Task</p><h2 id="rename-task-title">Rename task</h2><p>Use a name that makes this work easy to find later.</p></div></header>
        <div className="compact-dialog-body"><label className="field-label"><span>Task title</span><input autoFocus data-modal-initial-focus="true" aria-label="New task title" value={title} maxLength={SESSION_TITLE_MAX_CHARS} disabled={disabled} onChange={(event) => setTitle(event.target.value)} /></label></div>
        <footer className="modal-actions"><span /><div><button className="secondary" type="button" disabled={disabled} onClick={onClose}>Cancel</button><button className="primary" type="submit" disabled={disabled || !title.trim()}>Save name</button></div></footer>
      </form>
    </ModalFrame>
  );
}

function ArchiveTaskDialog({
  session,
  disabled,
  archiveDisabled,
  returnFocus,
  onClose,
  onArchive,
}: {
  session: RuntimeSessionSummary;
  disabled: boolean;
  archiveDisabled: boolean;
  returnFocus: HTMLElement | null;
  onClose: () => void;
  onArchive: () => void;
}) {
  useDialogEscape(onClose, disabled);
  return (
    <ModalFrame labelId="archive-task-title" className="compact-dialog" onClose={onClose} closeDisabled={disabled} returnFocus={returnFocus}>
      <div>
        <header className="modal-heading"><div><p className="eyebrow">Archive</p><h2 id="archive-task-title">Archive task?</h2><p>{session.title || session.preview || "新会话"}</p></div></header>
        <div className="compact-dialog-body archive-warning"><Icon name="archive" /><p>归档后会话将从当前列表隐藏。可以在搜索中的“已归档”查看历史记录。</p>{archiveDisabled ? <small>Stop the running task before archiving it.</small> : null}</div>
        <footer className="modal-actions"><span /><div><button autoFocus data-modal-initial-focus="true" className="secondary" type="button" disabled={disabled} onClick={onClose}>Cancel</button><button className="danger" type="button" disabled={disabled || archiveDisabled} onClick={onArchive}>归档会话</button></div></footer>
      </div>
    </ModalFrame>
  );
}

function DeleteTaskDialog({
  session,
  disabled,
  deleteDisabled,
  returnFocus,
  onClose,
  onDelete,
}: {
  session: RuntimeSessionSummary;
  disabled: boolean;
  deleteDisabled: boolean;
  returnFocus: HTMLElement | null;
  onClose: () => void;
  onDelete: () => void;
}) {
  useDialogEscape(onClose, disabled);
  return (
    <ModalFrame labelId="delete-task-title" className="compact-dialog" onClose={onClose} closeDisabled={disabled} returnFocus={returnFocus}>
      <div>
        <header className="modal-heading"><div><h2 id="delete-task-title">删除会话？</h2><p>{session.title || session.preview || "新会话"}</p></div></header>
        <div className="compact-dialog-body archive-warning"><Icon name="trash" /><p>会话及其历史记录将永久删除，无法恢复。工作区中的文件会保留。</p>{deleteDisabled ? <small>请先停止正在处理的会话，再删除。</small> : null}</div>
        <footer className="modal-actions"><span /><div><button autoFocus data-modal-initial-focus="true" className="secondary" type="button" disabled={disabled} onClick={onClose}>取消</button><button className="danger" type="button" disabled={disabled || deleteDisabled} onClick={onDelete}>删除会话</button></div></footer>
      </div>
    </ModalFrame>
  );
}


function FullAccessConfirmDialog({ disabled, onClose, onConfirm }: {
  disabled: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  useDialogEscape(onClose, disabled);
  return (
    <ModalFrame labelId="full-access-title" className="compact-dialog" onClose={onClose} closeDisabled={disabled}>
      <div>
        <header className="modal-heading"><div><h2 id="full-access-title">切换到完全访问？</h2></div></header>
        <div className="compact-dialog-body archive-warning"><Icon name="shield" /><p>{FULL_ACCESS_WARNING}</p></div>
        <footer className="modal-actions"><span /><div><button autoFocus data-modal-initial-focus="true" className="secondary" type="button" disabled={disabled} onClick={onClose}>取消</button><button className="danger" type="button" disabled={disabled} onClick={onConfirm}>切换到完全访问</button></div></footer>
      </div>
    </ModalFrame>
  );
}

function ModalFrame({
  labelId,
  className,
  onClose,
  closeDisabled,
  returnFocus,
  children,
}: {
  labelId: string;
  className: string;
  onClose: () => void;
  closeDisabled: boolean;
  returnFocus?: HTMLElement | null;
  children: ReactNode;
}) {
  const actionNotice = useContext(ActionNoticeContext);
  const dialogRef = useRef<HTMLElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(
    returnFocus ?? (typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null),
  );

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusables = modalFocusables(dialog);
    const initialFocus = dialog.querySelector<HTMLElement>("[data-modal-initial-focus]") ?? focusables[0] ?? dialog;
    if (!dialog.contains(document.activeElement)) initialFocus.focus();

    const appShell = document.querySelector<HTMLElement>(".app-shell");
    const previousInert = appShell?.inert ?? false;
    const previousAriaHidden = appShell ? appShell.getAttribute("aria-hidden") : null;
    if (appShell) {
      appShell.inert = true;
      appShell.setAttribute("aria-hidden", "true");
    }

    return () => {
      if (appShell) {
        appShell.inert = previousInert;
        if (previousAriaHidden === null) appShell.removeAttribute("aria-hidden");
        else appShell.setAttribute("aria-hidden", previousAriaHidden);
      }
      const preferred = returnFocusRef.current;
      window.requestAnimationFrame(() => {
        if (preferred && canRestoreFocus(preferred)) {
          preferred.focus();
          return;
        }
        document.querySelector<HTMLElement>("[data-dialog-fallback-focus]")?.focus();
      });
    };
  }, []);

  const modal = (
    <div className="modal-layer" role="presentation" onMouseDown={(event) => { if (!closeDisabled && event.target === event.currentTarget) onClose(); }}>
      <section
        ref={dialogRef}
        className={`modal-card ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelId}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key !== "Tab") return;
          const dialog = event.currentTarget;
          const focusables = modalFocusables(dialog);
          const currentIndex = focusables.indexOf(document.activeElement as HTMLElement);
          const targetIndex = trappedTabTarget(currentIndex, focusables.length, event.shiftKey);
          if (targetIndex === undefined) return;
          event.preventDefault();
          (focusables[targetIndex] ?? dialog).focus();
        }}
      >{children}{actionNotice}</section>
    </div>
  );
  return createPortal(modal, document.body);
}

const MODAL_FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  "iframe",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function modalFocusables(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE_SELECTOR))
    .filter((element) => canRestoreFocus(element));
}

function menuItems(menu: HTMLElement): HTMLButtonElement[] {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])'));
}

function canRestoreFocus(element: HTMLElement): boolean {
  if (!element.isConnected || element.matches(":disabled") || element.closest("[inert]")) return false;
  const style = window.getComputedStyle(element);
  return style.display !== "none" && style.visibility !== "hidden";
}

function useDialogEscape(close: () => void, disabled: boolean): void {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || isCompositionKey(event) || disabled) return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [close, disabled]);
}

/**
 * Reads a task's first page and settings alongside its snapshot, so a project switch shows them
 * in its first frame. Bounded: a slow read just finishes after the switch.
 */
async function warmSessionView(transport: ControlTransport, key: string, sessionId: string,
  remember: (config: DesktopSessionConfig) => void): Promise<void> {
  await Promise.race([warmSession(transport, key, sessionId, false, remember),
    new Promise((resolve) => setTimeout(resolve, PROJECT_SWITCH_WARM_MS))]);
}

/** Reads what a task's first frame needs: its latest page, its settings and its usage strip. */
function warmSession(transport: ControlTransport, key: string, sessionId: string, haveConfig: boolean,
  remember: (config: DesktopSessionConfig) => void): Promise<unknown> {
  return Promise.allSettled([
    transport.conversationPage ? prefetchHistory(key, () => transport.conversationPage!({ sessionId })) : undefined,
    haveConfig ? undefined : transport.sessionConfig(sessionId).then((config) => {
      const accepted = sessionConfigResponseForSelection(sessionId, config);
      if (accepted) remember(accepted);
    }),
    hasSessionStats(sessionId) ? undefined : prefetchSessionStats(transport, sessionId),
  ]);
}

/**
 * A task's last seen snapshot, shown while its fresh one loads. Only a recent one is shown, so a
 * task that finished in the background does not flash its old running state; hovering refreshes
 * one older than a few seconds.
 */
interface KnownSnapshot { snapshot: RuntimeSnapshot; at: number }
const KNOWN_SNAPSHOTS = 16;
const SNAPSHOT_SEED_MAX_AGE_MS = 15_000;
const SNAPSHOT_REFRESH_AGE_MS = 3_000;
function rememberSnapshot(known: Map<string, KnownSnapshot>, key: string, snapshot: RuntimeSnapshot): void {
  // The open task's snapshot stays current through events, so seeing it again refreshes its age.
  const entry = known.get(key);
  if (entry?.snapshot === snapshot) { entry.at = Date.now(); return; }
  known.delete(key);
  known.set(key, { snapshot, at: Date.now() });
  if (known.size > KNOWN_SNAPSHOTS) known.delete(known.keys().next().value!);
}
function freshSnapshot(known: Map<string, KnownSnapshot>, key: string, maxAgeMs: number): RuntimeSnapshot | undefined {
  const entry = known.get(key);
  return entry && Date.now() - entry.at <= maxAgeMs ? entry.snapshot : undefined;
}

const KNOWN_SESSION_CONFIGS = 32;
function rememberSessionConfig(known: Map<string, DesktopSessionConfig>, sessionId: string, config: DesktopSessionConfig): void {
  if (known.get(sessionId) === config) return;
  known.delete(sessionId);
  known.set(sessionId, config);
  if (known.size > KNOWN_SESSION_CONFIGS) known.delete(known.keys().next().value!);
}

const SIDE_PANEL_WIDTH_KEY = "chili.desktop.side-panel-width.v1";
const MIN_SIDE_PANEL_WIDTH = 360;
const MIN_CONVERSATION_WIDTH = 460;

function readSidePanelWidth(): number | undefined {
  try {
    const value = Number(window.localStorage.getItem(SIDE_PANEL_WIDTH_KEY));
    return Number.isFinite(value) && value >= MIN_SIDE_PANEL_WIDTH && value < 10_000 ? value : undefined;
  } catch {
    return undefined;
  }
}

function rememberSidePanelWidth(width: number | undefined): void {
  try {
    if (width === undefined) window.localStorage.removeItem(SIDE_PANEL_WIDTH_KEY);
    else window.localStorage.setItem(SIDE_PANEL_WIDTH_KEY, String(width));
  } catch {
    // The width is a preference; losing it only restores the default.
  }
}

interface SidePanelResize {
  /** The chosen width, or undefined while the panel uses its default share. */
  width: number | undefined;
  min: number;
  max: number;
  onResize: (width: number) => void;
  onCommit: (width: number) => void;
  onReset: () => void;
}

function ConversationSidePanel({ title, narrow, onClose, returnFocus, expanded = false, onToggleExpanded, resize, children }: {
  title: string;
  narrow: boolean;
  onClose: () => void;
  returnFocus: HTMLElement | null;
  expanded?: boolean;
  onToggleExpanded?: (() => void) | undefined;
  resize?: SidePanelResize | undefined;
  children: ReactNode;
}) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number>();
  useDialogEscape(onClose, !narrow);
  useEffect(() => {
    window.addEventListener(RESULT_PREVIEW_ESCAPE_EVENT, onClose);
    return () => window.removeEventListener(RESULT_PREVIEW_ESCAPE_EVENT, onClose);
  }, [onClose]);
  useEffect(() => { closeRef.current?.focus({ preventScroll: true }); }, [narrow]);
  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel || !resize) return;
    const measure = () => setMeasuredWidth(Math.round(panel.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    return () => observer.disconnect();
  }, [Boolean(resize)]);
  const content = <>
    <header className="conversation-side-header">
      <h2 id="conversation-side-title">{title}</h2>
      <span className="conversation-side-actions">
        {onToggleExpanded ? <button type="button" className="icon-button" aria-pressed={expanded} aria-label={expanded ? "还原侧栏" : "展开侧栏"}
          title={expanded ? "还原" : "展开铺满"} onClick={onToggleExpanded}><Icon name={expanded ? "collapse" : "expand"} /></button> : null}
        <button ref={closeRef} type="button" className="icon-button" aria-label="关闭侧栏" onClick={onClose}><Icon name="close" /></button>
      </span>
    </header>
    <div className="conversation-side-content">{children}</div>
  </>;
  if (narrow) return <ModalFrame labelId="conversation-side-title" className="conversation-side-dialog" onClose={onClose} closeDisabled={false} returnFocus={returnFocus}>{content}</ModalFrame>;
  return <aside ref={panelRef} id="conversation-side-panel" className="conversation-side-panel" aria-label="会话侧栏" onKeyDown={(event) => {
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
  }}>
    {resize ? <SidebarResizeHandle className="side-panel-resize-handle" grows="left" width={resize.width ?? measuredWidth ?? resize.min}
      minWidth={resize.min} maxWidth={resize.max} onResize={resize.onResize} onCommit={resize.onCommit} onReset={resize.onReset}
      label="调整侧栏宽度" controls="conversation-side-panel" title="拖动调整宽度，双击恢复默认" /> : null}
    {content}
  </aside>;
}

function TimelineItem({ item, expandWork }: { item: DesktopTimelineItem; expandWork: boolean }) {
  if (item.kind === "work") return <WorkSummary item={item} expandWork={expandWork} />;
  return (
    <article className={`timeline-item message message-${item.role}`}>
      <div className="message-content">
        {item.role === "assistant" ? <div className="message-author"><ChiliMark /><span>Chili</span></div> : null}
        <div className="message-body">{item.parts.map((part) => <MessagePart key={part.id} part={part} />)}</div>
      </div>
    </article>
  );
}

function WorkSummary({ item, expandWork }: { item: DesktopWorkItem; expandWork: boolean }) {
  const [open, setOpen] = useState(expandWork);
  const [hasOpened, setHasOpened] = useState(expandWork);
  const ticking = item.active && item.status !== "waiting";
  const now = useVisibleClock(ticking);

  useEffect(() => {
    setOpen(expandWork);
  }, [expandWork]);
  const elapsed = Math.max(0, (ticking ? Math.max(now, item.updatedAt) : item.updatedAt) - item.startedAt);
  const stages = useMemo(() => workStages(item), [item]);
  const detail = item.active ? workCurrentDetail(item) : undefined;

  return (
    <details
      className={`timeline-item work-summary ${ticking ? "active" : ""} ${item.status === "failed" ? "has-failure" : ""}`}
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        if (event.currentTarget.open) setHasOpened(true);
      }}
    >
      <summary>
        <span className="work-indicator" aria-hidden="true" />
        <span className="work-headline" aria-live="polite">{workHeadline(item)}</span>
        <span className="work-metrics">{item.toolCount > 0 ? `${item.toolCount} 次操作 · ` : ""}{formatWorkDuration(elapsed)}</span>
        {detail ? <span className="work-current-detail" title={detail}>{detail}</span> : null}
        {item.statusReason && item.status === "failed" ? <span className="work-terminal-detail" title={failureReasonText(item.statusReason)}>{failureReasonText(item.statusReason)}</span> : null}
      </summary>
      <div className="work-details">
        {open || hasOpened ? stages.map((stage) => <WorkStageDetail key={stage.id} stage={stage} />) : null}
        {item.failureCount > 0 ? <p className="work-history-note">记录中有 {item.failureCount} 次调用未成功，详情保留在对应操作中。</p> : null}
      </div>
    </details>
  );
}

function WorkStageDetail({ stage }: { stage: WorkStage }) {
  const [open, setOpen] = useState(false);
  const [hasOpened, setHasOpened] = useState(false);
  return (
    <details className={`work-stage ${stage.active ? "active" : ""}`} open={open} onToggle={(event) => {
      setOpen(event.currentTarget.open);
      if (event.currentTarget.open) setHasOpened(true);
    }}>
      <summary><span className="work-stage-indicator" aria-hidden="true">{stage.active ? "·" : "›"}</span><span>{stage.label}</span><span className="work-stage-meta">{stage.active ? "进行中" : stage.failureCount > 0 ? "含未成功操作" : "已结束"}{stage.toolCount > 0 ? ` · ${stage.toolCount} 次` : ""}</span></summary>
      <div className="work-stage-details">{open || hasOpened ? stage.items.map((detail) => <WorkDetail key={`${detail.kind}:${detail.id}`} item={detail} />) : null}</div>
    </details>
  );
}

function WorkDetail({ item }: { item: ChatTranscriptItem }) {
  if (item.kind === "message") {
    const note = item.parts.filter((part) => part.type !== "reasoning");
    const reasoning = item.parts.filter((part) => part.type === "reasoning");
    const preview = note.find((part) => part.type === "text");
    return (
      <div className="work-note">
        <ReasoningDisclosure parts={reasoning} />
        {note.length > 0 ? <details className="work-commentary"><summary><span>{preview?.type === "text" ? preview.text.split("\n").find((line) => line.trim()) || "过程说明" : "过程说明"}</span></summary><div>{note.map((part) => <MessagePart key={part.id} part={part} compact />)}</div></details> : null}
      </div>
    );
  }

  if (item.kind === "tool") {
    const liveOutput = visibleToolLiveOutput(item.output, item.liveOutput);
    const hasOutput = Boolean(liveOutput || item.output || item.error);
    const subject = workToolSubject(item);
    const command = item.inputSummary.command ?? item.inputSummary.detail;
    return (
      <div className={`work-tool-row tool-${item.displayStatus}`}>
        <span className="work-tool-dot" aria-hidden="true" />
        <div className="work-tool-copy">
          <strong>{workToolTitle(item)}</strong>
          {subject ? <span title={subject}>{subject}</span> : null}
        </div>
        <span className="work-tool-status">{workToolStatus(item.displayStatus)}</span>
        {hasOutput || command || item.input ? (
          <details className="tool-details">
            <summary>{item.error ? "查看调用与错误" : liveOutput ? "查看调用与实时输出" : "查看调用与结果"}</summary>
            {command ? <pre className="tool-command">{command}</pre> : null}
            {item.input !== undefined ? <details className="tool-input"><summary>完整参数</summary><pre>{JSON.stringify(item.input, null, 2)}</pre></details> : null}
            {liveOutput ? <pre className="tool-live-output">{liveOutput}</pre> : null}
            {item.output ? <pre>{item.output}</pre> : null}
            {item.error ? <pre className="tool-error">{item.error}</pre> : null}
          </details>
        ) : null}
      </div>
    );
  }

  return (
    <div className={`work-tool-row work-approval-row approval-${item.status}`}>
      <span className="work-tool-dot" aria-hidden="true" />
      <div className="work-tool-copy">
        <strong>{item.status === "pending" ? "请求授权" : "授权记录"}</strong>
        <span>{item.patterns.join(", ") || item.permission}</span>
      </div>
      {item.status === "pending" ? <span className="work-tool-status">等待处理</span> : null}
      {item.status === "resolved" && item.decision === "deny" ? <span className="work-tool-status">已拒绝</span> : null}
    </div>
  );
}

export function MessagePart({ part, compact = false }: { part: ChatMessagePart; compact?: boolean }) {
  if (part.type === "reasoning") return <ReasoningDisclosure parts={[part]} />;
  if (part.type === "text") {
    const incomplete = part.completion === "cancelled" ? "已停止，内容未完成"
      : part.completion === "failed" ? "生成失败，内容未完成" : undefined;
    return <><MarkdownText text={part.text} compact={compact} />{incomplete ? <p className="work-history-note">{incomplete}</p> : null}</>;
  }
  if (part.type === "summary") return <div className="summary-part"><MarkdownText text={part.text} compact /></div>;
  if (part.type === "image") return <p className="attachment">Image · {part.filename ?? part.mimeType}</p>;
  if (part.type === "tool_call") {
    const status = part.displayStatus ?? part.status;
    return <p className="inline-tool">{humanizeToolTitle(part.toolName)}{status === "succeeded" || status === "completed" ? "" : ` · ${humanizeStatus(status)}`}</p>;
  }
  const result = part.error ?? part.output;
  if (!result.trim()) return null;
  return (
    <details className="tool-details inline-tool-result">
      <summary>{part.error ? "Tool error" : "Tool result"}</summary>
      <pre className={part.error ? "tool-error" : ""}>{result}</pre>
    </details>
  );
}

/** Assistant Markdown, rendered by the shared sanitized renderer (see @chili/markdown). */
export function MarkdownText({ text, compact = false, streaming = false }: { text: string; compact?: boolean; streaming?: boolean }) {
  return <Markdown text={text} streaming={streaming} headingOffset={1} className={compact ? "markdown markdown-compact" : "markdown"} />;
}

function ChiliMark() {
  return (
    <svg className="chili-mark" viewBox="0 0 32 32" aria-hidden="true">
      <path className="chili-stem" d="M20.4 9.2c.1-2.6 1.7-4.6 4-5.1 1-.2 1.7.9.9 1.7-1.5 1.5-1.8 3.2-.9 5-1.5.1-2.8-.5-4-1.6Z" />
      <path className="chili-body" d="M21.2 8c4.1 1.2 6 5.1 4.4 9.5-2.3 6.5-9.3 10.9-18.3 10.2-1.7-.1-2.1-1.5-.6-2.4 5.2-3 6.6-8 8.4-11.9 1.5-3.4 3.5-5.3 6.1-5.4Z" />
      <path className="chili-shade" d="M24.5 14.1c-.5 3-2.7 6-5.9 8.2-2.9 2.1-6.7 3.4-10.8 3.6 7.7.5 13.7-3.1 16.2-8.4.6-1.1.8-2.3.5-3.4Z" />
      <path className="chili-leaf" d="M17.9 9.1c1.9 1.7 4.3 2.1 6.8 1.2-.9 2-3 3.2-5.3 2.8-1-.2-1.8-.7-2.4-1.3.3-1.1.6-2 .9-2.7Z" />
    </svg>
  );
}

function shortId(value: string): string {
  if (!value) return "root";
  return value.length <= 12 ? value : value.slice(-10);
}

function workspaceLabel(value: string | undefined): string {
  if (!value) return "No project";
  return value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;
}

function reasoningLabel(level: ReasoningLevel): string {
  return level === "off" ? "Off" : `${humanizeStatus(level)}${level === "high" ? " · recommended" : ""}`;
}

function createFailureMessage(result: DesktopCreateSessionResult): string {
  const failure = result.failure;
  if (!failure) return "Task setup did not complete.";
  if (result.startState === "unknown") {
    return `Task creation reached ${failure.stage.replaceAll("_", " ")}, but Chili could not confirm whether launch committed: ${failure.message}. Inspect the retained task before retrying to avoid a duplicate start.`;
  }
  const recovery = failure.permissionRestored
    ? " The runtime permission profile was restored."
    : result.startState === "not_started"
      ? " The task was retained but did not start."
      : " The created task was kept so you can recover it.";
  return `Task setup stopped at ${failure.stage.replaceAll("_", " ")}: ${failure.message}.${recovery}`;
}

function humanizeToolTitle(value: string): string {
  const normalized = value.trim().toLowerCase().replaceAll("-", "_");
  if (normalized === "read" || normalized === "read_file") return "Read";
  if (normalized === "write" || normalized === "write_file") return "Wrote file";
  if (normalized === "edit" || normalized === "replace") return "Edited file";
  if (normalized === "apply_patch") return "Edited files";
  if (normalized === "bash" || normalized === "run_shell_command" || normalized === "exec_command") return "Ran command";
  if (normalized === "grep" || normalized === "glob" || normalized === "search") return "Searched";
  if (normalized === "web_search" || normalized === "search_query") return "Searched the web";
  const readable = value.trim().replace(/^mcp__[^_]+__/, "").replaceAll(/[_./:-]+/g, " ").replaceAll(/\s+/g, " ");
  return readable ? `${readable[0]?.toUpperCase() ?? ""}${readable.slice(1)}` : "Used tool";
}

function humanizeStatus(value: string): string {
  const readable = value.replaceAll("_", " ");
  return `${readable[0]?.toUpperCase() ?? ""}${readable.slice(1)}`;
}

function refreshesSessionConfig(event: ChiliEvent): boolean {
  return event.type === "session.permission_mode_changed" || event.type === "session.model_changed"
    || event.type === "session.reasoning_changed"
    || event.type === "session.service_tier_changed"
    || event.type === "session.delegation_changed"
    || event.type.startsWith("mcp.");
}

function applyDesktopFrames(
  projection: DesktopProjection,
  frames: readonly SequencedProjectionFrame<DesktopEvent>[],
): DesktopProjection {
  return frames.reduce((current, input) => {
    const frame = input.frame;
    if (!eventMatchesProject(frame, current.state.projectId)) return current;
    if (frame.type === "state.changed") return { ...current, state: frame.state };
    if (frame.type === "queue.changed") {
      return {
        ...current,
        state: {
          ...current.state,
          queuedBySession: {
            ...current.state.queuedBySession,
            [frame.sessionId]: frame.count,
          },
        },
      };
    }
    if (frame.type !== "runtime.event" || !current.snapshot
      || !runtimeEventRelated(current.snapshot, frame.event)) return current;
    return { ...current, snapshot: appendRuntimeEvent(current.snapshot, frame.event) };
  }, projection);
}

function requiresSnapshotRehydrate(frame: DesktopEvent): boolean {
  if (frame.type !== "runtime.event") return false;
  return frame.event.type.startsWith("session.")
    || frame.event.type === "user_input.requested"
    || frame.event.type === "user_input.resolved"
    || frame.event.type === "user_input.cancelled";
}

function messageFor(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const plain = raw
    .replace(/^Error invoking remote method '[^']+':\s*/u, "")
    .replace(/^(?:Type)?Error:\s*/u, "")
    .trim();
  const hostOwner = /^Session \S+ is owned by another Host \(PID (\d+)\)/u.exec(plain);
  if (hostOwner) {
    return `该会话正被另一个 Chili 实例（PID ${hostOwner[1]}）占用，请先关闭对应的终端或窗口后再操作。`;
  }
  if (/^Session is already running:/u.test(plain)) {
    return "该会话正在处理中，请先停止后再操作。";
  }
  return plain || raw;
}
