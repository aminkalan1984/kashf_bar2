import { normalizeUrl } from "./webintel";

/**
 * Minimal MCP client for the hosted web search service.
 * The endpoint accepts one JSON-RPC request per POST (Streamable HTTP).
 * No API key is required; KEENABLE_API_KEY (from Secrets/env) raises limits.
 */

export type KeenableSearchResult = {
  title: string;
  url: string;
  snippet: string;
  published: number | null;
};

export type KeenablePage = {
  url: string;
  title: string;
  content: string;
  published: number | null;
};

export class KeenableError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "KeenableError";
  }
}

function baseUrl() {
  return (process.env.KEENABLE_MCP_URL || "https://api.keenable.ai/mcp")
    .trim()
    .replace(/\/+$/, "");
}

function apiKey() {
  return (process.env.KEENABLE_API_KEY || "").trim();
}

function timeoutMs() {
  const value = Number(process.env.KEENABLE_TIMEOUT_MS);
  return Number.isFinite(value) && value >= 1000 ? value : 45000;
}

export function keenableInfo() {
  return {
    configured: Boolean(apiKey()),
    baseUrl: baseUrl(),
    keyless: !apiKey(),
  };
}

const clean = (value: string) =>
  value
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

function parseDate(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value > 1e12) return value;
    if (value > 1e9) return value * 1000;
    return null;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 946684800000 ? parsed : null;
}

type RpcReply = Record<string, unknown>;

function parseRpcBody(raw: string, contentType: string): RpcReply {
  const trimmed = raw.trim();
  const looksLikeSse =
    contentType.includes("text/event-stream") ||
    trimmed.startsWith("event:") ||
    trimmed.startsWith("data:");
  if (looksLikeSse) {
    for (const block of trimmed.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!data || data === "[DONE]") continue;
      try {
        const event = JSON.parse(data) as RpcReply;
        if (event && typeof event === "object" && ("result" in event || "error" in event))
          return event;
      } catch {
        // try the next event block
      }
    }
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as RpcReply;
  } catch {
    // fall through
  }
  throw new KeenableError("invalid", "پاسخ سرویس جستجوی وب خوانده نشد.");
}

function errorFromRpc(error: unknown): KeenableError {
  const row = (error ?? {}) as Record<string, unknown>;
  const message = textOf(row.message);
  const data = (row.data ?? {}) as Record<string, unknown>;
  const code = textOf(data.code) || String(row.code ?? "");
  const joined = `${code} ${message}`;
  if (/insufficient_credits|billing|quota/i.test(joined))
    return new KeenableError("quota", "اعتبار سرویس جستجوی وب کافی نیست.");
  if (/rate|too many|retry.?after|429/i.test(joined))
    return new KeenableError(
      "rate",
      "محدودیت تعداد درخواست جستجوی وب فعال شد؛ کمی بعد دوباره تلاش کنید.",
    );
  if (/unauthor|api.?key|forbidden|401|403|malformed/i.test(joined))
    return new KeenableError("auth", "کلید سرویس جستجوی وب پذیرفته نشد.");
  if (/invalid/i.test(joined))
    return new KeenableError("bad_request", "درخواست جستجوی وب نامعتبر بود.");
  return new KeenableError("http", "سرویس جستجوی وب پاسخ نداد. دوباره تلاش کنید.");
}

let rpcId = 0;

async function rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
  const key = apiKey();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (key) headers["X-API-Key"] = key;
  let response: Response;
  try {
    response = await fetch(baseUrl(), {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: ++rpcId,
        method,
        params,
      }),
      signal: AbortSignal.timeout(timeoutMs()),
    });
  } catch (error) {
    const name = (error as { name?: string } | null)?.name;
    if (name === "TimeoutError" || name === "AbortError")
      throw new KeenableError(
        "timeout",
        "سرویس جستجوی وب در زمان مجاز پاسخ نداد. دوباره تلاش کنید.",
      );
    throw new KeenableError(
      "network",
      "اتصال به سرویس جستجوی وب برقرار نشد. اتصال شبکه را بررسی کنید.",
    );
  }
  const raw = await response.text().catch(() => "");
  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    let body: RpcReply | null = null;
    try {
      if (raw.trim()) body = parseRpcBody(raw, contentType);
    } catch {
      body = null;
    }
    if (body?.error) throw errorFromRpc(body.error);
    if (response.status === 401 || response.status === 403)
      throw new KeenableError("auth", "کلید سرویس جستجوی وب پذیرفته نشد.");
    if (response.status === 402)
      throw new KeenableError("quota", "اعتبار سرویس جستجوی وب کافی نیست.");
    if (response.status === 429)
      throw new KeenableError(
        "rate",
        "محدودیت تعداد درخواست جستجوی وب فعال شد؛ کمی بعد دوباره تلاش کنید.",
      );
    if (response.status === 400 || response.status === 422)
      throw new KeenableError("bad_request", "درخواست جستجوی وب نامعتبر بود.");
    throw new KeenableError(
      "http",
      `سرویس جستجوی وب پاسخ نداد (HTTP ${response.status}). دوباره تلاش کنید.`,
    );
  }
  const reply = parseRpcBody(raw, contentType);
  if (reply.error) throw errorFromRpc(reply.error);
  return reply.result;
}

function toolText(result: unknown) {
  const row = (result ?? {}) as Record<string, unknown>;
  const content = Array.isArray(row.content) ? row.content : [];
  const text = content
    .map((item) => textOf((item as Record<string, unknown> | null)?.text))
    .filter(Boolean)
    .join("\n");
  return { text, isError: row.isError === true };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const result = await rpc("tools/call", { name, arguments: args });
  const { text, isError } = toolText(result);
  if (isError) {
    if (/retry after|rate.?limit|too many/i.test(text))
      throw new KeenableError(
        "rate",
        "محدودیت تعداد درخواست جستجوی وب فعال شد؛ کمی بعد دوباره تلاش کنید.",
      );
    if (/insufficient_credits|credit|billing|402/i.test(text))
      throw new KeenableError("quota", "اعتبار سرویس جستجوی وب کافی نیست.");
    if (/api.?key|unauthor|forbidden|401|403|malformed/i.test(text))
      throw new KeenableError("auth", "کلید سرویس جستجوی وب پذیرفته نشد.");
    if (/invalid/i.test(text))
      throw new KeenableError("bad_request", "درخواست جستجوی وب نامعتبر بود.");
    throw new KeenableError("tool", "سرویس جستجوی وب پاسخ نداد. دوباره تلاش کنید.");
  }
  if (!text.trim())
    throw new KeenableError("empty", "پاسخ سرویس جستجوی وب خالی بود.");
  return text;
}

function parsePayload(text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new KeenableError("invalid", "پاسخ سرویس جستجوی وب خوانده نشد.");
}

function clamp(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return Math.min(8, max);
  return Math.min(max, Math.max(min, Math.round(value)));
}

export type KeenableSearchOptions = {
  limit?: number;
  mode?: "pro" | "realtime";
  publishedAfter?: string;
  objective?: string;
};

export async function keenableSearch(
  query: string,
  options: KeenableSearchOptions = {},
): Promise<{ results: KeenableSearchResult[]; sessionId: string }> {
  const cleanQuery = query.trim();
  if (!cleanQuery)
    throw new KeenableError("bad_request", "عبارت جستجو خالی است.");
  const args: Record<string, unknown> = {
    query: cleanQuery,
    max_results: clamp(options.limit ?? 8, 1, 20),
    output_format: "json",
  };
  if (options.mode) args.mode = options.mode;
  if (options.publishedAfter) args.published_after = options.publishedAfter;
  if (options.objective)
    args.objective = options.objective.slice(0, 1200);
  const text = await callTool("search_web_pages", args);
  const payload = parsePayload(text);
  const list = Array.isArray(payload.results) ? payload.results : [];
  const seen = new Set<string>();
  const results: KeenableSearchResult[] = [];
  for (const item of list) {
    const row = (item ?? {}) as Record<string, unknown>;
    const url = normalizeUrl(textOf(row.url));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    results.push({
      title: clean(textOf(row.title)).slice(0, 300),
      url,
      snippet: clean(
        textOf(row.snippet) || textOf(row.description) || textOf(row.content),
      ).slice(0, 1500),
      published: parseDate(row.published_at ?? row.published),
    });
  }
  return { results, sessionId: textOf(payload.session_id) };
}

export async function keenableFetchPages(
  urls: string[],
  options: { prompt?: string; maxChars?: number } = {},
): Promise<KeenablePage[]> {
  const cleanUrls = [
    ...new Set(urls.map((url) => normalizeUrl(url)).filter(Boolean)),
  ].slice(0, 10);
  if (!cleanUrls.length)
    throw new KeenableError("bad_request", "نشانی معتبر وارد کنید.");
  const args: Record<string, unknown> = {
    urls: cleanUrls,
    output_format: "json",
  };
  if (options.prompt?.trim())
    args.prompt = options.prompt.trim().slice(0, 2000);
  if (options.maxChars)
    args.max_chars = clamp(options.maxChars, 200, 12000);
  const text = await callTool("fetch_page_content", args);
  const payload = parsePayload(text);
  const rows = Array.isArray(payload.results)
    ? payload.results
    : typeof payload.url === "string"
      ? [payload]
      : [];
  const pages: KeenablePage[] = [];
  for (const item of rows) {
    const row = (item ?? {}) as Record<string, unknown>;
    const url = normalizeUrl(textOf(row.url));
    const content = clean(
      textOf(row.content) || textOf(row.answer) || textOf(row.markdown),
    );
    if (!url || !content) continue;
    if (/^(error|failed|invalid_url)$/i.test(textOf(row.status))) continue;
    pages.push({
      url,
      title: clean(textOf(row.title)).slice(0, 300),
      content,
      published: parseDate(row.published_at),
    });
  }
  return pages;
}

/** Check the connection without spending a search request. */
export async function keenableCheck() {
  const started = Date.now();
  try {
    const result = await rpc("tools/list", {});
    const tools = Array.isArray((result as Record<string, unknown> | null)?.tools)
      ? ((result as Record<string, unknown>).tools as unknown[]).length
      : 0;
    return {
      ok: true,
      tools,
      message: "اتصال به سرویس جستجوی وب برقرار شد.",
      latencyMs: Date.now() - started,
    };
  } catch (error) {
    return {
      ok: false,
      tools: 0,
      message: keenableErrorMessage(error),
      latencyMs: Date.now() - started,
    };
  }
}

export function keenableErrorMessage(error: unknown): string {
  if (error instanceof KeenableError) return error.message;
  return "ارتباط با سرویس جستجوی وب برقرار نشد. دوباره تلاش کنید.";
}
