/** Line icons drawn on a 24px grid; stroke color follows currentColor. */
export type IconName = "activity" | "archive" | "trash" | "chevron" | "close" | "folder" | "folder-open" | "message" | "more"
  | "appearance" | "pause" | "plus" | "queue" | "resume" | "search" | "send" | "settings" | "shield" | "sidebar"
  | "steer" | "stop" | "terminal" | "warning" | "pin" | "pencil" | "fork" | "copy" | "external" | "remove" | "code" | "cursor"
  | "expand" | "collapse" | "file" | "files" | "refresh";

export function Icon({ name }: { name: IconName }) {
  const path = (() => {
    switch (name) {
      case "sidebar": return <><rect x="3" y="3" width="18" height="18" rx="3" /><path d="M9 3v18" /></>;
      case "activity": return <><path d="M4 12h3l2-5 4 10 2-5h5" /><path d="M4 4v16h16" /></>;
      case "archive": return <><path d="M4 7h16v13H4V7Zm-1-3h18v4H3V4Z" /><path d="M9 12h6" /></>;
      case "trash": return <><path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7" /></>;
      case "plus": return <path d="M12 5v14M5 12h14" />;
      case "message": return <path d="M5 5h14v10H9l-4 4V5Z" />;
      case "more": return <><circle cx="6" cy="12" r="1" fill="currentColor" stroke="none" /><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none" /><circle cx="18" cy="12" r="1" fill="currentColor" stroke="none" /></>;
      case "folder": return <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />;
      case "folder-open": return <path d="m6 14 1.5-2.9A2 2 0 0 1 9.2 10H20a2 2 0 0 1 1.9 2.5l-1.5 6a2 2 0 0 1-2 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.7.9l.8 1.2a2 2 0 0 0 1.7.9H18a2 2 0 0 1 2 2v2" />;
      case "pin": return <><path d="M12 17v5" /><path d="M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.2v.8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.8a2 2 0 0 0-1.1-1.8l-1.8-.9A2 2 0 0 1 15 10.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1Z" /></>;
      case "pencil": return <><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" /><path d="m15 5 4 4" /></>;
      case "fork": return <><circle cx="12" cy="18" r="3" /><circle cx="6" cy="6" r="3" /><circle cx="18" cy="6" r="3" /><path d="M18 9v2a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V9M12 12v3" /></>;
      case "copy": return <><rect x="8" y="8" width="14" height="14" rx="2" /><path d="M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2" /></>;
      case "external": return <><path d="M21 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6" /><path d="m21 3-9 9M15 3h6v6" /></>;
      case "remove": return <><circle cx="12" cy="12" r="10" /><path d="M8 12h8" /></>;
      case "code": return <path d="m16 18 6-6-6-6M8 6l-6 6 6 6" />;
      case "cursor": return <path d="m4 4 7.1 17 2.5-7.4L21 11.1Z" />;
      case "chevron": return <path d="m9 6 6 6-6 6" />;
      case "refresh": return <><path d="M20 11a8 8 0 1 0-2.3 5.7" /><path d="M20 4v7h-7" /></>;
      case "expand": return <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />;
      case "collapse": return <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" />;
      case "file": return <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" /><path d="M14 3v5h5" /></>;
      case "files": return <><path d="M15 2H9a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2V7Z" /><path d="M15 2v5h5" /><path d="M4 7v13a2 2 0 0 0 2 2h9" /></>;
      case "close": return <path d="m7 7 10 10M17 7 7 17" />;
      case "warning": return <path d="M10.3 4.7a2 2 0 0 1 3.4 0l7.1 12.5a2 2 0 0 1-1.7 3H4.9a2 2 0 0 1-1.7-3L10.3 4.7ZM12 9v4m0 3h.01" />;
      case "stop": return <rect x="7" y="7" width="10" height="10" rx="2" />;
      case "pause": return <><path d="M9 7v10M15 7v10" /></>;
      case "resume": return <><path d="M7 5v14l11-7-11-7Z" /></>;
      case "search": return <><circle cx="10.5" cy="10.5" r="6" /><path d="m15 15 4 4" /></>;
      case "appearance": return <><circle cx="12" cy="12" r="8" /><path d="M12 4a8 8 0 0 1 0 16Z" fill="currentColor" stroke="none" /></>;
      case "settings": return <><circle cx="12" cy="12" r="3" /><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4" /></>;
      case "steer": return <path d="M5 18c0-4 2-6 6-6h8M15 8l4 4-4 4M5 6v4" />;
      case "queue": return <><path d="M5 7h14M5 12h9M5 17h6" /><path d="m16 15 3 3-3 3" /></>;
      case "send": return <path d="m5 12 14-7-4 14-3-6-7-1Zm7 1 7-8" />;
      case "terminal": return <><path d="m5 7 4 4-4 4M11 17h7" /><rect x="3" y="4" width="18" height="16" rx="3" /></>;
      case "shield": return <path d="M12 3 5 6v5c0 4.8 2.6 8 7 10 4.4-2 7-5.2 7-10V6l-7-3Zm-3 9 2 2 4-5" />;
    }
  })();
  return <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">{path}</svg>;
}

