import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { DesktopProject, DesktopProjectOpener } from "../shared/contracts.js";
import { Icon } from "./icons.js";
import { formatRelativeTime } from "./relative-time.js";
import { SidebarMenu, useSidebarMenuDismiss, type SidebarMenuEntry, type SidebarMenuItem } from "./SidebarMenu.js";
import { SESSION_PAGE_SIZE } from "./SessionList.js";
import "./project-sidebar.css";

/** Folder actions offered by the host; any that are absent are left out of the menu. */
export interface ProjectActions {
  openers: readonly DesktopProjectOpener[];
  onNewSessionIn(projectId: string): void;
  onReveal?(projectId: string): void;
  onOpenIn?(projectId: string, app: DesktopProjectOpener): void;
  onCopyPath(path: string): void;
  onRemove?(projectId: string): void;
}

interface ProjectSidebarProps {
  projects: readonly DesktopProject[];
  activeId: string | undefined;
  /** The project being switched to; the current one stays shown until it is ready. */
  pendingId?: string | undefined;
  selectedSessionId: string | undefined;
  revealKey: string;
  disabled: boolean;
  onActivate: (projectId: string, sessionId?: string) => void;
  onNewSession: () => void;
  actions?: ProjectActions;
  children: (initialLimit: number) => ReactNode;
}

const OPENER_LABELS: Record<DesktopProjectOpener, { label: string; icon: "code" | "cursor" | "terminal" }> = {
  vscode: { label: "Visual Studio Code", icon: "code" },
  cursor: { label: "Cursor", icon: "cursor" },
  terminal: { label: "终端", icon: "terminal" },
};

export function projectName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function ProjectSidebar({ projects, activeId, pendingId, ...props }: ProjectSidebarProps) {
  const { children } = props;
  if (projects.length === 0) return <>{children(SESSION_PAGE_SIZE)}</>;
  return <div className="project-list" aria-label="Projects">
    {projects.map((project) => <ProjectGroup key={project.id} project={project} active={project.id === activeId} pending={project.id === pendingId && project.id !== activeId}
      onlyProject={projects.length === 1} {...props} />)}
  </div>;
}

function ProjectGroup({ project, active, pending, onlyProject, selectedSessionId, revealKey, disabled, onActivate, onNewSession, actions, children }:
  Omit<ProjectSidebarProps, "projects" | "activeId" | "pendingId"> & { project: DesktopProject; active: boolean; pending: boolean; onlyProject: boolean }) {
  const [expanded, setExpanded] = useState(active);
  const [initialLimit, setInitialLimit] = useState(SESSION_PAGE_SIZE);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number }>();
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback(() => setMenuAt(undefined), []);
  useSidebarMenuDismiss(Boolean(menuAt), menuRef, triggerRef, closeMenu);
  const contentId = useId();
  const name = projectName(project.path);
  const pinned = new Set(project.pinnedTasks.map((task) => task.id));
  const recentTasks = project.recentTasks.filter((task) => task.status === "active" && !pinned.has(task.id));
  useEffect(() => {
    if (active) setExpanded(true);
  }, [active, selectedSessionId, revealKey]);
  const activate = (sessionId?: string) => {
    setExpanded(true);
    onActivate(project.id, sessionId);
  };
  const toggle = () => {
    setInitialLimit(SESSION_PAGE_SIZE);
    // A folder whose conversations were never loaded opens instead of expanding to nothing.
    if (!active && !expanded && !project.tasksLoaded) { activate(); return; }
    setExpanded((value) => !value);
  };
  const newSession = () => {
    setExpanded(true);
    if (active) onNewSession();
    else actions?.onNewSessionIn(project.id);
  };
  const openMenu = (at: { x: number; y: number }) => setMenuAt(at);
  const entries: SidebarMenuEntry[] = [
    { id: "new", label: "在此目录新建会话", icon: "plus", ...(active ? { keys: "⌘N" } : {}), disabled, onSelect: newSession },
    "separator",
    ...(actions?.onReveal ? [{ id: "reveal", label: "在 Finder 中显示", icon: "folder", onSelect: () => actions.onReveal!(project.id) } satisfies SidebarMenuItem] : []),
    ...(actions?.onOpenIn && actions.openers.length ? [{ id: "open", label: "在应用中打开", icon: "external", submenu: actions.openers.map((opener) => ({
      id: opener, label: OPENER_LABELS[opener].label, icon: OPENER_LABELS[opener].icon, onSelect: () => actions.onOpenIn!(project.id, opener),
    })) } satisfies SidebarMenuItem] : []),
    { id: "copy-path", label: "复制路径", icon: "copy", onSelect: () => actions?.onCopyPath(project.path) },
    ...(actions?.onRemove ? ["separator" as const, { id: "remove", label: "从侧栏移除", icon: "remove", hint: onlyProject ? "至少要保留一个目录" : "不会删除文件和会话",
      disabled: disabled || onlyProject, onSelect: () => actions.onRemove!(project.id) } satisfies SidebarMenuItem] : []),
  ];
  return <section className={`project-group ${active ? "project-active" : ""} ${expanded ? "expanded" : ""}`} aria-busy={pending || undefined}>
    <div className={`project-heading-row ${menuAt ? "menu-open" : ""}`} onContextMenu={(event) => {
      if (!actions) return;
      event.preventDefault();
      openMenu({ x: event.clientX, y: event.clientY });
    }}>
      <button className="project-disclosure" type="button" aria-label={`${expanded ? "收起" : "展开"} ${name} 的会话`}
        aria-expanded={expanded} aria-controls={contentId} onClick={toggle}>
        <Icon name={expanded ? "folder-open" : "folder"} />
      </button>
      <button className="project-heading" type="button" aria-label={`Open project ${name}`} aria-current={active ? "true" : undefined}
        aria-expanded={expanded} aria-controls={contentId}
        disabled={disabled} title={project.path} onClick={() => { if (active) toggle(); else { setInitialLimit(SESSION_PAGE_SIZE); activate(); } }}>
        <span className="project-name"><strong>{name}</strong></span>
        {pending ? <span className="project-switching" role="status" aria-label={`正在打开 ${name}`} /> : null}
        {project.attentionCount > 0 ? <span className="project-badge attention" title={`${project.attentionCount} 个会话需要你处理`}>待处理 {project.attentionCount}</span>
          : project.runningCount > 0 ? <span className="project-badge running" role="img"
            aria-label={`${project.runningCount} 个会话正在处理`} title={`${project.runningCount} 个会话正在处理`}>
            <span className="project-activity-dot" aria-hidden="true" />
          </span>
            : project.phase === "error" ? <span className="project-badge failed" title="这个目录的本机服务没能启动"><Icon name="warning" /></span> : null}
      </button>
      {actions ? <div className="project-actions">
        <button className="project-action" type="button" aria-label={`在 ${name} 新建会话`} title="在此目录新建会话" disabled={disabled} onClick={newSession}>
          <Icon name="plus" />
        </button>
        <button ref={triggerRef} className="project-action" type="button" aria-label={`${name} 的目录操作`} aria-haspopup="menu" aria-expanded={Boolean(menuAt)}
          onClick={(event) => {
            if (menuAt) { closeMenu(); return; }
            const box = event.currentTarget.getBoundingClientRect();
            openMenu({ x: box.right + 6, y: box.top - 6 });
          }}>
          <Icon name="more" />
        </button>
      </div> : active ? <button className="icon-button directory-new" type="button" aria-label={`在 ${name} 新建会话`} disabled={disabled}
        onClick={newSession}>+</button> : null}
    </div>
    {menuAt ? <SidebarMenu ref={menuRef} label={`${name} 的目录操作`} entries={entries} at={menuAt} onClose={closeMenu} /> : null}
    <div id={contentId} hidden={!expanded}>
      {expanded ? active ? children(initialLimit) : <div className="project-task-preview">
        {recentTasks.slice(0, SESSION_PAGE_SIZE).map((task) => <button key={task.id} className="project-task-row"
          type="button" disabled={disabled} title={task.title} aria-label={`Open ${task.title} in ${name}`}
          onClick={() => { setInitialLimit(SESSION_PAGE_SIZE); activate(task.id); }}>
          <span className="project-task-title">{task.title}</span>
          <span className="project-task-time">{formatRelativeTime(task.updatedAt)}</span>
        </button>)}
        {project.tasksLoaded && recentTasks.length === 0 ? <span className="project-task-empty">还没有会话</span> : null}
        {project.tasksLoaded && (recentTasks.length > SESSION_PAGE_SIZE || project.recentTasks.length === 8) ? <button className="session-list-more" type="button"
          disabled={disabled} onClick={() => { setInitialLimit(SESSION_PAGE_SIZE * 2); activate(); }}>展开更多会话</button> : null}
      </div> : null}
    </div>
  </section>;
}

interface PinnedTasksProps {
  projects: readonly DesktopProject[];
  activeId: string | undefined;
  selectedSessionId: string | undefined;
  disabled: boolean;
  onOpen(projectId: string, sessionId: string): void;
  onUnpin(projectId: string, sessionId: string, title: string): void;
  onCopyId(sessionId: string): void;
}

/** Conversations pinned from any folder, above the folder list. */
export function PinnedTasks({ projects, activeId, selectedSessionId, disabled, onOpen, onUnpin, onCopyId }: PinnedTasksProps) {
  const pins = projects.flatMap((project) => project.pinnedTasks.map((task) => ({ ...task, projectId: project.id, project: projectName(project.path) })));
  const [menu, setMenu] = useState<{ id: string; at: { x: number; y: number } }>();
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeMenu = useCallback(() => setMenu(undefined), []);
  useSidebarMenuDismiss(Boolean(menu), menuRef, triggerRef, closeMenu);
  if (!pins.length) return null;
  const target = pins.find((pin) => pin.id === menu?.id);
  return <section className="pinned-tasks" aria-label="置顶会话">
    <p className="sidebar-section-label">置顶</p>
    {pins.map((pin) => <div key={pin.id} className={`pinned-entry ${menu?.id === pin.id ? "menu-open" : ""}`} onContextMenu={(event) => {
      event.preventDefault();
      triggerRef.current = event.currentTarget.querySelector("button");
      setMenu({ id: pin.id, at: { x: event.clientX, y: event.clientY } });
    }}>
      <button type="button" className={`pinned-row ${pin.id === selectedSessionId && pin.projectId === activeId ? "selected" : ""}`}
        disabled={disabled} title={pin.title} onClick={() => onOpen(pin.projectId, pin.id)}>
        <Icon name="pin" />
        <span className="pinned-title">{pin.title}</span>
        <span className="pinned-project">{pin.project}</span>
      </button>
    </div>)}
    {menu && target ? <SidebarMenu ref={menuRef} label={`${target.title} 的操作`} at={menu.at} onClose={closeMenu} entries={[
      { id: "unpin", label: "取消置顶", icon: "pin", shortcut: "P", onSelect: () => onUnpin(target.projectId, target.id, target.title) },
      "separator",
      { id: "copy-id", label: "复制会话 ID", icon: "copy", onSelect: () => onCopyId(target.id) },
    ]} /> : null}
  </section>;
}
