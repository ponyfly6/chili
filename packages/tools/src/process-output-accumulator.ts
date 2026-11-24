import { normalizePersistedError, type ToolCallId } from "@chili/protocol";
import { StringDecoder } from "node:string_decoder";
import { formatOmission, headBudget, utf8Head } from "./output-preview.js";
import type { RunProcessOutputStream, RunProcessRawOutputChunk } from "./process.js";
import { StreamingToolOutputFile, type PersistedOutput } from "./tool-output-storage.js";

const DEFAULT_MAX_LINES = 2_000;
const DEFAULT_MAX_BYTES = 50 * 1024;

export interface ProcessOutputSnapshot {
  preview: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | "lines_and_bytes" | null;
  totalLines: number;
  totalBytes: number;
  previewLines: number;
  previewBytes: number;
  omittedBytes?: number;
  outputPath?: string;
  persistedBytes?: number;
  persistedTruncated?: boolean;
  persistedOutput?: PersistedOutput;
  persistenceError?: string;
}

export interface ProcessOutputAccumulatorOptions {
  cwd: string;
  callId: ToolCallId;
  maxLines?: number;
  maxBytes?: number;
  persistOutput?: boolean;
  maxPersistedBytes?: number;
  maxDirectoryBytes?: number;
}

interface StreamLineState {
  seen: boolean;
  newlines: number;
  endsWithNewline: boolean;
}

interface TailTransition {
  offset: number;
  endOffset: number;
  stream: RunProcessOutputStream;
}

interface RenderedOutput {
  text: string;
  transitionOffset?: number;
  transitionEndOffset?: number;
}

export class ProcessOutputAccumulator {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private readonly decoders = {
    stdout: new StringDecoder("utf8"),
    stderr: new StringDecoder("utf8"),
  };
  private readonly lineStates: Record<RunProcessOutputStream, StreamLineState> = {
    stdout: { seen: false, newlines: 0, endsWithNewline: false },
    stderr: { seen: false, newlines: 0, endsWithNewline: false },
  };
  private pending = "";
  private head = "";
  private headTransitions: TailTransition[] = [];
  private renderedBytes = 0;
  private renderedNewlines = 0;
  private tail = "";
  private tailTransitions: TailTransition[] = [];
  private totalBytes = 0;
  private persistenceAttempted = false;
  private persistenceError: string | undefined;
  private outputFile: StreamingToolOutputFile | undefined;
  private persisted: PersistedOutput | undefined;
  private lastRenderedStream: RunProcessOutputStream | undefined;
  private tailStartStream: RunProcessOutputStream | undefined;
  private sawStreamTransition = false;
  private renderedEndsWithNewline = true;
  private operationQueue: Promise<void> = Promise.resolve();
  private finished: ProcessOutputSnapshot | undefined;
  private finishing: Promise<ProcessOutputSnapshot> | undefined;

  constructor(private readonly options: ProcessOutputAccumulatorOptions) {
    this.maxLines = normalizeLimit(options.maxLines ?? DEFAULT_MAX_LINES);
    this.maxBytes = normalizeLimit(options.maxBytes ?? DEFAULT_MAX_BYTES);
  }

  append(update: RunProcessRawOutputChunk): Promise<void> {
    if (this.finishing) return Promise.reject(new Error("Cannot append after process output capture has finished"));
    this.operationQueue = this.operationQueue.then(() => this.appendUpdate(update));
    return this.operationQueue;
  }

  snapshot(): Promise<ProcessOutputSnapshot> {
    const snapshot = this.operationQueue.then(() => this.finished ?? this.buildSnapshot());
    this.operationQueue = snapshot.then(() => undefined);
    return snapshot;
  }

  finish(): Promise<ProcessOutputSnapshot> {
    if (this.finishing) return this.finishing;
    this.finishing = this.operationQueue.then(async () => {
      for (const stream of ["stdout", "stderr"] as const) {
        const finalText = this.decoders[stream].end();
        if (finalText) await this.processText(stream, finalText);
      }
      if (this.isTruncated() && !this.persistenceAttempted) await this.startPersistence();
      if (this.outputFile) {
        try {
          this.persisted = await this.outputFile.close();
        } catch (error) {
          this.persistenceError = normalizePersistedError(error).message;
        } finally {
          this.outputFile = undefined;
        }
      }
      this.finished = this.buildSnapshot();
      return this.finished;
    });
    this.operationQueue = this.finishing.then(() => undefined);
    return this.finishing;
  }

  private buildSnapshot(): ProcessOutputSnapshot {
    const linesExceeded = this.linesExceeded();
    const bytesExceeded = this.bytesExceeded();
    return {
      ...this.previewWithNotice(),
      truncated: linesExceeded || bytesExceeded,
      truncatedBy: linesExceeded && bytesExceeded
        ? "lines_and_bytes"
        : linesExceeded
          ? "lines"
          : bytesExceeded
            ? "bytes"
            : null,
      totalLines: this.totalLines(),
      totalBytes: this.totalBytes,
      ...(this.persisted
        ? {
            outputPath: this.persisted.relativePath,
            persistedBytes: this.persisted.bytes,
            persistedTruncated: this.persisted.truncated,
            persistedOutput: this.persisted,
          }
        : {}),
      ...(this.persistenceError ? { persistenceError: this.persistenceError } : {}),
    };
  }

  private async appendUpdate(update: RunProcessRawOutputChunk): Promise<void> {
    this.totalBytes += update.chunk.byteLength;
    const text = this.decoders[update.stream].write(update.chunk);
    if (text) await this.processText(update.stream, text);
    if (this.isTruncated() && !this.persistenceAttempted) await this.startPersistence();
  }

  private async processText(stream: RunProcessOutputStream, text: string): Promise<void> {
    updateLineState(this.lineStates[stream], text);
    const rendered = this.renderText(stream, text);
    this.renderedBytes += Buffer.byteLength(rendered.text);
    this.renderedNewlines += countLines(rendered.text) - (rendered.text.endsWith("\n") ? 0 : 1);
    if (!this.persistenceAttempted && rendered.transitionOffset !== undefined) {
      this.headTransitions.push({
        offset: this.pending.length + rendered.transitionOffset,
        endOffset: this.pending.length + rendered.transitionEndOffset!,
        stream,
      });
    }
    const combinedTail = this.tail + rendered.text;
    const combinedTransitions = rendered.transitionOffset === undefined
      ? this.tailTransitions
      : [
          ...this.tailTransitions,
          {
            offset: this.tail.length + rendered.transitionOffset,
            endOffset: this.tail.length + rendered.transitionEndOffset!,
            stream,
          },
        ];
    const nextTail = takeLastBytes(
      takeLastLines(combinedTail, multiplyLimit(this.maxLines, 2)),
      multiplyLimit(this.maxBytes, 2),
    );
    const removedCharacters = combinedTail.length - nextTail.length;
    const initialStream = this.tailStartStream ?? stream;
    this.tailStartStream = streamAtOffset(initialStream, combinedTransitions, removedCharacters);
    this.tailTransitions = combinedTransitions
      .filter((transition) => transition.endOffset > removedCharacters)
      .map((transition) => ({
        offset: transition.offset - removedCharacters,
        endOffset: transition.endOffset - removedCharacters,
        stream: transition.stream,
      }));
    this.tail = nextTail;

    if (!this.persistenceAttempted) {
      this.pending += rendered.text;
      return;
    }
    if (this.outputFile) {
      const outputFile = this.outputFile;
      try {
        await outputFile.append(rendered.text);
      } catch (error) {
        this.persistenceError = normalizePersistedError(error).message;
        this.outputFile = undefined;
        await outputFile.close().catch(() => undefined);
      }
    }
  }

  private renderText(stream: RunProcessOutputStream, text: string): RenderedOutput {
    let prefix = "";
    let transitionOffset: number | undefined;
    let transitionEndOffset: number | undefined;
    if (stream !== this.lastRenderedStream) {
      if (this.lastRenderedStream === undefined) {
        if (stream === "stderr") {
          prefix = "[stderr]\n";
          transitionOffset = 0;
          transitionEndOffset = prefix.length;
        }
      } else {
        this.sawStreamTransition = true;
        prefix = `${this.renderedEndsWithNewline ? "" : "\n"}[${stream}]\n`;
        transitionOffset = this.renderedEndsWithNewline ? 0 : 1;
        transitionEndOffset = prefix.length;
      }
      this.lastRenderedStream = stream;
    }
    const rendered = prefix + text;
    this.renderedEndsWithNewline = rendered.endsWith("\n");
    return transitionOffset !== undefined && transitionEndOffset !== undefined
      ? { text: rendered, transitionOffset, transitionEndOffset }
      : { text: rendered };
  }

  // Format again after registration so only a validated artifact is advertised.
  previewWithNotice(detail = "", limit = this.maxBytes) {
    const { preview, omittedBytes } = this.isTruncated()
      ? this.boundedPreview(detail, Math.min(this.maxBytes, limit))
      : { preview: this.pending, omittedBytes: 0 };
    return { preview, omittedBytes, previewBytes: Buffer.byteLength(preview), previewLines: countLines(preview) };
  }

  private boundedPreview(detail: string, maxBytes: number) {
    if (this.maxLines === 0 || maxBytes === 0) return { preview: "", omittedBytes: this.renderedBytes };
    const inline = this.maxLines < 4;
    const { head, marker, tail, omittedBytes } = formatOmission(this.renderedBytes, maxBytes, (budget) => {
      // Reserve two line breaks for the omission notice.
      const lines = inline ? this.maxLines : this.maxLines - 2;
      const headLines = lines === Infinity ? Infinity : Math.round(lines * 0.4);
      const headBytes = headBudget(budget);
      let head = utf8Head(Buffer.from(this.head), headBytes);
      if (countLines(head) > headLines) head = head.split("\n").slice(0, headLines).join("\n");
      const partial = this.headTransitions.find((t) => t.offset < head.length && t.endOffset > head.length);
      if (partial) head = head.slice(0, partial.offset);
      const tail = this.boundedTail(budget - Buffer.byteLength(head), lines === Infinity ? Infinity : lines - headLines);
      return { head, tail: tail.text, addedBytes: tail.addedBytes };
    }, detail, inline);
    return { preview: head + marker + tail, omittedBytes };
  }

  private boundedTail(maxBytes: number, maxLines: number): { text: string; addedBytes: number } {
    let body = takeLastBytes(takeLastLines(this.tail, maxLines), maxBytes);
    body = removePartialMarkerPrefix(this.tail, this.tailTransitions, body);
    let stream = streamAtOffset(
      this.tailStartStream ?? this.lastRenderedStream ?? "stdout",
      this.tailTransitions, this.tail.length - body.length,
    );
    if (stream === "stdout" && !this.sawStreamTransition) return { text: body, addedBytes: 0 };

    const markerBytes = Buffer.byteLength(`[${stream}]\n`);
    if (maxBytes < markerBytes || maxLines < 2) return { text: "", addedBytes: 0 };
    body = takeLastBytes(takeLastLines(this.tail, maxLines - 1), maxBytes - markerBytes);
    body = removePartialMarkerPrefix(this.tail, this.tailTransitions, body);
    const bodyStart = this.tail.length - body.length;
    stream = streamAtOffset(this.tailStartStream ?? stream, this.tailTransitions, bodyStart);
    const startsAtMarker = this.tailTransitions.some((t) => t.offset === bodyStart && t.stream === stream);
    return startsAtMarker ? { text: body, addedBytes: 0 } : { text: `[${stream}]\n${body}`, addedBytes: markerBytes };
  }

  private async startPersistence(): Promise<void> {
    this.persistenceAttempted = true;
    this.head = utf8Head(Buffer.from(this.pending), Math.min(this.renderedBytes, this.maxBytes));
    if (this.options.persistOutput === false) {
      this.pending = "";
      return;
    }
    let outputFile: StreamingToolOutputFile | undefined;
    try {
      outputFile = await StreamingToolOutputFile.open(this.options.cwd, this.options.callId, {
        ...(this.options.maxPersistedBytes !== undefined ? { maxBytes: this.options.maxPersistedBytes } : {}),
        ...(this.options.maxDirectoryBytes !== undefined ? { maxDirectoryBytes: this.options.maxDirectoryBytes } : {}),
      });
      await outputFile.append(this.pending);
      this.outputFile = outputFile;
    } catch (error) {
      this.persistenceError = normalizePersistedError(error).message;
      this.outputFile = undefined;
      await outputFile?.close().catch(() => undefined);
    } finally {
      this.pending = "";
    }
  }

  private isTruncated(): boolean {
    return this.bytesExceeded() || this.linesExceeded();
  }

  private bytesExceeded(): boolean {
    return Math.max(this.renderedBytes, this.totalBytes) > this.maxBytes;
  }

  private linesExceeded(): boolean {
    return Math.max(this.totalLines(), this.renderedNewlines + (this.renderedEndsWithNewline ? 0 : 1)) > this.maxLines;
  }

  private totalLines(): number {
    return streamLineCount(this.lineStates.stdout) + streamLineCount(this.lineStates.stderr);
  }
}

function updateLineState(state: StreamLineState, text: string): void {
  if (text.length === 0) return;
  state.seen = true;
  state.endsWithNewline = text.endsWith("\n");
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) state.newlines += 1;
  }
}

function streamLineCount(state: StreamLineState): number {
  return state.newlines + (state.seen && !state.endsWithNewline ? 1 : 0);
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = text.endsWith("\n") ? 0 : 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) lines += 1;
  }
  return lines;
}

function takeLastLines(text: string, maxLines: number): string {
  if (text.length === 0 || maxLines === Infinity) return text;
  if (maxLines <= 0) return "";
  const trailingNewline = text.endsWith("\n");
  const lines = text.split("\n");
  if (trailingNewline) lines.pop();
  if (lines.length <= maxLines) return text;
  const tail = lines.slice(-maxLines).join("\n");
  return trailingNewline ? `${tail}\n` : tail;
}

function takeLastBytes(text: string, maxBytes: number): string {
  if (maxBytes === Infinity) return text;
  if (maxBytes <= 0) return "";
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) return text;
  let start = Math.max(0, buffer.byteLength - Math.trunc(maxBytes));
  while (start < buffer.byteLength && ((buffer[start] ?? 0) & 0b1100_0000) === 0b1000_0000) {
    start += 1;
  }
  return buffer.subarray(start).toString("utf8");
}

function normalizeLimit(value: number): number {
  if (value === Infinity) return value;
  return Math.max(0, Math.trunc(value));
}

function multiplyLimit(value: number, multiplier: number): number {
  return value === Infinity ? Infinity : value * multiplier;
}

function streamAtOffset(
  initialStream: RunProcessOutputStream,
  transitions: TailTransition[],
  offset: number,
): RunProcessOutputStream {
  let stream = initialStream;
  for (const transition of transitions) {
    if (transition.offset > offset) break;
    stream = transition.stream;
  }
  return stream;
}

function removePartialMarkerPrefix(
  tail: string,
  transitions: TailTransition[],
  body: string,
): string {
  const bodyStart = tail.length - body.length;
  const partial = transitions.find(
    (transition) => transition.offset < bodyStart && bodyStart < transition.endOffset,
  );
  return partial ? tail.slice(partial.endOffset) : body;
}
