import {
  demands,
  wordpressNotices,
  object,
  str,
  plain,
  type Post,
} from "./structured";
import { parse as parseCsv } from "csv-parse/sync";
import { load } from "cheerio";
import { z } from "zod";
import { day } from "../lib/freight";
import { hash } from "./detection";
import { isFreightRelevant, normalizeUrl, parseDate } from "./webintel";

import { retryTime, boundedText, type Validators } from "./transport";
export class ConnectorError extends Error {
  constructor(
    message: string,
    public retryAt = 0,
  ) {
    super(message);
  }
}

// Only server administrators configure endpoints. The monitor API accepts ids.
const config = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,48}$/),
    name: z.string().trim().min(1).max(100),
    url: z
      .string()
      .url()
      .refine((value) => {
        const url = new URL(value);
        return url.protocol === "https:" && !url.username && !url.password;
      }),
    kind: z.enum(["rss", "json", "html", "csv", "wp-tenders", "jsonld"]),
    selectors: z
      .object({
        item: z.string().min(1),
        text: z.string().min(1),
        link: z.string().min(1),
        date: z.string().min(1),
      })
      .optional(),
    enabled: z.boolean().default(false),
  })
  .refine((value) => value.kind !== "html" || value.selectors);

type Feed = z.infer<typeof config>;
type Social = {
  id: string;
  name: string;
  kind: "mastodon" | "bluesky" | "x";
  url: string;
  enabled: boolean;
};
type Connector = Feed | Social;

const social: Social[] = [
  {
    id: "social:mastodon",
    name: "ماستودون • اعلام بار",
    kind: "mastodon",
    enabled: false,
    url:
      "https://mastodon.social/api/v1/timelines/tag/" +
      encodeURIComponent("اعلام_بار") +
      "?limit=40",
  },
  {
    id: "social:bluesky",
    name: "بلواسکای • اعلام بار",
    kind: "bluesky",
    enabled: false,
    url:
      "https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts?" +
      new URLSearchParams({ q: '"اعلام بار"', sort: "latest", limit: "40" }),
  },
  {
    id: "social:x",
    name: "ایکس • درخواست حمل",
    kind: "x",
    enabled: false,
    url:
      "https://api.x.com/2/tweets/search/recent?" +
      new URLSearchParams({
        query:
          '("اعلام بار" OR "نیازمند کامیون" OR "درخواست حمل" OR #اعلام_بار) -is:retweet',
        "tweet.fields": "created_at",
        max_results: "40",
      }),
  },
];

const tenders: Feed[] = [
  ["oxinsteel", "فولاد اکسین خوزستان", "oxinsteel.ir", "حمل"],
  ["nahavand", "سیمان نهاوند", "nahavandcement.com", "حمل"],
  ["chilan", "چیلان", "chilanonline.com", "مناقصه حمل"],
].map(([key, name, host, search]) => ({
  id: "feed:wp-" + key,
  name: "فراخوان حمل • " + name,
  kind: "wp-tenders",
  enabled: true,
  url:
    "https://" +
    host +
    "/wp-json/wp/v2/posts?" +
    new URLSearchParams({
      search,
      per_page: "20",
      _fields: "id,date_gmt,link,title,excerpt,status",
    }),
}));

export function connectors(raw = process.env.KASHF_FEEDS): Connector[] {
  if (!raw) return [...social, ...tenders];
  try {
    const feeds = z.array(config).max(50).parse(JSON.parse(raw));
    if (new Set(feeds.map((feed) => feed.id)).size !== feeds.length)
      throw new Error();
    return [
      ...social,
      ...tenders.filter(
        (row) => !feeds.some((feed) => "feed:" + feed.id === row.id),
      ),
      ...feeds.map((feed) => ({ ...feed, id: "feed:" + feed.id })),
    ];
  } catch {
    console.error("KASHF_FEEDS: تنظیمات خوراک‌ها معتبر نیست.");
    return [...social, ...tenders];
  }
}

export function connectorMetadata(source: Connector) {
  const section =
    source.kind === "wp-tenders"
      ? "مناقصه تولیدکنندگان"
      : source.id.startsWith("social:")
        ? "شبکه‌های اجتماعی"
        : "خوراک و تابلوی بار";
  return {
    id: source.id,
    defaultsVersion: tenders.some((feed) => feed === source) ? 1 : null,
    name: source.name,
    section,
    category: source.kind.toUpperCase(),
    declaredType: section,
    note:
      source.kind === "x"
        ? "نیازمند دسترسی جست‌وجوی اخیر X و X_BEARER_TOKEN"
        : "",
  };
}

function parseXml(body: string): Post[] {
  const $ = load(body, { xml: true });
  if (!$("rss, feed, rdf\\:RDF").length)
    throw new ConnectorError("ساختار خوراک RSS یا Atom قابل خواندن نیست.");
  return $("item,entry")
    .slice(0, 100)
    .toArray()
    .map((node) => {
      const item = $(node);
      const link = item
        .children('link[rel="alternate"],link:not([rel])')
        .first();
      const content = item.children("content,content\\:encoded").first();
      return {
        id: item.children("guid,id").first().text().trim(),
        url: link.attr("href") || link.text().trim(),
        text: plain(
          item.children("title").text() +
            "\n" +
            (content.text() ||
              item.children("description,summary").first().text()),
        ),
        published: parseDate(
          item.children("pubDate,published,dc\\:date").first().text(),
        ),
      };
    });
}

function parseHtml(
  body: string,
  selectors: NonNullable<Feed["selectors"]>,
): Post[] {
  const $ = load(body);
  const rows = $(selectors.item);
  if (!rows.length) throw new ConnectorError("ردیف‌های تابلوی بار پیدا نشد.");
  return rows
    .slice(0, 100)
    .toArray()
    .map((node) => {
      const item = $(node);
      const date = item.find(selectors.date).first();
      return {
        url: item.find(selectors.link).first().attr("href") || "",
        text: plain(item.find(selectors.text).first().html() || ""),
        published: parseDate(date.attr("datetime") || date.text()),
      };
    });
}

function parseJson(body: string, kind: Connector["kind"]): Post[] {
  const data: unknown =
    kind === "csv"
      ? parseCsv(body, {
          columns: true,
          bom: true,
          skip_empty_lines: true,
          max_record_size: 30000,
          to: 100,
        })
      : JSON.parse(body);
  if (kind === "wp-tenders") {
    if (!Array.isArray(data))
      throw new ConnectorError("پاسخ وردپرس قابل خواندن نیست.");
    return wordpressNotices(data);
  }
  const root = object(data);
  if (kind === "x" && object(root.meta).result_count === 0 && !root.errors)
    return [];
  const rows = Array.isArray(data)
    ? data
    : (root.posts ?? root.items ?? root.data);
  if (!Array.isArray(rows))
    throw new ConnectorError("ساختار پاسخ منبع قابل خواندن نیست.");
  return rows.slice(0, 100).map((value) => {
    const row = object(value);
    const id = Number.isSafeInteger(row.id) ? String(row.id) : str(row.id);
    if (kind === "mastodon")
      return {
        id,
        url: str(row.url),
        published: parseDate(row.created_at),
        text:
          row.visibility === "public" && !row.reblog
            ? plain(str(row.content))
            : "",
      };
    if (kind === "bluesky") {
      const uri = str(row.uri);
      const match =
        /^at:\/\/(did:[\w:.-]+)\/app\.bsky\.feed\.post\/([\w.-]+)$/.exec(uri);
      const record = object(row.record);
      return {
        id: uri,
        url: match
          ? `https://bsky.app/profile/${match[1]}/post/${match[2]}`
          : "",
        text: str(record.text),
        published: parseDate(record.createdAt),
      };
    }
    if (kind === "x")
      return {
        id,
        url: /^\d+$/.test(id) ? "https://x.com/i/status/" + id : "",
        text: str(row.text),
        published: parseDate(row.created_at),
      };
    // JSON Feed and partner load boards with explicit shipment fields.
    const route =
      str(row.origin) && str(row.destination)
        ? `مبدا: ${str(row.origin)}\nمقصد: ${str(row.destination)}`
        : "";
    const closed = /^(closed|cancelled|canceled|booked|expired)$/i.test(
      str(row.status),
    );
    return {
      id,
      url: str(row.url) || str(row.external_url),
      text: [
        closed ? "لغو شد" : "",
        str(row.title),
        str(row.content_text) || str(row.text) || plain(str(row.content_html)),
        route,
        str(row.cargo),
        str(row.vehicle),
        str(row.weight),
        typeof row.weight_tons === "number" || str(row.weight_tons)
          ? String(row.weight_tons) + " تن"
          : "",
        str(row.phone),
      ]
        .filter(Boolean)
        .join("\n"),
      published: parseDate(
        row.date_published ?? row.published ?? row.created_at,
      ),
    };
  });
}

export function parseConnector(
  source: Connector,
  body: string,
  now = Date.now(),
) {
  const posts =
    source.kind === "jsonld"
      ? demands(body)
      : source.kind === "rss"
        ? parseXml(body)
        : source.kind === "html" && source.selectors
          ? parseHtml(body, source.selectors)
          : parseJson(body, source.kind);
  if (!posts)
    throw new ConnectorError("دادهٔ ساخت‌یافتهٔ قابل خواندن در صفحه پیدا نشد.");
  const entries = [];
  for (const post of posts) {
    const published = post.published;
    if (!published || published > now + 60000 || published <= now - 31 * day)
      continue;
    const text = post.text.replace(/\0/g, "").trim().slice(0, 6000);
    const updateOnly = Boolean(
      ((post.id && (source.kind === "json" || source.kind === "csv")) ||
        (source.kind === "jsonld" && post.url)) &&
      source.id.startsWith("feed:") &&
      /^لغو شد/.test(text),
    );
    if (
      (!post.url && !updateOnly) ||
      (!updateOnly && source.kind !== "wp-tenders" && !isFreightRelevant(text))
    )
      continue;
    let url: string;
    try {
      const resolved = new URL(post.url || "/", source.url);
      url = normalizeUrl(resolved.href);
      // Board links can address distinct listings on the same page.
      if (url && (source.kind === "html" || source.kind === "jsonld"))
        url += resolved.hash;
    } catch {
      continue;
    }
    if (!url) continue;
    entries.push({
      id: source.id + ":" + hash(post.id || url),
      source: source.id,
      ...(post.sourceExpiry ? { sourceExpiry: post.sourceExpiry } : {}),
      ...(updateOnly ? { updateOnly: true, reuseUrl: !post.url } : {}),
      text,
      published,
      url,
    });
  }
  return entries;
}

export async function fetchConnector(source: Connector) {
  return (await pollConnector(source)).rows;
}
export async function pollConnector(
  source: Connector,
  cache?: Validators | null,
) {
  const key = hash(JSON.stringify(source));
  const headers: Record<string, string> = { "User-Agent": "KashfBar/1.0" };
  if (cache?.key === key) {
    if (cache.etag) headers["If-None-Match"] = cache.etag;
    if (cache.modified) headers["If-Modified-Since"] = cache.modified;
  }
  if (source.kind === "x") {
    const token = process.env.X_BEARER_TOKEN?.trim();
    if (!token) throw new ConnectorError("کلید جست‌وجوی ایکس تنظیم نشده است.");
    headers.Authorization = "Bearer " + token;
  }
  const response = await fetch(source.url, {
    redirect: "error",
    headers,
    signal: AbortSignal.timeout(9000),
  });
  if (response.status === 304 && cache?.key === key)
    return { rows: [], validators: cache, unchanged: true };
  if (!response.ok || !response.body)
    throw new ConnectorError(
      `دریافت منبع ناموفق بود (HTTP ${response.status})`,
      retryTime(response.headers.get("retry-after")),
    );
  const body = await boundedText(response);
  const validators = {
    key,
    etag: response.headers.get("etag"),
    modified: response.headers.get("last-modified"),
  };
  return { rows: parseConnector(source, body), validators, unchanged: false };
}
