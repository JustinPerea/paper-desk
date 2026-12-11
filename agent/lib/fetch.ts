export const FETCH_TIMEOUT_MS = 15_000;
export const MAX_ARXIV_HTML_BYTES = 10 * 1024 * 1024;
export const MAX_RSS_BYTES = 5 * 1024 * 1024;
export const MAX_JSON_BYTES = 2 * 1024 * 1024;
/** GitHub's /git/blobs/{sha} returns base64-encoded binary content with line wraps; 36 MB covers up to 25 MB video.mp4. */
export const MAX_GIT_BLOB_JSON_BYTES = 36 * 1024 * 1024;

export class ResponseTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`response exceeded ${maxBytes} byte limit`);
  }
}

export interface BoundedFetchOptions {
  maxBytes: number;
  timeoutMs?: number;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: RequestRedirect;
  /** When set, skips reading the response body unless res.status === onlyReadStatus. */
  onlyReadStatus?: number;
  /**
   * When set, a response with a Content-Encoding header is returned without its body, so fetch never decodes it.
   * The caller sees the header in `contentEncoding` and refuses the response.
   */
  refuseContentEncoding?: boolean;
}

/**
 * Fetches a URL with an AbortSignal timeout and a strict byte cap on the response body.
 * Rejects before buffering unbounded responses in memory.
 */
export async function fetchBoundedText(
  url: string,
  options: BoundedFetchOptions,
): Promise<{ status: number; ok: boolean; text: string }> {
  const { maxBytes, timeoutMs = FETCH_TIMEOUT_MS, method, headers, body, redirect, onlyReadStatus } = options;
  const init: RequestInit = {
    ...(method === undefined ? {} : { method }),
    ...(headers === undefined ? {} : { headers }),
    ...(body === undefined ? {} : { body }),
    ...(redirect === undefined ? {} : { redirect }),
    signal: AbortSignal.timeout(timeoutMs),
  };
  const res = await fetch(url, init);
  if (onlyReadStatus !== undefined && res.status !== onlyReadStatus) {
    await res.body?.cancel().catch(() => {});
    return { status: res.status, ok: res.ok, text: "" };
  }
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new ResponseTooLargeError(maxBytes);
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new ResponseTooLargeError(maxBytes);
    return { status: res.status, ok: res.ok, text: buf.byteLength ? new TextDecoder().decode(buf) : "" };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseTooLargeError(maxBytes);
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return { status: res.status, ok: res.ok, text };
}

/**
 * fetchBoundedText for binary bodies: the response's bytes, capped at maxBytes, and its Location header so a caller
 * using `redirect: "manual"` can decide where a redirect may go.
 */
export async function fetchBoundedBytes(
  url: string,
  options: BoundedFetchOptions,
): Promise<{ status: number; ok: boolean; location: string | null; contentEncoding: string | null; bytes: Uint8Array }> {
  const { maxBytes, timeoutMs = FETCH_TIMEOUT_MS, method, headers, body, redirect, onlyReadStatus, refuseContentEncoding } = options;
  const init: RequestInit = {
    ...(method === undefined ? {} : { method }),
    ...(headers === undefined ? {} : { headers }),
    ...(body === undefined ? {} : { body }),
    ...(redirect === undefined ? {} : { redirect }),
    signal: AbortSignal.timeout(timeoutMs),
  };
  const res = await fetch(url, init);
  const location = res.headers.get("location");
  const contentEncoding = res.headers.get("content-encoding");
  if ((onlyReadStatus !== undefined && res.status !== onlyReadStatus) || (refuseContentEncoding && contentEncoding !== null)) {
    await res.body?.cancel().catch(() => {});
    return { status: res.status, ok: res.ok, location, contentEncoding, bytes: new Uint8Array(0) };
  }
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new ResponseTooLargeError(maxBytes);
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new ResponseTooLargeError(maxBytes);
    return { status: res.status, ok: res.ok, location, contentEncoding, bytes: buf };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }
  return { status: res.status, ok: res.ok, location, contentEncoding, bytes };
}
