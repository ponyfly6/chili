import { forwardRef, useEffect, useLayoutEffect, useRef, useState, type ForwardedRef, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "./icons.js";
import { isMenuNavigationKey, menuNavigationTarget } from "./keyboard-navigation.js";
import "./sidebar-menu.css";

export interface SidebarMenuItem {
  id: string;
  label: string;
  icon: IconName;
  /** A single letter that selects the item while the menu is open. */
  shortcut?: string;
  /** A displayed key combination that works elsewhere in the app, e.g. ⌘N. */
  keys?: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  onSelect?: () => void;
  submenu?: SidebarMenuItem[];
}
export type SidebarMenuEntry = SidebarMenuItem | "separator";

/** A context menu in the sidebar: icons, dividers, letter shortcuts and one level of submenus. */
export interface SidebarMenuProps {
  label: string;
  entries: readonly SidebarMenuEntry[];
  className?: string;
  /** Window coordinates; the menu floats above the sidebar so it is never clipped by its scroll area. */
  at?: { x: number; y: number };
  onClose: () => void;
}

export const SidebarMenu = forwardRef<HTMLDivElement, SidebarMenuProps>(
  function SidebarMenu({ label, entries, className, at, onClose }, ref) {
    const menuRef = useRef<HTMLDivElement | null>(null);
    const [placed, setPlaced] = useState<{ left: number; top: number }>();
    useLayoutEffect(() => {
      const menu = menuRef.current;
      if (!at || !menu) return;
      const { width, height } = menu.getBoundingClientRect();
      const margin = 8;
      setPlaced({ left: Math.max(margin, Math.min(at.x, window.innerWidth - width - margin)),
        top: Math.max(margin, Math.min(at.y, window.innerHeight - height - margin)) });
    }, [at?.x, at?.y]);
    const [submenu, setSubmenu] = useState<string>();
    entries = tidyEntries(entries);
    const items = entries.filter((entry): entry is SidebarMenuItem => entry !== "separator");
    const select = (item: SidebarMenuItem): void => {
      if (item.disabled) return;
      if (item.submenu) { setSubmenu(item.id); return; }
      onClose();
      item.onSelect?.();
    };
    const menu = <div ref={(node) => { menuRef.current = node; assignRef(ref, node); }} className={`sidebar-menu ${at ? "floating" : ""} ${className ?? ""}`}
      role="menu" aria-label={label}
      style={at ? { position: "fixed", left: placed?.left ?? at.x, top: placed?.top ?? at.y, visibility: placed ? undefined : "hidden" } : undefined}
      onKeyDown={(event) => {
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(':scope > .sidebar-menu-row > [role="menuitem"]:not([disabled])'));
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (isMenuNavigationKey(event.key)) {
          const next = menuNavigationTarget(event.key, current, buttons.length);
          if (next === undefined) return;
          event.preventDefault();
          buttons[next]?.focus();
          return;
        }
        const focused = items.find((item) => item.id === (document.activeElement as HTMLElement | null)?.dataset.menuItem);
        if (event.key === "ArrowRight" && focused?.submenu) { event.preventDefault(); setSubmenu(focused.id); return; }
        if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey) return;
        const match = items.find((item) => item.shortcut?.toLowerCase() === event.key.toLowerCase() && !item.disabled);
        if (!match) return;
        event.preventDefault();
        select(match);
      }}>
      {entries.map((entry, index) => entry === "separator"
        ? <div key={`separator-${index}`} className="sidebar-menu-separator" role="separator" />
        : <MenuRow key={entry.id} item={entry} open={submenu === entry.id} onSelect={() => select(entry)}
          onHover={() => setSubmenu(entry.submenu ? entry.id : undefined)}
          onCloseSubmenu={() => setSubmenu(undefined)} onClose={onClose} />)}
    </div>;
    return at ? createPortal(menu, document.body) : menu;
  },
);

/** Optional items leave no leading, trailing or doubled dividers behind. */
export function tidyEntries(entries: readonly SidebarMenuEntry[]): SidebarMenuEntry[] {
  const tidy: SidebarMenuEntry[] = [];
  for (const entry of entries) {
    if (entry === "separator" && (tidy.length === 0 || tidy.at(-1) === "separator")) continue;
    tidy.push(entry);
  }
  if (tidy.at(-1) === "separator") tidy.pop();
  return tidy;
}

function assignRef<T>(ref: ForwardedRef<T>, value: T | null): void {
  if (typeof ref === "function") ref(value);
  else if (ref) ref.current = value;
}

function MenuRow({ item, open, onSelect, onHover, onCloseSubmenu, onClose }: { item: SidebarMenuItem; open: boolean; onSelect: () => void;
  onHover: () => void; onCloseSubmenu: () => void; onClose: () => void }) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) window.requestAnimationFrame(() => submenuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')?.focus());
  }, [open]);
  return <div className="sidebar-menu-row">
    <button ref={buttonRef} type="button" role="menuitem" data-menu-item={item.id} disabled={item.disabled}
      className={`sidebar-menu-item ${item.danger ? "is-danger" : ""} ${item.hint ? "with-hint" : ""}`}
      aria-haspopup={item.submenu ? "menu" : undefined} aria-expanded={item.submenu ? open : undefined}
      aria-keyshortcuts={item.shortcut} onClick={onSelect} onMouseEnter={onHover}>
      <Icon name={item.icon} />
      <span className="sidebar-menu-label">{item.label}{item.hint ? <small>{item.hint}</small> : null}</span>
      {item.submenu ? <span className="sidebar-menu-key" aria-hidden="true">›</span>
        : item.keys || item.shortcut ? <kbd className="sidebar-menu-key" aria-hidden="true">{item.keys ?? item.shortcut}</kbd> : null}
    </button>
    {item.submenu && open ? <div className="sidebar-submenu-anchor">
      <SidebarMenu ref={submenuRef} label={item.label} entries={item.submenu} className="sidebar-submenu" onClose={onClose} />
      <SubmenuKeys menuRef={submenuRef} onBack={() => { onCloseSubmenu(); buttonRef.current?.focus(); }} />
    </div> : null}
  </div>;
}

/** ArrowLeft returns from a submenu to its parent item, as in native menus. */
function SubmenuKeys({ menuRef, onBack }: { menuRef: RefObject<HTMLDivElement | null>; onBack: () => void }) {
  useEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const handle = (event: KeyboardEvent): void => {
      if (event.key !== "ArrowLeft") return;
      event.preventDefault();
      event.stopPropagation();
      onBack();
    };
    menu.addEventListener("keydown", handle);
    return () => menu.removeEventListener("keydown", handle);
  }, [menuRef, onBack]);
  return null;
}

/** Close on Escape or a press outside the menu and its trigger; Escape returns focus to the trigger. */
export function useSidebarMenuDismiss(open: boolean, menuRef: RefObject<HTMLElement | null>, triggerRef: RefObject<HTMLElement | null>, onClose: () => void): void {
  useEffect(() => {
    if (!open) return;
    const focusFrame = window.requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')?.focus());
    const handlePointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Node) || menuRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose();
      window.requestAnimationFrame(() => triggerRef.current?.focus());
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      window.cancelAnimationFrame(focusFrame);
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, menuRef, triggerRef, onClose]);
}
