export type ConversationPanel = "progress" | "files" | "changes" | "processes" | "project";

export interface SidePanelState {
  /** `JSON.stringify([projectId, workspace, sessionId])` of the task the panel was opened for. */
  scope: string;
  view: ConversationPanel;
  path?: string;
  line?: number;
  /** A workspace file opened from a reference in a reply, rather than a delivered result. */
  reference?: boolean;
  /** Distinguishes repeated requests to reveal the same file in the project view. */
  revealKey?: number;
}

/**
 * Switching tasks within a project keeps the side panel open on the same view, so the
 * conversation column does not snap between widths. Task-specific selections (a delivered
 * file, a turn's changes) are dropped; a referenced workspace file stays open. Other
 * projects, and the new-task screen, close the panel.
 */
export function carrySidePanel(panel: SidePanelState | undefined, scope: string): SidePanelState | undefined {
  if (!panel || panel.scope === scope) return panel;
  const [project, workspace, session] = parseScope(scope);
  const [fromProject, fromWorkspace] = parseScope(panel.scope);
  if (!session || project !== fromProject || workspace !== fromWorkspace) return undefined;
  // The project view belongs to the project, so it keeps what it shows; the panel itself keeps its own state.
  if (panel.view === "project") return { ...panel, scope };
  return {
    scope, view: panel.view,
    ...(panel.view === "files" && panel.reference && panel.path
      ? { path: panel.path, reference: true, ...(panel.line ? { line: panel.line } : {}) } : {}),
  };
}

function parseScope(scope: string): unknown[] {
  try {
    const value: unknown = JSON.parse(scope);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}
