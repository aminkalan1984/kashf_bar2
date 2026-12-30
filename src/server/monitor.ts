import { retryTime, boundedText, type Validators } from "./transport";
import { and, asc, desc, eq, inArray, lte, or, sql } from "drizzle-orm";
import { enqueue, claim, finish, pilot } from "./queue";
import { jobs } from "../../db/schema";
import { load } from "cheerio";
import { db } from "../../db/index";
import {
  channelPosts,
  events,
  messages,
  sources,
  telegramPosts,
} from "../../db/schema";
import { day, hour, type RecordItem, type Source } from "../lib/freight";
import { catalog, channelInfo } from "./channels";
import { messengerCatalog } from "./messenger-channels";
import {
  connectors,
  connectorMetadata,
  ConnectorError,
  pollConnector,
} from "./connectors";
import { classifyRules } from "./classifier";
import { detectSpam } from "./spam";
export { detectSpam, isBotUsername, spamScore } from "./spam";
export { discoverChannels, discoverFromPosts } from "./discovery";
import { detectLanguage } from "./ai";
import {
  analyze,
  consolidate,
  hash,
  rulesVersion,
  qualifyRecord,
} from "./detection";
import { analyzeBatch, type EngineResult } from "./engine";
import {
  fetchBale,
  fetchEitaaPage,
  fetchRubika,
  MessengerError,
  type ChannelPost,
  type MessengerPlatform,
} from "./messengers";
import {
  fetchRubikaAccountPosts,
  fetchRubikaBotPosts,
  rubikaConfig,
} from "./rubika";
import {
  noPreviewReason,
  parsePreview,
  type PreviewInfo,
  type TelegramPost,
} from "./telegram";
import {
  buildEntries,
  platformQueries,
  searchProvider,
  webIntelInfo,
  webProviderLabel,
  webSources,
  type WebProvider,
  type WebSearchResult,
} from "./webintel";
import {
  tenderCatalog,
  extractTenderItems,
  isFreightTender,
  fetchTenderPage,
  buildTenderEntries,
  type TenderItem,
} from "./tenders";

const feeds: Record<string, string> = {
  mehr: "https://www.mehrnews.com/rss/tp/25",
  times: "https://www.tehrantimes.com/rss/tp/697",
};
export const telegramChannel = /^tg:[a-z0-9_]{5,32}$/;
export const channelId =
  /^(?:tg:[a-z0-9_]{5,32}|(?:bale|eitaa|rubika):[A-Za-z0-9_]{3,32})$/;
export const platformLabels: Record<string, string> = {
  tg: "تلگرام",
  bale: "بله",
  eitaa: "ایتا",
  rubika: "روبیکا",
};
export function channelPlatform(id: string) {
  const index = id.indexOf(":");
  return index > 0 ? id.slice(0, index) : "";
}
export function channelUsername(id: string) {
  return id.slice(id.indexOf(":") + 1);
}

export function computeReliability(
  source: Source,
  posts: number,
  demand: number,
  spam: number,
): number {
  let score = 50;
  if (posts > 0) score += (demand / posts) * 30;
  score -= (spam / Math.max(posts, 1)) * 20;
  if (source.error) score -= 15;
  if (source.subscribers) {
    score += Math.min(10, Math.log10(source.subscribers + 1) * 2);
  }
  if (posts === 0 && source.checked) score -= 10;
  return Math.max(0, Math.min(100, Math.round(score)));
}
export class InputError extends Error {
  retryAt = 0;
}
export type Entry = Pick<
  RecordItem,
  "source" | "id" | "url" | "published" | "text"
> & {
  publicationEstimated?: boolean;
  sourceExpiry?: number;
  reuseUrl?: boolean;
  updateOnly?: boolean;
};

// Telegram web collector settings, adapted from kashfe_bar/freightmvp/telegram.py for a
// scheduled server job: small page budgets per run, resumable cursors in the sources row.
const RETENTION_DAYS = 31;
const UPDATE_MAX_PAGES = 2;
const BACKFILL_MAX_PAGES = 1;
const PAGE_TIMEOUT_MS = 15000;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 SmartFreightDiscovery/1.0";

type CollectOptions = { latestOnly?: boolean };

let ready: Promise<void> | null = null;
let startupTask: Promise<void> | undefined;
let stopping = false;

export async function stopStartupSync() {
  stopping = true;
  await startupTask;
}

/** Errors that mean the public web preview can never be read. */
export function permanentTelegramError(message: string) {
  return (
    message.includes("گروه است و پیش‌نمایش وب ندارد") ||
    message.includes("پیش‌نمایش وب این کانال بسته است") ||
    message.includes("یوزرنیم پیدا نشد یا صفحهٔ عمومی ندارد") ||
    message.includes("HTTP 404") ||
    message.includes("کانال پیدا نشد")
  );
}

async function setup() {
  const existing = await db.select().from(sources);
  const previous = new Map(existing.map((row) => [row.id, row]));
  const configured = connectors();
  const defaults: (typeof sources.$inferInsert)[] = [
    { id: "mehr", name: "خبرگزاری مهر • اقتصاد", enabled: true },
    { id: "times", name: "تهران تایمز • اقتصاد", enabled: true },
    ...Object.values(webSources),
    ...configured.map((source) => ({
      ...connectorMetadata(source),
      enabled: source.enabled,
    })),
  ];
  const tenderRows = tenderCatalog.map((row) => ({
    id: `tender:${row.id}`,
    name: row.company,
    enabled: row.verified && row.method === "html" && row.access === "public",
    due: 0,
    section: "مناقصه تولیدکنندگان",
    category: row.industry,
    language: "فارسی",
    declaredType: "مناقصه تولیدکننده",
    note: row.notes,
  }));
  const isPersian = (channel: { language: string }) =>
    channel.language.includes("فارسی");
  const isGroup = (channel: { declaredType: string }) =>
    channel.declaredType.includes("گروه");
  const skipNote =
    "گروه، خصوصی یا بدون پیش‌نمایش وب؛ به‌صورت پیش‌فرض غیرفعال است.";
  const noteFor = (note: string, skipped: boolean) =>
    skipped ? (note ? `${note} — ${skipNote}` : skipNote) : note;
  const defaultTelegramEnabled = (channel: {
    language: string;
    declaredType: string;
  }) => isPersian(channel) && !isGroup(channel);
  for (const channel of catalog) {
    const id = `tg:${channel.username}`;
    const skipped =
      isGroup(channel) || permanentTelegramError(previous.get(id)?.error || "");
    defaults.push({
      id,
      name: channel.name,
      enabled: defaultTelegramEnabled(channel) && !skipped,
      section: channel.section,
      category: channel.category,
      language: channel.language,
      declaredType: channel.declaredType,
      note: isPersian(channel) ? noteFor(channel.note, skipped) : channel.note,
    });
  }
  defaults.push(
    ...tenderRows,
    ...messengerCatalog.map((row) => ({ ...row, enabled: true })),
  );
  const missing = defaults.filter((row) => !previous.has(row.id));
  for (let start = 0; start < missing.length; start += 60) {
    await db
      .insert(sources)
      .values(missing.slice(start, start + 60))
      .onConflictDoNothing();
  }
  // Refresh catalogue metadata only. A cold start must preserve operator
  // choices, groups and scheduling cursors, including sources explicitly paused.
  for (const row of defaults) {
    const current = previous.get(row.id);
    if (!current) continue;
    // Upgrade unused built-ins once. Preserve later pauses and custom feeds.
    if (row.defaultsVersion && current.defaultsVersion == null) {
      await db
        .update(sources)
        .set({
          defaultsVersion: row.defaultsVersion,
          enabled: sql`${sources.enabled} OR ${sources.checked} IS NULL`,
        })
        .where(
          and(eq(sources.id, row.id), sql`${sources.defaultsVersion} IS NULL`),
        );
    }
    const metadata = {
      name: row.name,
      section: row.section ?? "",
      category: row.category ?? "",
      language: row.language ?? "",
      declaredType: row.declaredType ?? "",
      note: row.note ?? "",
    };
    if (
      Object.entries(metadata).some(
        ([key, value]) => current[key as keyof typeof metadata] !== value,
      )
    )
      await db.update(sources).set(metadata).where(eq(sources.id, row.id));
  }
  const retired = existing.filter(
    (row) =>
      row.enabled &&
      row.id.startsWith("feed:") &&
      !configured.some((feed) => feed.id === row.id),
  );
  if (retired.length)
    await db
      .update(sources)
      .set({ enabled: false, error: "تنظیمات خوراک در دسترس نیست." })
      .where(
        inArray(
          sources.id,
          retired.map((row) => row.id),
        ),
      );
}

export async function initialize(startup = true) {
  if (!ready) {
    ready = setup().catch((error) => {
      ready = null;
      throw error;
    });
  }
  await ready;
  if (
    startup &&
    !stopping &&
    !startupTask &&
    process.env.KASHF_SKIP_STARTUP_SYNC !== "1"
  ) {
    startupTask = runStartupSync()
      .then((result) => {
        console.log(
          `Startup sync: checked ${result.checked} of ${result.channels} channels, ${result.errors} errors, ${result.count} new or changed posts.`,
        );
      })
      .catch((error) => console.error("Startup sync failed:", error));
  }
}

// Page raw records before grouping. A cancellation can be many pages after its listing.
export async function recordPage(after?: { published: number; id: string }) {
  await initialize();
  const size = 200;
  const list = after
    ? []
    : await db
        .select()
        .from(sources)
        .orderBy(
          desc(sources.enabled),
          desc(sources.checked),
          asc(sources.name),
        );
  const records = await db
    .select()
    .from(messages)
    .where(
      after
        ? sql`(${messages.published},${messages.id}) > (${after.published},${after.id})`
        : undefined,
    )
    .orderBy(asc(messages.published), asc(messages.id))
    .limit(size + 1);
  const last = records[size - 1];
  return {
    now: Date.now(),
    sources: list,
    approved: process.env.KASHF_PILOT_APPROVED === "1",
    records: records.slice(0, size).map(qualifyRecord),
    next:
      records.length > size ? { id: last.id, published: last.published } : null,
  };
}

export async function snapshot(startup = true) {
  await initialize(startup);
  const now = Date.now();
  const [list, records] = await Promise.all([
    db
      .select()
      .from(sources)
      .orderBy(desc(sources.enabled), desc(sources.checked), asc(sources.name)),
    db
      .select()
      .from(messages)
      .orderBy(asc(messages.published), asc(messages.id)),
  ]);
  return {
    now,
    sources: list,
    items: consolidate(records, list, now),
    approved: process.env.KASHF_PILOT_APPROVED === "1",
  };
}

export async function ingest(entries: Entry[], news = false) {
  const now = Date.now();
  const eligible = entries.filter(
    (entry) =>
      entry.text.trim() &&
      entry.published <= now + 60000 &&
      entry.published > now - 31 * day,
  );
  const batch = [
    ...new Map(eligible.map((entry) => [entry.id, entry])).values(),
  ];
  if (!batch.length) return 0;
  const known = await db
    .select({
      id: messages.id,
      text: messages.text,
      url: messages.url,
      published: messages.published,
      expiry: sql<string | null>`${messages.analysis}->>'sourceExpiry'`,
      estimated: sql<
        boolean | null
      >`(${messages.analysis}->>'publicationEstimated')::boolean`,
    })
    .from(messages)
    .where(
      inArray(
        messages.id,
        batch.map((entry) => entry.id),
      ),
    );
  const existing = new Map(known.map((entry) => [entry.id, entry]));
  if (known.length)
    await db
      .update(messages)
      .set({ lastSeen: sql`greatest(${messages.lastSeen},${now})` })
      .where(
        inArray(
          messages.id,
          known.map((row) => row.id),
        ),
      );
  const pendingEntries: Entry[] = [];
  for (const { updateOnly, reuseUrl, ...entry } of batch) {
    const old = existing.get(entry.id);
    if (old && updateOnly && entry.source.startsWith("feed:")) {
      if (reuseUrl) entry.url = old.url;
      if (entry.text === "لغو شد")
        entry.text = old.text.startsWith("لغو شد")
          ? old.text
          : "لغو شد\n" + old.text;
    }
    if (
      (!old && !updateOnly) ||
      (old &&
        (old.text !== entry.text ||
          Number(old.expiry) !== (entry.sourceExpiry ?? 0) ||
          (old.estimated !== false && entry.publicationEstimated === false)))
    )
      pendingEntries.push(entry);
  }
  if (!pendingEntries.length) return 0;
  const engineResults = news
    ? new Map<string, EngineResult>()
    : await analyzeBatch(
        pendingEntries.map((entry) => ({
          id: entry.id,
          text: entry.text,
          publishedAt: entry.published,
        })),
      );
  const changed = pendingEntries.map(
    ({ sourceExpiry, publicationEstimated, ...entry }) => {
      const old = existing.get(entry.id);
      // Re-fetching an undated page cannot extend the opportunity lifetime.
      const published =
        publicationEstimated && old ? old.published : entry.published;
      return {
        ...entry,
        firstSeen: now,
        lastSeen: now,
        published,
        analysis: analyze(
          entry.text,
          published,
          news,
          engineResults.get(entry.id) ?? null,
          {
            source: entry.source,
            url: entry.url,
            sourceExpiry,
            publicationEstimated,
          },
        ),
      };
    },
  );
  const fresh = changed.filter((row) => !existing.has(row.id));
  if (fresh.length)
    await db.insert(messages).values(fresh).onConflictDoNothing();
  for (const entry of changed.filter((row) => existing.has(row.id))) {
    if (existing.get(entry.id)!.text === entry.text) {
      // Date enrichment must not reset an operator's verdict or log a text edit.
      await db
        .update(messages)
        .set({
          published: entry.published,
          url: entry.url,
          analysis: entry.analysis,
        })
        .where(and(eq(messages.id, entry.id), eq(messages.text, entry.text)));
      continue;
    }
    await db.transaction(async (transaction) => {
      const [edited] = await transaction
        .update(messages)
        .set({
          text: entry.text,
          published: entry.published,
          url: entry.url,
          analysis: entry.analysis,
          verdict: null,
          reviewed: null,
          note: "",
        })
        .where(
          and(
            eq(messages.id, entry.id),
            eq(messages.text, existing.get(entry.id)!.text),
          ),
        )
        .returning({ id: messages.id });
      if (!edited) return;
      await transaction.insert(events).values({
        message: entry.id,
        at: now,
        action: "edit",
        detail: existing.get(entry.id)!.text,
      });
    });
  }
  return changed.length;
}

export async function reanalyze(limit = 500) {
  await initialize();
  const [rows, posts] = await Promise.all([
    db.select().from(messages).orderBy(desc(messages.published)),
    db.select().from(telegramPosts),
  ]);
  const pending = rows
    .filter(
      (row) =>
        row.analysis?.rulesVersion !== rulesVersion ||
        (!row.analysis.engine && row.analysis.status !== "signal"),
    )
    .sort(
      (a, b) =>
        Number(a.analysis?.rulesVersion === rulesVersion) -
        Number(b.analysis?.rulesVersion === rulesVersion),
    )
    .slice(0, limit);
  let updated = 0;
  const CHUNK = 40;
  for (let index = 0; index < pending.length; index += CHUNK) {
    const chunk = pending.slice(index, index + CHUNK);
    const engineMap = await analyzeBatch(
      chunk.map((row) => ({
        id: row.id,
        text: row.text,
        publishedAt: row.published,
      })),
    );
    for (const row of chunk) {
      const news =
        row.source === "mehr" ||
        row.source === "times" ||
        row.analysis?.status === "signal";
      const fresh = analyze(
        row.text,
        row.published,
        news,
        engineMap.get(row.id) ?? null,
        {
          source: row.source,
          url: row.url,
          sourceExpiry: row.analysis?.sourceExpiry,
          publicationEstimated: row.analysis?.publicationEstimated,
        },
      );
      // Keep AI enrichment already attached to this record.
      const carried = Object.fromEntries(
        Object.entries(row.analysis ?? {}).filter(([key]) =>
          key.startsWith("ai"),
        ),
      );
      await db
        .update(messages)
        .set({ analysis: { ...fresh, ...carried } })
        .where(and(eq(messages.id, row.id), eq(messages.text, row.text)));
      updated++;
    }
  }
  let postsUpdated = 0;
  for (let index = 0; index < posts.length; index += CHUNK) {
    const chunk = posts.slice(index, index + CHUNK);
    const engineMap = await analyzeBatch(
      chunk.map((post) => ({
        id: post.id,
        text: post.text,
        publishedAt: post.published,
      })),
    );
    for (const post of chunk) {
      const result = engineMap.get(post.id);
      if (!result) continue;
      await db
        .update(telegramPosts)
        .set({ klass: result.label, confidence: result.confidence })
        .where(eq(telegramPosts.id, post.id));
      postsUpdated++;
    }
  }
  const after = await db.select({ analysis: messages.analysis }).from(messages);
  return {
    total: rows.length,
    updated,
    withEngine: after.filter((row) => row.analysis?.engine).length,
    postsUpdated,
  };
}

function headlines(xml: string, source: string) {
  const feed = load(xml, { xml: true });
  const rows: Entry[] = [];
  if (!feed("item").length)
    throw new InputError("ساختار خوراک خبری قابل خواندن نیست.");
  feed("item").each((_, node) => {
    const entry = feed(node);
    const text = load(
      entry.find("title").text() + " — " + entry.find("description").text(),
    )
      .text()
      .trim()
      .slice(0, 1500);
    const url = entry.find("link").text().trim();
    const published = Date.parse(entry.find("pubDate").text());
    if (
      !/^https?:\/\/(?:www\.)?(?:mehrnews|tehrantimes)\.com\//i.test(url) ||
      !Number.isFinite(published)
    )
      return;
    if (
      /صادرات|ترانزیت|بارگیری|حمل.ونقل|حمل و نقل|واردات|گمرک|محموله|بندر|ناوگان|freight|export|import\b|transport|transit|logistics|cargo|shipping/i.test(
        text,
      )
    ) {
      rows.push({ source, text, published, url, id: `${source}:${hash(url)}` });
    }
  });
  return rows;
}

// ------------------------------------------------------------------ Telegram web collector
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchPage(url: string) {
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      headers: {
        "User-Agent": USER_AGENT,
        "Accept-Language": "en-US,en;q=0.8,fa;q=0.6",
        Accept: "text/html,application/xhtml+xml",
      },
    });
  } catch {
    throw new InputError("اتصال به تلگرام برقرار نشد. دوباره تلاش کنید.");
  }
  if (response.status === 429) {
    const retry = response.headers.get("retry-after");
    const error = new InputError(
      "تلگرام محدودیت نرخ اعلام کرد؛ بررسی بعدی به تعویق افتاد.",
    );
    error.retryAt = retryTime(retry);
    throw error;
  }
  if (response.status === 404)
    throw new InputError("کانال پیدا نشد (HTTP 404).");
  if (!response.ok)
    throw new InputError(`دریافت ناموفق (HTTP ${response.status}).`);
  return boundedText(response);
}

type CollectorState = { pages: number; seen: Map<number, TelegramPost> };

async function telegramPage(
  username: string,
  state: CollectorState,
  before: number | null,
) {
  if (state.pages > 0) await sleep(1200 + Math.random() * 600);
  const url =
    `https://t.me/s/${username}` + (before ? `?before=${before}` : "");
  const preview = parsePreview(await fetchPage(url), username);
  state.pages++;
  for (const post of preview.posts) state.seen.set(post.msgId, post);
  return preview;
}

// Keep the high-water mark at the last contiguous page. Newer messages
// can still arrive while the bounded update walk is bridging an older gap.
export async function resumeUpdates(
  source: Source,
  high: number,
  newest: number[],
  before: number | null,
  latestOnly: boolean,
  older: (cursor: number) => Promise<{ before: number | null; ids: number[] }>,
) {
  let gap = source.updateGap ?? null;
  const top = Math.max(high, ...newest);
  if (
    !gap &&
    (!before || before <= high + 1 || newest.some((id) => id <= high + 1))
  )
    return { hi: top, updateGap: null };
  if (!gap && before) gap = { before, top };
  if (!latestOnly && gap) {
    for (let page = 1; page < UPDATE_MAX_PAGES; page++) {
      const next = await older(gap.before);
      if (
        !next.before ||
        next.before <= high + 1 ||
        next.ids.some((id) => id <= high + 1)
      )
        return { hi: gap.top, updateGap: null };
      if (next.before >= gap.before)
        throw new InputError("نشانگر صفحهٔ پیام‌ها پیش نرفت.");
      gap = { ...gap, before: next.before };
    }
  }
  return { hi: high, updateGap: gap };
}

async function collectTelegram(source: Source, options: CollectOptions = {}) {
  const username = source.id.slice(3);
  const state: CollectorState = { pages: 0, seen: new Map() };
  const now = Date.now();
  const cutoff = new Date(now - RETENTION_DAYS * day)
    .toISOString()
    .slice(0, 10);
  let hi = source.hiMark ?? null;
  let lo = source.loMark ?? null;
  let backfillDone = Boolean(source.backfillDone);
  let info: PreviewInfo = {};
  let updateGap = source.updateGap ?? null;
  let stopped = "";

  // First page: channel info + newest posts.
  const first = await telegramPage(username, state, null);
  if (!first) throw new InputError("پاسخ تلگرام خوانده نشد.");
  const reason = noPreviewReason(first);
  if (reason) throw new InputError(reason);
  info = first.info;
  const firstIds = first.posts.map((post) => post.msgId);
  if (hi === null) {
    hi = firstIds.length ? Math.max(...firstIds) : null;
    lo = firstIds.length ? Math.min(...firstIds) : null;
    const newestDate = first.posts.length
      ? first.posts.map((post) => post.date.slice(0, 10)).sort()[0]
      : cutoff;
    backfillDone = !first.posts.length || !lo || lo <= 1 || newestDate < cutoff;
  } else {
    ({ hi, updateGap } = await resumeUpdates(
      source,
      hi,
      firstIds,
      first.before,
      Boolean(options.latestOnly),
      async (cursor) => {
        const result = await telegramPage(username, state, cursor);
        if (noPreviewReason(result))
          throw new InputError("صفحهٔ پیام‌ها دریافت نشد.");
        return {
          before: result.before,
          ids: result.posts.map((post) => post.msgId),
        };
      },
    ));
    // Backfill walk: continue below lo_mark, one page per run, down to the 31-day window.
    if (!options.latestOnly && !backfillDone && lo && lo > 1) {
      for (
        let page = 0;
        page < BACKFILL_MAX_PAGES && !backfillDone && lo && lo > 1;
        page++
      ) {
        if (state.pages > 0) await sleep(1200 + Math.random() * 600);
        const preview = parsePreview(
          await fetchPage(`https://t.me/s/${username}?before=${lo}`),
          username,
        );
        state.pages++;
        const older = preview.posts.filter((post) => post.msgId < lo!);
        for (const post of older) state.seen.set(post.msgId, post);
        if (!older.length) {
          backfillDone = true;
          break;
        }
        const ids = older.map((post) => post.msgId);
        const oldestDate = older
          .map((post) => post.date.slice(0, 10))
          .sort()[0];
        lo = Math.min(lo!, ...ids);
        if (lo <= 1 || (oldestDate && oldestDate < cutoff)) {
          backfillDone = true;
          stopped = "رسیدن به مرز ۳۱ روز";
        }
      }
    }
  }

  // Save every extracted post with its rule-based class and fields, like tg_upsert_posts.
  const fetchedAt = Date.now();
  const saved = [...state.seen.values()]
    .sort((a, b) => a.msgId - b.msgId)
    .map((post) => {
      const classification = classifyRules(post.text);
      const spamResult = detectSpam(post.text);
      const eligible =
        Boolean(post.text.trim()) &&
        post.published <= now + 60000 &&
        post.published > now - RETENTION_DAYS * day &&
        !spamResult.isSpam;
      return {
        id: `${source.id}:${post.msgId}`,
        source: source.id,
        msgId: post.msgId,
        published: post.published,
        date: post.date,
        text: post.text,
        mediaType: post.mediaType,
        media: post.media,
        links: post.links,
        hashtags: post.hashtags,
        views: post.views,
        forwards: post.forwards,
        replies: post.replies,
        author: post.author,
        forwardedFrom: post.forwardedFrom,
        replyTo: post.replyTo,
        edited: post.edited,
        url: post.url,
        klass: classification.klass,
        confidence: classification.confidence,
        fields: classification.fields,
        ingested: eligible,
        fetched: fetchedAt,
        spam: spamResult.isSpam,
        translation: null as string | null,
      };
    });
  // FreightMVP drives classification and field extraction for stored posts.
  const engineMap = await analyzeBatch(
    saved.map((row) => ({
      id: row.id,
      text: row.text,
      publishedAt: row.published,
    })),
  );
  for (const row of saved) {
    const powered = engineMap.get(row.id);
    if (!powered) continue;
    row.klass = powered.label;
    row.confidence = powered.confidence;
  }
  const foreign = !(source.language || "").includes("فارسی");
  if (foreign) {
    for (const row of saved) {
      try {
        const lang = await detectLanguage(row.text);
        row.translation = lang.translation || null;
      } catch {
        row.translation = null;
      }
    }
  }
  for (const row of saved) {
    await db
      .insert(telegramPosts)
      .values(row)
      .onConflictDoUpdate({
        target: telegramPosts.id,
        set: {
          published: row.published,
          date: row.date,
          text: row.text,
          mediaType: row.mediaType,
          media: row.media,
          links: row.links,
          hashtags: row.hashtags,
          views: row.views,
          forwards: row.forwards,
          replies: row.replies,
          author: row.author,
          forwardedFrom: row.forwardedFrom,
          replyTo: row.replyTo,
          edited: row.edited,
          url: row.url,
          klass: row.klass,
          confidence: row.confidence,
          fields: row.fields,
          ingested: row.ingested,
          fetched: row.fetched,
          spam: row.spam,
          translation: row.translation,
        },
      });
  }

  // Reclassify existing messages edited into spam without importing new spam.
  const entries: Entry[] = saved.map((row) => ({
    updateOnly: !row.ingested,
    id: row.id,
    source: source.id,
    url: row.url,
    published: row.published,
    text: row.text,
  }));
  const count = await ingest(entries);
  const [stats] = await db
    .select({
      posts: sql<number>`count(*)::int`,
      demand: sql<number>`(count(*) filter (where ${telegramPosts.klass} like 'DEMAND%'))::int`,
      lastPost: sql<string>`coalesce(max(${telegramPosts.published}), 0)::text`,
      spam: sql<number>`(count(*) filter (where ${telegramPosts.spam} = true))::int`,
    })
    .from(telegramPosts)
    .where(eq(telegramPosts.source, source.id));
  const title =
    source.name.startsWith("@") && info.title ? info.title : source.name;
  const checkpoint = {
    name: title,
    checked: now,
    error: "",
    count: state.seen.size,
    subscribers: info.subscribers ?? source.subscribers ?? null,
    hiMark: hi,
    updateGap,
    loMark: lo,
    backfillDone,
    posts: Number(stats?.posts || 0),
    demand: Number(stats?.demand || 0),
    lastPost: Number(stats?.lastPost || 0) || null,
    spamCount: Number(stats?.spam || 0),
    reliability: computeReliability(
      source,
      Number(stats?.posts || 0),
      Number(stats?.demand || 0),
      Number(stats?.spam || 0),
    ),
    due: updateGap || !backfillDone ? now + 2 * 60000 : now + 15 * 60000,
  };
  void stopped;
  return { checkpoint, count, seen: state.seen.size };
}

function toInputError(error: unknown) {
  return error instanceof MessengerError
    ? Object.assign(new InputError(error.message), { retryAt: error.retryAt })
    : error;
}

async function storeChannelPosts(
  source: Source,
  platform: MessengerPlatform,
  posts: ChannelPost[],
  now: number,
) {
  const fetchedAt = Date.now();
  const rows = [...posts]
    .sort((first, second) => first.published - second.published)
    .map((post) => {
      const spam = detectSpam(post.text).isSpam;
      const eligible =
        Boolean(post.text.trim()) &&
        post.published <= now + 60000 &&
        post.published > now - RETENTION_DAYS * day &&
        !spam;
      return {
        id: `${source.id}:${post.postId}`,
        source: source.id,
        platform,
        postId: post.postId,
        published: post.published,
        date: post.date,
        text: post.text,
        url: post.url,
        mediaType: post.mediaType,
        media: post.media,
        links: post.links,
        hashtags: post.hashtags,
        views: post.views,
        author: post.author,
        edited: post.edited,
        ingested: eligible,
        fetched: fetchedAt,
      };
    });
  const engineMap = await analyzeBatch(
    rows.map((row) => ({
      id: row.id,
      text: row.text,
      publishedAt: row.published,
    })),
  );
  for (const row of rows) {
    const powered = engineMap.get(row.id);
    await db
      .insert(channelPosts)
      .values({
        ...row,
        klass: powered?.label ?? null,
        confidence: powered?.confidence ?? null,
      })
      .onConflictDoUpdate({
        target: channelPosts.id,
        set: {
          published: row.published,
          date: row.date,
          text: row.text,
          url: row.url,
          mediaType: row.mediaType,
          media: row.media,
          links: row.links,
          hashtags: row.hashtags,
          views: row.views,
          author: row.author,
          edited: row.edited,
          klass: powered?.label ?? null,
          confidence: powered?.confidence ?? null,
          ingested: row.ingested,
          fetched: row.fetched,
        },
      });
  }
  const entries: Entry[] = rows.map((row) => ({
    updateOnly: !row.ingested,
    id: row.id,
    source: source.id,
    url: row.url,
    published: row.published,
    text: row.text,
  }));
  const count = await ingest(entries);
  const [stats] = await db
    .select({
      posts: sql<number>`count(*)::int`,
      demand: sql<number>`(count(*) filter (where ${channelPosts.klass} like 'DEMAND%'))::int`,
      lastPost: sql<string>`coalesce(max(${channelPosts.published}), 0)::text`,
    })
    .from(channelPosts)
    .where(eq(channelPosts.source, source.id));
  return {
    count,
    stats: {
      posts: Number(stats?.posts || 0),
      demand: Number(stats?.demand || 0),
      lastPost: Number(stats?.lastPost || 0) || null,
    },
  };
}

async function collectBale(source: Source) {
  const username = channelUsername(source.id);
  const now = Date.now();
  let data;
  try {
    data = await fetchBale(username);
  } catch (error) {
    throw toInputError(error);
  }
  if (!data.profile && !data.posts.length)
    throw new InputError("کانال بله با این نشانی پیدا نشد.");
  const stored = await storeChannelPosts(source, "bale", data.posts, now);
  const profile = data.profile;
  const title = profile?.title || data.page.title || source.name;
  const checkpoint = {
    name: title,
    checked: now,
    error: "",
    count: data.posts.length,
    subscribers: profile?.subscribers ?? source.subscribers ?? null,
    hiMark: data.posts.length
      ? Math.max(...data.posts.map((post) => post.published))
      : (source.hiMark ?? null),
    loMark: data.posts.length
      ? Math.min(...data.posts.map((post) => post.published))
      : (source.loMark ?? null),
    backfillDone: true,
    section: source.section || "بله",
    category: source.category || "کانال بله",
    declaredType: source.declaredType || "کانال",
    note: source.note || (profile?.description || "").slice(0, 200),
    posts: stored.stats.posts,
    demand: stored.stats.demand,
    lastPost: stored.stats.lastPost,
    spamCount: 0,
    reliability: computeReliability(
      source,
      stored.stats.posts,
      stored.stats.demand,
      0,
    ),
    due: now + 15 * 60000,
  };
  return { checkpoint, count: stored.count, seen: data.posts.length };
}

async function collectEitaa(source: Source, options: CollectOptions = {}) {
  const username = channelUsername(source.id);
  const now = Date.now();
  const cutoff = new Date(now - RETENTION_DAYS * day)
    .toISOString()
    .slice(0, 10);
  let hi = source.hiMark ?? null;
  let lo = source.loMark ?? null;
  let backfillDone = Boolean(source.backfillDone);
  let updateGap = source.updateGap ?? null;
  let title = "";
  let subscribers = source.subscribers ?? null;
  let description = "";
  const seen = new Map<string, ChannelPost>();
  let pages = 0;
  const load = async (before?: number | null) => {
    if (pages > 0) await sleep(1200 + Math.random() * 600);
    pages++;
    const page = await fetchEitaaPage(username, before);
    for (const post of page.posts) seen.set(post.postId, post);
    if (page.title) title = page.title;
    if (page.subscribers != null) subscribers = page.subscribers;
    if (page.description) description = page.description;
    return page;
  };
  let first;
  try {
    first = await load(null);
  } catch (error) {
    throw toInputError(error);
  }
  if (!first.title && !first.posts.length)
    throw new InputError("کانال ایتا با این نشانی پیدا نشد.");
  if (!first.posts.length)
    throw new InputError(
      "پست عمومی در دسترس نیست؛ این نشانی گروه، کانال خصوصی یا بدون پیش‌نمایش وب است.",
    );
  const idsOf = (list: ChannelPost[]) =>
    list.map((post) => Number(post.postId)).filter((id) => Number.isFinite(id));
  const firstIds = idsOf(first.posts);
  if (hi === null) {
    hi = first.hi ?? null;
    lo = first.lo ?? null;
    const newestDate = first.posts
      .map((post) => post.date.slice(0, 10))
      .sort()[0];
    backfillDone = !lo || lo <= 1 || Boolean(newestDate && newestDate < cutoff);
  } else {
    ({ hi, updateGap } = await resumeUpdates(
      source,
      hi,
      firstIds,
      first.before,
      Boolean(options.latestOnly),
      async (cursor) => {
        const result = await load(cursor);
        return { before: result.before, ids: idsOf(result.posts) };
      },
    ));
    if (lo === null) lo = first.lo ?? null;
    if (!options.latestOnly && !backfillDone && lo && lo > 1) {
      for (let page = 0; page < BACKFILL_MAX_PAGES && !backfillDone; page++) {
        let older;
        try {
          older = await load(lo);
        } catch {
          break;
        }
        const old = older.posts.filter((post) => Number(post.postId) < lo!);
        if (!old.length) {
          backfillDone = true;
          break;
        }
        const ids = idsOf(old);
        lo = Math.min(lo, ...ids);
        const oldestDate = old.map((post) => post.date.slice(0, 10)).sort()[0];
        if (lo <= 1 || (oldestDate && oldestDate < cutoff)) backfillDone = true;
      }
    }
  }
  const posts = [...seen.values()];
  const stored = await storeChannelPosts(source, "eitaa", posts, now);
  const checkpoint = {
    name: title || source.name,
    checked: now,
    error: "",
    count: posts.length,
    subscribers,
    hiMark: hi,
    updateGap,
    loMark: lo,
    backfillDone,
    section: source.section || "ایتا",
    category: source.category || "کانال ایتا",
    declaredType: source.declaredType || "کانال",
    note: source.note || description.slice(0, 200),
    posts: stored.stats.posts,
    demand: stored.stats.demand,
    lastPost: stored.stats.lastPost,
    spamCount: 0,
    reliability: computeReliability(
      source,
      stored.stats.posts,
      stored.stats.demand,
      0,
    ),
    due: updateGap || !backfillDone ? now + 2 * 60000 : now + 15 * 60000,
  };
  return { checkpoint, count: stored.count, seen: posts.length };
}

async function collectRubika(source: Source) {
  const username = channelUsername(source.id);
  const now = Date.now();
  const config = rubikaConfig();
  if (config.mode === "error") throw new InputError(config.message);
  if (config.mode === "none") {
    let data;
    try {
      data = await fetchRubika(username);
    } catch (error) {
      throw toInputError(error);
    }
    const profile = data.profile!;
    const [stats] = await db
      .select({
        posts: sql<number>`count(*)::int`,
        demand: sql<number>`(count(*) filter (where ${channelPosts.klass} like 'DEMAND%'))::int`,
        lastPost: sql<string>`coalesce(max(${channelPosts.published}), 0)::text`,
      })
      .from(channelPosts)
      .where(eq(channelPosts.source, source.id));
    const posts = Number(stats?.posts || 0);
    const demand = Number(stats?.demand || 0);
    const lastPost = Number(stats?.lastPost || 0) || null;
    // Without a bot token or account session Rubika only gives the public
    // profile. Keep the source healthy and refresh its metadata instead of
    // recording the same access error forever.
    const checkpoint = {
      name: profile.title,
      subscribers: profile.subscribers ?? source.subscribers ?? null,
      section: source.section || "روبیکا",
      category: source.category || "کانال روبیکا",
      declaredType: source.declaredType || "کانال",
      note: (profile.description || source.note || "").slice(0, 200),
      checked: now,
      error: "",
      count: 0,
      backfillDone: true,
      posts,
      demand,
      lastPost,
      reliability: computeReliability(
        { ...source, error: "" },
        posts,
        demand,
        0,
      ),
      due: now + 15 * 60000,
    };
    return { checkpoint, count: 0, seen: 0 };
  }
  let profile = null;
  try {
    const data = await fetchRubika(username);
    profile = data.profile;
  } catch (error) {
    if (!(error instanceof MessengerError)) throw error;
  }
  let posts: ChannelPost[] = [];
  try {
    posts =
      config.mode === "bot"
        ? await fetchRubikaBotPosts(username)
        : await fetchRubikaAccountPosts(username);
  } catch (error) {
    throw toInputError(error);
  }
  if (!profile && !posts.length) {
    try {
      await fetchRubika(username);
    } catch (error) {
      throw toInputError(error);
    }
    throw new InputError(
      "کانال روبیکا با این نشانی پیدا نشد یا صفحهٔ عمومی ندارد.",
    );
  }
  const stored = await storeChannelPosts(source, "rubika", posts, now);
  const checkpoint = {
    name: profile?.title || source.name,
    subscribers: profile?.subscribers ?? source.subscribers ?? null,
    section: source.section || "روبیکا",
    category: source.category || "کانال روبیکا",
    declaredType: source.declaredType || "کانال",
    note: (profile?.description || source.note || "").slice(0, 200),
    checked: now,
    error: "",
    count: posts.length,
    hiMark: posts.length
      ? Math.max(...posts.map((post) => post.published))
      : (source.hiMark ?? null),
    loMark: posts.length
      ? Math.min(...posts.map((post) => post.published))
      : (source.loMark ?? null),
    backfillDone: true,
    posts: stored.stats.posts,
    demand: stored.stats.demand,
    lastPost: stored.stats.lastPost,
    spamCount: 0,
    reliability: computeReliability(
      { ...source, error: "" },
      stored.stats.posts,
      stored.stats.demand,
      0,
    ),
    due: now + 15 * 60000,
  };
  return { checkpoint, count: stored.count, seen: posts.length };
}

async function collectWeb(source: Source, provider: WebProvider) {
  const info = webIntelInfo();
  if (!info[provider].configured)
    throw new InputError(
      `کلید ${webProviderLabel(provider)} در تنظیمات پروژه ثبت نشده است.`,
    );
  const results: WebSearchResult[] = [];
  const errors: string[] = [];
  const start = source.hiMark ?? 0;
  const queries = Array.from(
    { length: 3 },
    (_, index) => platformQueries[(start + index) % platformQueries.length],
  );
  for (const query of queries) {
    try {
      results.push(...(await searchProvider(provider, query, 6)));
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "جستجو ناموفق بود.");
      if (/کلید|ثبت نشده|رد شد|اعتبار /.test(errors[0])) break;
    }
  }
  if (!results.length && errors.length) throw new InputError(errors[0]);
  const { entries } = buildEntries(source.id, results);
  const count = await ingest(entries);
  return {
    count,
    seen: results.length,
    hiMark: (start + queries.length) % platformQueries.length,
  };
}

async function collectTender(source: Source) {
  const configSource = tenderCatalog.find(
    (item) => `tender:${item.id}` === source.id,
  );
  if (!configSource) throw new InputError("منبع مناقصه ناشناخته است.");
  const urls = [configSource.url, ...configSource.urlsExtra];
  let readable = false;
  const chosen: TenderItem[] = [];
  for (const url of urls) {
    try {
      const html = await fetchTenderPage(url);
      const items = extractTenderItems(html, configSource, url);
      readable ||= items.length > 0;
      chosen.push(...items.filter(isFreightTender));
      if (chosen.length) break;
    } catch {
      // An alternate URL may still serve the notice list.
    }
  }
  if (!readable)
    throw new InputError("فهرست مناقصه قابل دریافت یا خواندن نیست.");
  const entries = buildTenderEntries(source.id, chosen, configSource.url);
  return { count: await ingest(entries), seen: chosen.length };
}

async function collect(
  source: Source,
  options: CollectOptions = {},
  cache?: Validators | null,
): Promise<{
  count: number;
  seen: number;
  validators?: Validators;
  checkpoint?: Partial<typeof sources.$inferInsert>;
  hiMark?: number;
}> {
  if (telegramChannel.test(source.id)) return collectTelegram(source, options);
  const platform = channelPlatform(source.id);
  if (platform === "bale") return collectBale(source);
  if (platform === "eitaa") return collectEitaa(source, options);
  if (platform === "rubika") return collectRubika(source);
  if (source.id === "web:tavily") return collectWeb(source, "tavily");
  if (source.id === "web:firecrawl") return collectWeb(source, "firecrawl");
  if (source.id.startsWith("tender:")) return collectTender(source);
  if (platform === "feed" || platform === "social") {
    const config = connectors().find((row) => row.id === source.id);
    if (!config) throw new InputError("تنظیمات منبع در دسترس نیست.");
    const { rows, validators, unchanged } = await pollConnector(config, cache);
    return {
      count: await ingest(rows),
      seen: unchanged ? source.count : rows.length,
      validators,
    };
  }
  const url = feeds[source.id];
  if (!url) throw new InputError("منبع ناشناخته است.");
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(8500),
    headers: { "User-Agent": "KashfBar/1.0" },
  });
  if (!response.ok)
    throw new InputError(`دریافت ناموفق (HTTP ${response.status})`);
  const body = await boundedText(response);
  const rows = headlines(body, source.id);
  const count = await ingest(rows, true);
  return { count, seen: rows.length };
}

async function runCollect(ids: string[], manual = false) {
  if (manual) await enqueue(ids, true);
  const totals = { checked: 0, errors: 0, count: 0 };
  for (const id of ids) {
    const lease = await claim(id);
    if (!lease) continue;
    totals.checked++;
    try {
      const result = await collect(lease.source, {}, lease.validators);
      const now = Date.now();
      const interval =
        id.startsWith("tender:") || lease.source.category === "WP-TENDERS"
          ? 12 * hour
          : /^(feed|social):/.test(id)
            ? 15 * 60000
            : 45 * 60000;
      const patch = result.checkpoint ?? {
        checked: now,
        error: "",
        count: result.seen,
        hiMark:
          "hiMark" in result && typeof result.hiMark === "number"
            ? result.hiMark
            : undefined,
        due: now + interval,
      };
      await finish(lease, result.count, "", false, 0, patch, result.validators);
      totals.count += result.count;
    } catch (failure) {
      const known =
        failure instanceof InputError ||
        failure instanceof ConnectorError ||
        failure instanceof MessengerError;
      const error = known
        ? failure.message
        : "دریافت یا پردازش منبع ناموفق بود. دوباره تلاش کنید.";
      await finish(
        lease,
        0,
        error,
        channelId.test(id) && permanentTelegramError(error),
        known ? failure.retryAt : 0,
      );
      totals.errors++;
    }
  }
  return totals;
}

export async function schedule() {
  await initialize(false);
  const due = await db
    .select({ id: sources.id })
    .from(sources)
    .where(and(eq(sources.enabled, true), lte(sources.due, Date.now())));
  await enqueue(due.map((row) => row.id));
}

export async function work() {
  const policies = pilot();
  const waiting = await db
    .select({ id: jobs.source })
    .from(jobs)
    .innerJoin(sources, eq(jobs.source, sources.id))
    .where(
      and(
        eq(sources.enabled, true),
        inArray(jobs.state, ["queued", "retry", "running"]),
        lte(jobs.available, Date.now()),
      ),
    )
    .orderBy(asc(jobs.available), asc(sources.due), asc(jobs.source));
  const ids = waiting
    .map((row) => row.id)
    .filter((id) => !policies || policies.has(id));
  const bale = ids.filter((id) => id.startsWith("bale:")).slice(0, 16);
  const batches = [
    runCollect(ids.filter((id) => !id.startsWith("bale:")).slice(0, 5)),
  ];
  for (let index = 0; index < bale.length; index += 4)
    batches.push(runCollect(bale.slice(index, index + 4)));
  const totals = { checked: 0, errors: 0, count: 0 };
  for (const result of await Promise.all(batches)) {
    totals.checked += result.checked;
    totals.errors += result.errors;
    totals.count += result.count;
  }
  return totals;
}

export async function synchronize(id?: string, scheduled = false) {
  if (scheduled && !id) {
    await schedule();
    return work();
  }
  await initialize(!scheduled);
  const list = await db
    .select()
    .from(sources)
    .where(
      and(
        eq(sources.enabled, true),
        id ? eq(sources.id, id) : undefined,
        or(lte(sources.checked, Date.now() - 60000), eq(sources.due, 0)),
      ),
    )
    .orderBy(asc(sources.due))
    .limit(5);
  return runCollect(
    list.map((row) => row.id),
    true,
  );
}

type StartupSyncResult = {
  channels: number;
  checked: number;
  errors: number;
  count: number;
};

async function startupCollect(
  source: Source,
  platform: "tg" | "bale" | "eitaa" | "rubika",
): Promise<{
  count: number;
  error: string;
  retryAt?: number;
  checkpoint?: Partial<typeof sources.$inferInsert>;
}> {
  const attempt = async () => {
    try {
      const result = await collect(source, { latestOnly: true });
      return {
        count: result.count,
        error: "",
        checkpoint: result.checkpoint,
        retryAt: 0,
      };
    } catch (failure) {
      return {
        count: 0,
        retryAt: failure instanceof InputError ? failure.retryAt : 0,
        error:
          failure instanceof InputError || failure instanceof ConnectorError
            ? failure.message
            : "دریافت یا پردازش منبع ناموفق بود. دوباره تلاش کنید.",
      };
    }
  };
  let result = await attempt();
  if (
    result.error &&
    !pilot() &&
    result.retryAt <= Date.now() + (platform === "eitaa" ? 10000 : 4500) &&
    /429|محدودیت نرخ|اتصال به تلگرام برقرار نشد/.test(result.error)
  ) {
    await sleep(platform === "eitaa" ? 10000 : 4500);
    result = await attempt();
  }
  return result;
}

// Extract the latest posts of every enabled Persian Telegram channel and every
// Bale/Eitaa channel once per platform start. Runs in the background so the
// dashboard opens immediately with the saved posts, then picks up new ones.
export async function runStartupSync(): Promise<StartupSyncResult> {
  const rows = await db.select().from(sources).where(eq(sources.enabled, true));
  const rubika = rubikaConfig().mode !== "none";
  const candidates = rows.filter((source) => {
    if (telegramChannel.test(source.id)) {
      const language =
        source.language ||
        channelInfo(channelUsername(source.id))?.language ||
        "";
      return language.includes("فارسی");
    }
    if (source.id.startsWith("rubika:")) return rubika;
    return source.id.startsWith("bale:") || source.id.startsWith("eitaa:");
  });
  await enqueue(candidates.map((row) => row.id));
  const groups: Record<"tg" | "bale" | "eitaa" | "rubika", typeof candidates> =
    {
      tg: [],
      bale: [],
      eitaa: [],
      rubika: [],
    };
  for (const source of candidates) {
    const platform = channelPlatform(source.id);
    if (
      platform === "tg" ||
      platform === "bale" ||
      platform === "eitaa" ||
      platform === "rubika"
    )
      groups[platform].push(source);
  }
  const totals: StartupSyncResult = {
    channels: candidates.length,
    checked: 0,
    errors: 0,
    count: 0,
  };
  async function runGroup(
    list: typeof candidates,
    concurrency: number,
    gapMs: number,
  ) {
    let next = 0;
    async function worker() {
      while (!stopping && next < list.length) {
        const source = list[next++];
        if (!source) break;
        const lease = await claim(source.id);
        if (!lease) continue;
        const result = await startupCollect(
          lease.source,
          channelPlatform(source.id) as "tg" | "bale" | "eitaa" | "rubika",
        );
        await finish(
          lease,
          result.count,
          result.error,
          permanentTelegramError(result.error),
          result.retryAt,
          result.checkpoint,
        );
        totals.checked += 1;
        if (result.error) totals.errors += 1;
        totals.count += result.count;
        if (next < list.length) await sleep(gapMs);
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(concurrency, list.length) }, worker),
    );
  }
  await Promise.all([
    runGroup(groups.tg, 3, 400),
    runGroup(groups.bale, 4, 350),
    runGroup(groups.eitaa, 1, 3200),
    runGroup(groups.rubika, 1, 1000),
  ]);
  return totals;
}

// Explicit bulk update from the sources page: run up to five enabled sources,
// oldest scheduled first, without waiting for the one-minute gate.
export async function synchronizeMany(ids: string[]) {
  await initialize();
  const policies = pilot();
  const unique = [...new Set(ids)]
    .filter((id) => !policies || policies.has(id))
    .slice(0, 300);
  if (!unique.length) return { checked: 0, errors: 0, count: 0 };
  const list = await db
    .select()
    .from(sources)
    .where(and(eq(sources.enabled, true), inArray(sources.id, unique)))
    .orderBy(asc(sources.due))
    .limit(5);
  return runCollect(
    list.map((row) => row.id),
    true,
  );
}
