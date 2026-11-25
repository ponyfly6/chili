/**
 * Write text to the system clipboard and report whether it was accepted. The async Clipboard API is
 * preferred; when it is missing or refuses the write, execCommand("copy") is tried while the click's
 * user activation is still valid. Focus and the page selection are restored afterwards.
 */
export async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator.clipboard?.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through: a refused async write can still succeed through execCommand.
    }
  }
  return copyWithExecCommand(text);
}

function copyWithExecCommand(text: string): boolean {
  if (typeof document.execCommand !== "function") return false;
  const focused = document.activeElement as HTMLElement | null;
  const selection = document.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index)) : [];
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.opacity = "0";
  field.style.pointerEvents = "none";
  document.body.append(field);
  field.select();
  let copied = false;
  try {
    // Deprecated, but the only fallback once the async API refuses the write.
    copied = document.execCommand("copy");
  } catch {
    copied = false;
  } finally {
    field.remove();
    selection?.removeAllRanges();
    for (const range of ranges) selection?.addRange(range);
    focused?.focus?.({ preventScroll: true });
  }
  return copied;
}
