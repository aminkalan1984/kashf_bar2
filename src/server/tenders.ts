import { boundedText } from "./transport";
import { load } from "cheerio";
import config from "../../data/producers-tenders-config.json";
import { toGregorian } from "jalaali-js";

export type TenderSelectorSpec =
  | string
  | {
      selector?: string | null;
      attr?: string | null;
      regex?: string | null;
      fallback?: boolean;
    }
  | null;

export type TenderSourceConfig = {
  id: string;
  industry: string;
  company: string;
  url: string;
  type: string;
  method: string;
  access: string;
  probeStatus: number | null;
  verified: boolean;
  selectors: {
    list_container: string | null;
    item: string | null;
    title: TenderSelectorSpec;
    link: TenderSelectorSpec;
    date: TenderSelectorSpec;
    pdf: TenderSelectorSpec;
    pagination: string | null;
  };
  urlsExtra: string[];
  notes: string;
};

export type TenderItem = {
  title: string;
  url: string;
  text: string;
  published: number | null;
  pdfUrl: string | null;
};

const defaults = config.defaults;
export const tenderKeywordsInclude: string[] = defaults.keywords_include;
export const tenderKeywordsExclude: string[] = defaults.keywords_exclude;
export const tenderDatePattern = new RegExp(defaults.date_pattern);

export const tenderCatalog: TenderSourceConfig[] = config.sources.map(
  (source) => ({
    id: source.id,
    industry: source.industry,
    company: source.company,
    url: source.url,
    type: source.type,
    method: source.method,
    access: source.access,
    probeStatus: source.probe_status,
    verified: source.verified,
    selectors: {
      list_container: source.selectors.list_container,
      item: source.selectors.item,
      title: source.selectors.title as TenderSelectorSpec,
      link: source.selectors.link as TenderSelectorSpec,
      date: source.selectors.date as TenderSelectorSpec,
      pdf: source.selectors.pdf as TenderSelectorSpec,
      pagination: source.selectors.pagination,
    },
    urlsExtra: source.urls_extra ?? [],
    notes: source.notes,
  }),
);

const USER_AGENT = defaults.user_agent;
const TIMEOUT_MS = defaults.timeout_seconds * 1000;

function clean(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function toAbsolute(raw: string, base: string) {
  const value = raw.trim();
  if (!value) return "";
  try {
    const url = new URL(value, base);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password
      ? url.href
      : "";
  } catch {
    return "";
  }
}

function persianToAsciiDigits(value: string) {
  return value
    .replace(/[۰-۹]/g, (char) =>
      String.fromCharCode(char.charCodeAt(0) - 0x06f0 + 0x0030),
    )
    .replace(/[٠-٩]/g, (char) =>
      String.fromCharCode(char.charCodeAt(0) - 0x0660 + 0x0030),
    );
}

function parseDateText(value: string): number | null {
  const normalized = persianToAsciiDigits(value);
  const match = normalized.match(
    /(\d{4})\s*[\/\-]\s*(\d{1,2})\s*[\/\-]\s*(\d{1,2})/,
  );
  if (!match) return null;
  let year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!Number.isFinite(year) || month < 1 || month > 12 || day < 1 || day > 31)
    return null;
  if (year >= 1200 && year <= 1600) {
    try {
      const gregorian = toGregorian(year, month, day);
      year = gregorian.gy;
      const date = new Date(
        `${gregorian.gy}-${String(gregorian.gm).padStart(2, "0")}-${String(gregorian.gd).padStart(2, "0")}T00:00:00+03:30`,
      );
      return Number.isFinite(date.getTime()) ? date.getTime() : null;
    } catch {
      return null;
    }
  }
  const date = new Date(
    `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T00:00:00+03:30`,
  );
  return Number.isFinite(date.getTime()) ? date.getTime() : null;
}

function selectorText(
  $root: ReturnType<typeof load>,
  spec: TenderSelectorSpec,
  item: any,
  scopeText: string,
) {
  if (!spec) return "";
  if (typeof spec === "string") {
    const found = item.find(spec).first();
    if (found.length) return clean(found.text());
    const direct = $root(item).find(spec).first();
    return direct.length ? clean(direct.text()) : "";
  }
  const selector = spec.selector || "";
  const base = selector
    ? item.find(selector).first().length
      ? item.find(selector).first()
      : $root(item).find(selector).first()
    : item;
  const attr = (spec.attr || "text").trim();
  let value = "";
  if (attr === "text") value = clean(base.text());
  else if (attr === "href") value = String(base.attr("href") || "").trim();
  else if (attr === "href_slug") {
    const href = String(base.attr("href") || "").trim();
    const slug = href.split("/").filter(Boolean).pop() || "";
    value = clean(decodeURIComponent(slug).replace(/[-_]+/g, " "));
  } else value = String(base.attr(attr) || "").trim();
  if (spec.regex) {
    const regex = new RegExp(spec.regex);
    const haystack = attr === "text" ? value || scopeText : scopeText;
    const match = haystack.match(regex);
    if (match) value = clean(match[1] || match[0]);
  }
  return value;
}

function selectorHref(
  $root: ReturnType<typeof load>,
  spec: TenderSelectorSpec,
  item: any,
) {
  if (!spec) return "";
  if (typeof spec === "string") {
    const found = item.find(spec).first();
    return String(found.attr("href") || "").trim();
  }
  const selector = spec.selector || "";
  const base = selector
    ? item.find(selector).first().length
      ? item.find(selector).first()
      : $root(item).find(selector).first()
    : item;
  const attr = (spec.attr || "href").trim();
  if (attr === "href" || attr === "text")
    return String(base.attr("href") || "").trim();
  return String(base.attr(attr) || "").trim();
}

export function extractTenderItems(
  html: string,
  source: TenderSourceConfig,
  pageUrl: string,
): TenderItem[] {
  const $ = load(html);
  const selectors = source.selectors;
  const containerSelector = selectors.list_container;
  const container = containerSelector ? $(containerSelector).first() : $.root();
  const itemSelector = selectors.item;
  const itemElements = itemSelector
    ? container.find(itemSelector)
    : container.children();
  const items: TenderItem[] = [];
  const seen = new Set<string>();

  itemElements.each((_, element) => {
    const item = $(element);
    const scopeText = clean(item.text());
    const title = selectorText($, selectors.title, item, scopeText);
    const href = selectorHref($, selectors.link, item);
    const url = toAbsolute(href, pageUrl) || pageUrl;
    const dateText = selectorText($, selectors.date, item, scopeText);
    const published = dateText
      ? parseDateText(dateText)
      : parseDateText(scopeText);
    const pdfHref = selectorHref($, selectors.pdf, item);
    const pdfUrl = pdfHref ? toAbsolute(pdfHref, pageUrl) : null;
    const text = clean(
      `${source.company} — ${title || scopeText.slice(0, 160)}`,
    );
    const key = `${title}|${url}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!title && url === pageUrl && !scopeText) return;
    items.push({
      title: title || scopeText.slice(0, 160),
      url,
      text,
      published,
      pdfUrl,
    });
  });

  return items.slice(0, 200);
}

export function isFreightTender(item: TenderItem) {
  const text = `${item.title} ${item.text}`.toLowerCase();
  if (
    tenderKeywordsExclude.some((keyword) =>
      text.includes(keyword.toLowerCase()),
    )
  )
    return false;
  return tenderKeywordsInclude.some((keyword) =>
    text.includes(keyword.toLowerCase()),
  );
}

function fetchHeaders() {
  return {
    "User-Agent": USER_AGENT,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "fa,fa-IR;q=0.9,en-US;q=0.8,en;q=0.7",
  };
}

async function fetchPage(url: string) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: fetchHeaders(),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return boundedText(response, 3000000);
}

export async function fetchTenderPage(url: string) {
  return fetchPage(url);
}

export function buildTenderEntries(
  sourceId: string,
  items: TenderItem[],
  fallbackUrl: string,
) {
  const now = Date.now();
  return items
    .filter((item) => item.title.trim() && isFreightTender(item))
    .map((item) => ({
      id: `${sourceId}:${simpleHash((item.url || fallbackUrl) + "|" + item.title)}`,
      source: sourceId,
      url: item.url || fallbackUrl,
      published: item.published ?? now,
      publicationEstimated: item.published == null,
      text: item.text.slice(0, 1500),
    }));
}

function simpleHash(value: string) {
  let hashValue = 0;
  for (let i = 0; i < value.length; i += 1) {
    hashValue = (hashValue * 31 + value.charCodeAt(i)) >>> 0;
  }
  return hashValue.toString(36);
}
