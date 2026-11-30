import { Markdown } from "@chili/markdown";

/** Assistant text on the phone, rendered by the shared sanitized renderer (see @chili/markdown). */
export function MessageText({ text, streaming = false }: { text: string; streaming?: boolean }) {
  return <Markdown text={text} streaming={streaming} className="message-content" />;
}
