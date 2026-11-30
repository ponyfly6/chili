/** Only plain http(s) links without credentials or control characters open externally. */
export function safeExternalHref(value: string): string | undefined {
  if (/^mailto:[^\s@]+@[^\s@]+$/i.test(value)) return value;
  if (!/^https?:\/\//i.test(value) || /[\s\u0000-\u001f\u007f-\u009f\\]/u.test(value)) return undefined;
  try {
    // URL parsers can discard controls or normalize credentials, so check the input too.
    // U+FFFD is what the parser substitutes for NUL; an encoded backslash is as ambiguous as a raw one.
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufffd\\]/u.test(decodeURIComponent(value))) return undefined;
    const url = new URL(value);
    const authority = value.slice(value.indexOf("//") + 2).split(/[/?#]/, 1)[0]!;
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname || url.username || url.password || authority.includes("@")) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

/** Raster images the renderer may show inline; everything else becomes a link chip. */
export function inlineImageSource(value: string | undefined): string | undefined {
  return value && /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(value) ? value : undefined;
}
