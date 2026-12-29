import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAgentOutput } from "./agent";
import {
  keenableErrorMessage,
  keenableFetchPages,
  keenableInfo,
  keenableSearch,
} from "./keenable";

const realFetch = globalThis.fetch;

function mockFetch(handler: (url: string, init?: RequestInit) => Response) {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  ) as unknown as typeof fetch;
}

function rpcResponse(result: unknown, contentType = "application/json") {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: 1, result }),
    {
      status: 200,
      headers: { "Content-Type": contentType },
    },
  );
}

function toolResult(payload: unknown) {
  return rpcResponse({
    content: [{ type: "text", text: JSON.stringify(payload) }],
  });
}

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.KEENABLE_API_KEY;
  delete process.env.KEENABLE_MCP_URL;
  vi.restoreAllMocks();
});

describe("Keenable MCP client", () => {
  it("sends the API key from env and parses search results", async () => {
    process.env.KEENABLE_API_KEY = "test-key-value";
    process.env.KEENABLE_MCP_URL = "https://example.test/mcp";
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    mockFetch((url, init) => {
      seenUrl = url;
      seenInit = init;
      return toolResult({
        session_id: "ks_test",
        results: [
          {
            id: "r.1",
            title: "بارگیری تهران به اصفهان",
            url: "https://example.com/load?utm_source=x",
            snippet: "بار آهن ۲۵ تن",
            published_at: "2026-12-20T08:00:00Z",
          },
          { title: "بدون نشانی", url: "" },
        ],
      });
    });

    const { results, sessionId } = await keenableSearch("بار تهران اصفهان", {
      limit: 3,
      mode: "pro",
    });
    expect(seenUrl).toBe("https://example.test/mcp");
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers["X-API-Key"]).toBe("test-key-value");
    const body = JSON.parse(String(seenInit?.body));
    expect(body.method).toBe("tools/call");
    expect(body.params.name).toBe("search_web_pages");
    expect(body.params.arguments.query).toBe("بار تهران اصفهان");
    expect(body.params.arguments.output_format).toBe("json");
    expect(sessionId).toBe("ks_test");
    expect(results).toHaveLength(1);
    expect(results[0].url).toBe("https://example.com/load");
    expect(results[0].snippet).toBe("بار آهن ۲۵ تن");
    expect(results[0].published).toBe(Date.parse("2026-12-20T08:00:00Z"));
  });

  it("works without a key and parses streamable HTTP (SSE) replies", async () => {
    expect(keenableInfo().keyless).toBe(true);
    let headers: Record<string, string> = {};
    mockFetch((_url, init) => {
      headers = init?.headers as Record<string, string>;
      const payload = {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            {
              type: "text",
              text: '{"url":"https://example.com/page","title":"بار","content":"بار ۱۰ تن از کرمان به تهران","published_at":"2026-12-21T00:00:00Z","status":"ok"}',
            },
          ],
        },
      };
      return new Response(`event: message\ndata: ${JSON.stringify(payload)}\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const pages = await keenableFetchPages(["https://example.com/page"], {
      prompt: "بارها را استخراج کن",
      maxChars: 1200,
    });
    expect(headers["X-API-Key"]).toBeUndefined();
    expect(pages).toHaveLength(1);
    expect(pages[0].url).toBe("https://example.com/page");
    expect(pages[0].content).toContain("کرمان");
  });

  it("returns clear Persian errors for rejected keys and tool errors", async () => {
    mockFetch(
      () =>
        new Response(JSON.stringify({ error: { message: "Unauthorized" } }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
    );
    await expect(keenableSearch("test")).rejects.toThrow("کلید");
    expect(
      keenableErrorMessage(new Error("network")),
    ).toContain("ارتباط");

    mockFetch(() =>
      rpcResponse({
        content: [{ type: "text", text: "Rate limit reached. Retry after: 20s" }],
        isError: true,
      }),
    );
    await expect(keenableSearch("test")).rejects.toThrow("محدودیت");
  });
});

describe("Assistant reply parsing", () => {
  it("keeps only verified platform items in data mode", () => {
    const output = parseAgentOutput(
      JSON.stringify({
        reply: "دو بار داخلی فعال پیدا شد.",
        loads: [
          {
            itemId: "tg:chan:1",
            title: "بار آهن",
            category: "داخلی",
            origin: "اصفهان",
            destination: "تهران",
            commodity: "آهن",
            weight: "۲۵ تن",
            vehicle: "تریلی کفی",
            timing: "امروز",
            summary: "بار فوری",
            contact: "09120000000",
            url: "",
          },
          { itemId: "fake:2", title: "بار ساختگی", category: "داخلی" },
        ],
        suggestions: ["بارهای فوری", "بارهای بین‌المللی", "", "چهارمی"],
      }),
      { allowedIds: new Set(["tg:chan:1"]) },
    );
    expect(output.loads).toHaveLength(1);
    expect(output.loads[0].itemId).toBe("tg:chan:1");
    expect(output.loads[0].weight).toBe("۲۵ تن");
    expect(output.suggestions).toEqual(["بارهای فوری", "بارهای بین‌المللی", "چهارمی"]);
  });

  it("drops web loads with URLs that are not in the search results", () => {
    const output = parseAgentOutput(
      `\`\`\`json
      {"reply":"یک بار واقعی","loads":[
        {"title":"بار سیمان","url":"https://real.example/post?utm_source=ai","category":"بین‌المللی"},
        {"title":"بار جعلی","url":"https://fake.example/post","category":"بین‌المللی"}
      ],"suggestions":[]}
      \`\`\``,
      { allowedUrls: new Set(["https://real.example/post"]) },
    );
    expect(output.reply).toBe("یک بار واقعی");
    expect(output.loads).toHaveLength(1);
    expect(output.loads[0].url).toBe("https://real.example/post");
    expect(output.loads[0].category).toBe("بین‌المللی");
  });

  it("falls back to plain text when the model does not return JSON", () => {
    const output = parseAgentOutput("پاسخی ساده بدون قالب");
    expect(output.reply).toBe("پاسخی ساده بدون قالب");
    expect(output.loads).toEqual([]);
    expect(output.suggestions).toEqual([]);
  });
});
