// Reserve more space for the end, where commands commonly print diagnostics.
export function headBudget(bytes: number): number {
  return Math.floor(bytes * 0.4);
}

export function headBytes(buffer: Buffer, limit: number): Buffer {
  if (buffer.length <= limit) return buffer;
  let end = limit;
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end);
}

function tailBytes(buffer: Buffer, limit: number): Buffer {
  let start = Math.max(0, buffer.length - limit);
  while (start < buffer.length && (buffer[start]! & 0xc0) === 0x80) start++;
  return buffer.subarray(start);
}

export function utf8Head(buffer: Buffer, limit: number): string {
  return headBytes(buffer, limit).toString("utf8");
}

export function utf8Tail(buffer: Buffer, limit: number): string {
  return tailBytes(buffer, limit).toString("utf8");
}

export interface PreviewParts {
  head: string;
  tail: string;
  // Labels and replacement characters may occupy additional display bytes.
  addedBytes?: number;
}

export function formatOmission(
  total: number, limit: number, select: (budget: number) => PreviewParts, detail = "", inline = false,
): { head: string; marker: string; tail: string; omittedBytes: number } {
  // The total is an upper bound on the number of digits in the omitted count.
  const formats = [
    (n: number) => `${inline ? "" : "\n"}[${n} bytes omitted${detail ? `; ${detail}` : ""}]${inline ? "" : "\n"}`,
    (n: number) => `[${n} bytes omitted]`,
    (n: number) => `[-${n}B]`,
    () => "…",
    () => "~",
    () => "",
  ];
  const markerBudget = limit - Math.min(32, Math.floor(limit / 2));
  const format = formats.find((make, index) => {
    const available = detail && index === 0 ? limit : markerBudget;
    return Buffer.byteLength(make(total)) <= available;
  })!;
  const { head, tail, addedBytes = 0 } = select(Math.min(total, limit - Buffer.byteLength(format(total))));
  const omittedBytes = total - Buffer.byteLength(head) - Buffer.byteLength(tail) + addedBytes;
  return { head, marker: format(omittedBytes), tail, omittedBytes };
}

export function previewBuffers(first: Buffer, last: Buffer, total: number, limit: number, detail = "") {
  return formatOmission(total, limit, (budget) => {
    function decode(buffer: Buffer, available: number, take: typeof headBytes) {
      let slice = take(buffer, available);
      let text = slice.toString("utf8");
      // Each invalid input byte may expand to a three-byte replacement.
      if (Buffer.byteLength(text) > available) {
        slice = take(buffer, Math.floor(available / 3));
        text = slice.toString("utf8");
      }
      return { text, added: Buffer.byteLength(text) - slice.length };
    }
    const head = decode(first, headBudget(budget), headBytes);
    const tail = decode(last, budget - headBudget(budget), tailBytes);
    return { head: head.text, tail: tail.text, addedBytes: head.added + tail.added };
  }, detail);
}

export function previewText(text: string, limit: number, detail = ""): string {
  if (Buffer.byteLength(text) <= limit) return text;
  const { head, marker, tail } = encodedPreview(text, limit, Buffer.byteLength, detail);
  return head + marker + tail;
}

// Control escapes on the wire and JSON escapes in text blocks can cost more
// than the original UTF-8. Choose whole source characters by their encoded cost.
export function encodedPreview(
  value: string, limit: number, measure: (s: string) => number, detail = "", inline = false,
) {
  const total = Buffer.byteLength(value);
  function fit(side: "head" | "tail", budget: number): string {
    if (!budget) return "";
    const buffer = Buffer.from(side === "head" ? value.slice(0, budget + 1) : value.slice(-budget - 1));
    const take = side === "head" ? utf8Head : utf8Tail;
    const initial = take(buffer, budget);
    if (measure(initial) <= budget) return initial;
    let low = 0;
    let high = budget - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (measure(take(buffer, mid)) <= budget) low = mid;
      else high = mid - 1;
    }
    return take(buffer, low);
  }
  return formatOmission(total, limit, (budget) => ({
    head: fit("head", headBudget(budget)),
    tail: fit("tail", budget - headBudget(budget)),
  }), detail, inline);
}

// Keep the original prefix for structured callers and allocate a tail ring only
// once the stream overflows. Memory depends on the limit, not the stream length.
export class OutputWindow {
  private readonly prefix: Buffer[] = [];
  private ring?: Buffer;
  private cursor = 0;
  bytes = 0;

  constructor(readonly limit: number) {}

  append(chunk: Buffer): void {
    const remaining = Math.max(0, this.limit - this.bytes);
    // One byte of lookahead lets snapshot identify an incomplete UTF-8 prefix.
    const prefixRemaining = Math.max(0, this.limit + 1 - this.bytes);
    if (prefixRemaining && chunk.length) this.prefix.push(Buffer.from(chunk.subarray(0, prefixRemaining)));
    this.bytes += chunk.length;
    if (this.bytes <= this.limit || this.limit === 0) return;
    if (!this.ring) {
      this.ring = Buffer.allocUnsafe(this.limit - headBudget(this.limit));
      const first = Buffer.concat(this.prefix);
      first.copy(this.ring, 0, this.limit - this.ring.length, this.limit);
    }
    const incoming = chunk.subarray(remaining);
    const size = this.ring.length;
    if (incoming.length >= size) {
      incoming.copy(this.ring, 0, incoming.length - size);
      this.cursor = 0;
    } else {
      const written = incoming.copy(this.ring, this.cursor);
      incoming.copy(this.ring, 0, written);
      this.cursor = (this.cursor + incoming.length) % size;
    }
  }

  snapshot() {
    const first = Buffer.concat(this.prefix);
    const last = this.ring
      ? Buffer.concat([this.ring.subarray(this.cursor), this.ring.subarray(0, this.cursor)])
      : first;
    return { first: headBytes(first, this.limit), last, total: this.bytes };
  }
}
