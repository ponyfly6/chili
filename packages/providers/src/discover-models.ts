import { parseRuntimeArray, parseRuntimeIdentifier, parseRuntimeRecord, type DiscoverProviderModelsRequest } from "@chili/protocol";

const MAX_DISCOVERY_BYTES = 1024 * 1024;

export async function discoverModels(
  request: DiscoverProviderModelsRequest,
  apiKey: string | undefined,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<{ models: string[] }> {
  const url = new URL(request.baseUrl);
  const anthropic = request.protocol === "anthropic-messages";
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path + (anthropic && !path.endsWith("/v1") ? "/v1/models" : "/models");
  const timeout = AbortSignal.timeout(5000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const headers = new Headers({ accept: "application/json" });
    if (anthropic) headers.set("anthropic-version", "2023-06-01");
    if (apiKey) headers.set(anthropic ? "x-api-key" : "authorization", anthropic ? apiKey : "Bearer " + apiKey);
    const response = await fetchImpl(url, { method: "GET", headers, signal: deadline, redirect: "error" });
    if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_DISCOVERY_BYTES) {
      await response.body?.cancel();
      throw new Error();
    }
    const reader = response.body.getReader();
    const cancel = () => { void reader.cancel().catch(() => {}); };
    deadline.addEventListener("abort", cancel, { once: true });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (true) {
        deadline.throwIfAborted();
        const part = await reader.read();
        deadline.throwIfAborted();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > MAX_DISCOVERY_BYTES) throw new Error();
        chunks.push(part.value);
      }
    } finally {
      deadline.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
    const data = parseRuntimeRecord(JSON.parse(Buffer.concat(chunks).toString("utf8"))).data;
    const ids = parseRuntimeArray(data, (item) => parseRuntimeIdentifier(parseRuntimeRecord(item).id));
    if (apiKey && ids.some((id) => id.includes(apiKey))) throw new Error();
    return { models: [...new Set(ids)] };
  } catch {
    // Transport errors and upstream bodies may contain authorization headers or the URL query.
    signal?.throwIfAborted();
    throw Object.assign(new Error(timeout.aborted ? "Model discovery timed out" : "Endpoint returned an invalid or unsuccessful model listing"),
      { status: timeout.aborted ? 504 : 502 });
  }
}
