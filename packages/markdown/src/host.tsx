import { createContext, useContext } from "react";
import type { FileReference } from "./file-refs.js";

/** Capabilities the embedding app lends to rendered Markdown. */
export interface MarkdownHost {
  /** Opens a local file reference; without it, paths render as plain text. */
  openFile?(reference: FileReference): void;
  copyText?(text: string): Promise<void> | void;
  saveFile?(name: string, data: Blob): Promise<void> | void;
}

const HostContext = createContext<MarkdownHost>({});
export const MarkdownHostProvider = HostContext.Provider;
export function useMarkdownHost(): MarkdownHost {
  return useContext(HostContext);
}

/** Whether the block being rendered has finished streaming. */
export const BlockCompleteContext = createContext(true);
export function useBlockComplete(): boolean {
  return useContext(BlockCompleteContext);
}

export async function copyText(host: MarkdownHost, text: string): Promise<void> {
  if (host.copyText) {
    await host.copyText(text);
    return;
  }
  await navigator.clipboard.writeText(text);
}

export async function saveFile(host: MarkdownHost, name: string, data: Blob): Promise<void> {
  if (host.saveFile) {
    await host.saveFile(name, data);
    return;
  }
  const url = URL.createObjectURL(data);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.rel = "noopener";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
