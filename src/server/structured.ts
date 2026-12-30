import { load } from "cheerio";
import { isTransportNotice } from "./detection";
import { parseDate } from "./webintel";

export type Post = {
  id?: string;
  text: string;
  url: string;
  published: number | null;
  sourceExpiry?: number;
};

export const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};
export const str = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";

export function plain(html: string) {
  const $ = load(html, null, false);
  $("script,style,noscript").remove();
  $("br,p,li").each((_, el) => {
    $(el).after("\n");
  });
  return $.root().text().trim();
}

export function wordpressNotices(items: unknown[]): Post[] {
  const posts: Post[] = [];
  for (const item of items.slice(0, 100)) {
    const row = object(item);
    if (row.status !== "publish" || !Number.isSafeInteger(row.id)) continue;
    const title = plain(str(object(row.title).rendered)).replace(/\s+/g, " ");
    if (!isTransportNotice(title)) continue;
    const gmt = str(row.date_gmt);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(gmt)) continue;
    const excerpt = object(row.excerpt);
    const summary = excerpt.protected ? "" : plain(str(excerpt.rendered));
    posts.push({
      id: String(row.id),
      url: str(row.link),
      published: parseDate(gmt + "Z"),
      text: [title, summary].filter(Boolean).join("\n"),
    });
  }
  return posts;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

function identifierValue(value: unknown) {
  return Number.isSafeInteger(value) ? String(value) : str(value);
}

function schemaType(row: Record<string, unknown>, type: string) {
  return list(row["@type"]).some(
    (value) => str(value).replace(/^https?:\/\/schema\.org\//, "") === type,
  );
}

// Read only local JSON-LD objects, without following references or remote contexts.
export function demands(body: string): Post[] | null {
  const $ = load(body);
  const posts: Post[] = [];
  let readable = false;
  let budget = 1000;
  function visit(value: unknown, depth: number) {
    if (depth > 8 || budget <= 0 || posts.length >= 100) return;
    for (const entry of list(value)) {
      if (--budget < 0 || posts.length >= 100) break;
      const row = object(entry);
      if (row["@graph"]) visit(row["@graph"], depth + 1);
      if (schemaType(row, "ItemList")) visit(row.itemListElement, depth + 1);
      if (schemaType(row, "ListItem")) visit(row.item, depth + 1);
      if (!schemaType(row, "Demand")) continue;
      const item = object(row.itemOffered);
      const url = str(row.url) || str(row["@id"]);
      if (!url || url.startsWith("_:")) continue;
      const expiry = parseDate(row.validThrough);
      if (row.validThrough != null && !expiry) continue;
      const unavailable =
        /^(?:https?:\/\/schema\.org\/)?(?:SoldOut|OutOfStock|Discontinued)$/i.test(
          str(row.availability),
        );
      const text = [
        unavailable ? "لغو شد" : "",
        str(row.name),
        str(row.description),
        str(item.name),
        str(item.description),
      ]
        .filter(Boolean)
        .map(plain)
        .join("\n");
      const identifier =
        identifierValue(row.identifier) ||
        identifierValue(object(row.identifier).value) ||
        str(row["@id"]);
      posts.push({
        id: identifier || (url.includes("#") ? url : undefined),
        text,
        url,
        published: parseDate(row.datePublished ?? row.datePosted),
        ...(expiry ? { sourceExpiry: expiry } : {}),
      });
    }
  }
  for (const node of $('script[type="application/ld+json"]').toArray()) {
    if (budget <= 0 || posts.length >= 100) break;
    let data: unknown;
    try {
      data = JSON.parse($(node).text());
    } catch {
      continue;
    }
    if (!data || typeof data !== "object") continue;
    readable = true;
    visit(data, 0);
  }
  return readable ? posts : null;
}
