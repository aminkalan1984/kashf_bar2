// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectorMetadata,
  connectors,
  fetchConnector,
  parseConnector,
} from "./connectors";
import { discoverSources } from "./discovery";
import { analyze, consolidate } from "./detection";
import { buildEntries } from "./webintel";
import { buildTenderEntries } from "./tenders";
import { day, hour, type RecordItem } from "../lib/freight";

const date = "2026-12-26T09:10:00Z";
const now = Date.parse(date);
const text = "اعلام بار از اصفهان به بندرعباس ۲۰ تن میلگرد نیازمند کامیون";
const url = "https://example.org/loads/1";
const selectors = { item: "article", link: "a", date: "time", text: ".post" };
function feed(kind: string) {
  return connectors(
    JSON.stringify([{ id: "loads", name: "Test", kind, url, selectors }]),
  ).find((row) => row.id === "feed:loads")!;
}
function social(kind: string) {
  return connectors("").find((row) => row.kind === kind)!;
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("source adapters", () => {
  it("extracts dated RSS and Atom with CDATA, namespaces and relative links", () => {
    const rss = `<rss><channel><item><title>اعلام بار</title><guid>1</guid><description><![CDATA[<b>${text}</b>]]></description><link>/loads/1</link><pubDate>${date}</pubDate></item></channel></rss>`;
    const atom = `<feed><entry><id>1</id><title>${text}</title><link rel="alternate" href="${url}?utm_source=test"/><published>${date}</published></entry></feed>`;
    const [entry] = parseConnector(feed("rss"), rss, now);
    expect(entry).toMatchObject({ url, published: now, source: "feed:loads" });
    expect(entry.text).toContain(text);
    expect(parseConnector(feed("rss"), atom, now)[0]).toMatchObject({
      url,
      id: entry.id,
    });
  });

  it("reads a configured board without combining posts", () => {
    const html = `<article><a href="/loads/1"></a><time datetime="${date}"></time><div class="post">${text}</div></article>
      <article><div class="post">اعلام بار اشتباه</div></article>`;
    const entries = parseConnector(feed("html"), html, now);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ url, text });
  });

  it("keeps links to different listings on the same board distinct", () => {
    const html = ["a", "b"]
      .map(
        (anchor) =>
          `<article><a href="#${anchor}"></a><time datetime="${date}"></time><div class="post">${text}</div></article>`,
      )
      .join("");
    const entries = parseConnector(feed("html"), html, now);
    expect(entries.map((entry) => entry.url)).toEqual([url + "#a", url + "#b"]);
    expect(entries[0].id).not.toBe(entries[1].id);
  });

  it("filters unrelated, stale, future, undated and unsafe JSON Feed items", () => {
    const item = { content_text: text, url, date_published: date };
    const entries = parseConnector(
      feed("json"),
      JSON.stringify({
        items: [
          item,
          { ...item, url: "javascript:void(0)" },
          { ...item, date_published: null },
          { ...item, date_published: now - 32 * day },
          { ...item, date_published: now + day },
          { ...item, content_text: "کتاب داستان" },
        ],
      }),
      now,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ url, text });
  });

  it("converts sub-millisecond feed timestamps to integer milliseconds", () => {
    const rows = [now / 1000 + 0.12345, now + 123.45].map((published, id) => ({
      id,
      text,
      url,
      published,
    }));
    const entries = parseConnector(feed("json"), JSON.stringify(rows), now);
    expect(entries.map((entry) => entry.published)).toEqual([
      now + 123,
      now + 123,
    ]);
    expect(entries[0].id).not.toBe(entries[1].id);
  });

  it("uses stable partner ids and processes cancellations", () => {
    const load = {
      id: "load1",
      url,
      origin: "تهران",
      destination: "تبریز",
      title: "اعلام بار",
      cargo: "میلگرد",
      vehicle: "کامیون",
      weight: "۲۰ تن",
      published: now,
    };
    const [entry] = parseConnector(feed("json"), JSON.stringify([load]), now);
    const [closed] = parseConnector(
      feed("json"),
      JSON.stringify([{ ...load, status: "closed" }]),
      now,
    );
    expect(entry.id).toEqual(closed.id);
    expect(analyze(entry.text, now, false, null, entry).status).toBe("active");
    expect(analyze(closed.text, now, false, null, closed).status).toBe(
      "closed",
    );
  });

  it("keeps public Mastodon originals and constructs canonical Bluesky and X links", () => {
    const post = {
      id: "123",
      url,
      content: "<p>" + text + "</p>",
      created_at: date,
      visibility: "public",
    };
    expect(
      parseConnector(
        social("mastodon"),
        JSON.stringify([
          post,
          { ...post, visibility: "private" },
          { ...post, reblog: post },
        ]),
        now,
      ),
    ).toHaveLength(1);
    const bluesky = {
      posts: [
        {
          uri: "at://did:plc:abc/app.bsky.feed.post/123",
          record: { text, createdAt: date },
        },
      ],
    };
    expect(
      parseConnector(social("bluesky"), JSON.stringify(bluesky), now)[0].url,
    ).toBe("https://bsky.app/profile/did:plc:abc/post/123");
    const x = { data: [{ id: "123", text, created_at: date }] };
    expect(parseConnector(social("x"), JSON.stringify(x), now)[0].url).toBe(
      "https://x.com/i/status/123",
    );
  });

  it("fails closed on missing access, rate limits and oversized bodies", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("X_BEARER_TOKEN", "");
    await expect(fetchConnector(social("x"))).rejects.toThrow(/کلید/);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(new Response("error", { status: 429 }));
    await expect(fetchConnector(social("mastodon"))).rejects.toThrow(/429/);
    fetch.mockResolvedValueOnce(new Response("x".repeat(2500001)));
    await expect(fetchConnector(feed("rss"))).rejects.toThrow(/اندازه/);
  });

  it("counts distinct posts and keeps discovery tied to the right platform", () => {
    const hits = discoverSources(
      [
        {
          id: "tg:ab123:1",
          text: "t.me/LoadBoard @LoadBoard @spamBot ble.ir/abc eitaa.com/test rubika.ir/newchannel",
        },
        {
          id: "eitaa:old:1",
          text: "@test x@example.com https://bad.t.me/wrongchan",
        },
      ],
      ["rubika:newchannel"],
    );
    expect(hits.map(({ id, mentions }) => [id, mentions])).toEqual([
      ["eitaa:test", 2],
      ["tg:loadboard", 1],
      ["bale:abc", 1],
    ]);
  });
});

describe("opportunity qualification", () => {
  const source = "tg:freight";
  const record: RecordItem = {
    id: "a",
    text,
    source,
    published: now,
    url,
    analysis: analyze(text, now, false, null, { source, url }),
    saved: false,
    verdict: null,
    reviewed: null,
    note: "",
  };

  it("supports multilingual requests and excludes capacity, spam, advertisements and closures", () => {
    expect(record.analysis.status).toBe("active");
    for (const request of [
      "Truck needed from Tehran to Baghdad 20 tons",
      "مطلوب شاحنة من طهران إلى بغداد 20 طن",
      "нужна машина Тегеран Москва 20 тонн",
    ])
      expect(analyze(request, now).status, request).toBe("active");
    for (const phrase of [
      "کامیون خالی",
      "استعلام کرایه",
      "خبرگزاری",
      "رایگان !!!!!!!",
    ])
      expect(analyze(text + " " + phrase, now).status).toBe("other");
    expect(analyze(text + " ارسال شد", now).status).toBe("closed");
    expect(analyze(text, now, false, null, { source: "file" }).status).toBe(
      "review",
    );
  });

  it("prevents missing dates and legacy web pages from masquerading as current offers", () => {
    const [web] = buildEntries("web:tavily", [{ title: text, url }], {
      now,
    }).entries;
    const analysis = analyze(web.text, now, false, null, web);
    expect(analysis).toMatchObject({
      status: "review",
      publicationEstimated: true,
    });
    const legacy = {
      ...record,
      source: web.source,
      analysis: {
        ...record.analysis,
        rulesVersion: undefined,
        publicationEstimated: undefined,
      },
    };
    expect(consolidate([legacy], [], now)[0].status).toBe("review");
    expect(
      consolidate([{ ...legacy, verdict: "active", reviewed: now }], [], now)[0]
        .confirmed,
    ).toBe(true);
  });

  it("applies an RSS cancellation under a new GUID within the same feed", () => {
    const rss = feed("rss");
    const source = {
      ...connectorMetadata(rss),
      enabled: true,
      checked: now,
      error: "",
      count: 2,
    };
    const listing = text + " تماس ۰۹۱۲۱۲۳۴۵۶۷";
    const body = `<rss><channel>${[listing, listing + " لغو شد"]
      .map(
        (title, i) =>
          `<item><guid>${i}</guid><title>${title}</title><link>${url}</link><pubDate>${new Date(now + i * 1000).toISOString()}</pubDate></item>`,
      )
      .join("")}</channel></rss>`;
    const notices = parseConnector(
      rss,
      body.replace(listing + " لغو شد", "لغو شد " + listing),
      now,
    );
    expect(notices).toHaveLength(2);
    expect(notices[1].updateOnly).toBeFalsy();
    const rows = parseConnector(rss, body, now).map((entry) => ({
      ...record,
      ...entry,
      analysis: analyze(entry.text, entry.published, false, null, entry),
    }));
    expect(rows.map((row) => row.analysis.status)).toEqual([
      "active",
      "closed",
    ]);
    expect(consolidate(rows, [source], now + 1000)).toMatchObject([
      { status: "closed", copies: 2 },
    ]);
  });

  it("limits a partner cancellation to its own listing", () => {
    const open = { ...record, source: "feed:loads" };
    const closed = {
      ...open,
      id: "b",
      published: now + 1,
      analysis: { ...open.analysis, status: "closed" as const },
    };
    expect(consolidate([open, closed], [], now + 1)).toMatchObject([
      { id: "b", status: "closed" },
      { id: "a", status: "active" },
    ]);
  });

  it("prefers a dated copy, respects closure and expires stale loads", () => {
    const first = {
      ...record,
      id: "first",
      published: now - hour,
      analysis: analyze(text, now - hour, false, null, {
        publicationEstimated: true,
      }),
    };
    const closed = {
      ...record,
      id: "c",
      published: now + 1,
      analysis: { ...record.analysis, status: "closed" as const },
    };
    expect(consolidate([first, record], [], now)).toMatchObject([
      { id: "a", status: "active", copies: 2 },
    ]);
    expect(consolidate([first, record, closed], [], now + 1)[0].status).toBe(
      "closed",
    );
    expect(consolidate([record], [], now + 3 * day)[0].status).toBe("expired");
  });

  it("keeps distinct transport tenders on a shared page and drops unrelated notices", () => {
    const items = ["حمل سیمان", "حمل میلگرد", "خرید رایانه"].map((title) => ({
      title,
      text: title,
      url,
      published: null,
      pdfUrl: null,
    }));
    const entries = buildTenderEntries("tender:test", items, url);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(2);
    expect(entries.every((entry) => entry.publicationEstimated)).toBe(true);
  });
});

it("imports quoted partner CSV data and respects cache validators", async () => {
  const source = feed("csv");
  const csv =
    'id,url,title,weight_tons,published\n1,/loads/1,"' +
    text +
    ', بار",20,' +
    new Date().toISOString();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(csv, { headers: { etag: '"1"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  vi.stubGlobal("fetch", fetch);
  const { pollConnector } = await import("./connectors");
  const result = await pollConnector(source);
  expect(result.rows[0].text).toContain("20 تن");
  expect((await pollConnector(source, result.validators)).unchanged).toBe(true);
  expect(fetch.mock.calls[1][1].headers["If-None-Match"]).toBe('"1"');
});

describe("structured internet demand", () => {
  it("enables public sources and separates procurement from active loads", () => {
    const builtins = connectors("").filter(
      (source) => source.kind === "wp-tenders",
    );
    expect(builtins.map((row) => row.enabled)).toEqual([true, true, true]);
    const post = {
      id: 21,
      link: url,
      status: "publish",
      date_gmt: date.slice(0, -1),
      title: { rendered: "آگهی مناقصه حمل اسلب فولادی" },
      excerpt: {
        rendered: "<p>از اصفهان به بندرعباس</p><script>ignore()</script>",
      },
    };
    const rows = parseConnector(
      builtins[0],
      JSON.stringify([
        post,
        { ...post, status: "draft" },
        { ...post, date_gmt: "" },
        ...[
          "بررسی ظرفیت حمل ریلی",
          "مناقصه حمل و نصب تجهیزات",
          "مناقصه حمل مسافر",
          "مناقصه خرید لوازم",
        ].map((rendered) => ({ ...post, title: { rendered } })),
      ]),
      now,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ published: now, url });
    expect(rows[0].text).not.toContain("ignore");
    expect(
      analyze(
        rows[0].text +
          "\nمهلت ارسال پیشنهاد تمدید شد، جلسه توجیهی پایان یافت. مهلت طرح پرسش به پایان رسید. مدارک ارسال شده باید تا پایان مهلت کامل باشد. پیشنهاد بدون امضا باطل است.",
        now,
        false,
        null,
        rows[0],
      ).status,
    ).toBe("review");
    expect(
      analyze(
        rows[0].text +
          "\nاگر مهلت ارسال پیشنهادها به پایان رسیده است، تماس بگیرید.",
        now,
        false,
        null,
        rows[0],
      ).status,
    ).toBe("review");
    for (const phrase of [
      "اگر طبق تقویم، مهلت تحویل پیشنهادها پایان یافت، تماس بگیرید",
      "چنانچه طبق اطلاعیه, مهلت ارسال پیشنهاد به پایان رسیده است، اقدام کنید",
      "مهلت ارسال پیشنهادها به پایان رسید اگر تمدید نشده باشد",
      "مهلت ارسال پیشنهاد پایان یافت، مشروط به اینکه تمدید نشود",
      "در صورتی که، مهلت شرکت در مناقصه تمام شد، اعتراض کنید",
      "مهلت تحویل پیشنهادها به پایان رسید، اگر اعتراض ثبت نشده باشد",
    ])
      expect(
        analyze(rows[0].text + "\n" + phrase, now, false, null, rows[0]).status,
      ).toBe("review");
    for (const phrase of [
      "اگر پرسشی دارید تماس بگیرید. مهلت ارسال پیشنهاد پایان یافت",
      "مناقصه لغو شد",
      "مناقصه منتفی است",
      "فراخوان باطل گردید",
      "مهلت تحویل پیشنهادها به پایان رسید، اگر اعتراض دارید تماس بگیرید",
      "مهلت تحویل پیشنهادها به پایان رسید، و اگر اعتراض دارید، تماس بگیرید",
      "مهلت بارگذاری پیشنهادها به پایان رسید",
      "مهلت طرح سوال و مهلت تسلیم پیشنهادها پایان یافت",
      "مهلت طرح سوال و ارسال پیشنهادها تمام شد",
      "مهلت شرکت در مناقصه به پایان رسیده است",
    ])
      expect(
        analyze(rows[0].text + "\n" + phrase, now, false, null, rows[0]).status,
      ).toBe("closed");
    expect(analyze(rows[0].text, now, false, null, rows[0]).expires).toBe(
      now + 31 * day,
    );
    expect(analyze(rows[0].text, now, false, null, rows[0]).status).toBe(
      "review",
    );
    expect(
      parseConnector(builtins[0], JSON.stringify([post]), now + 32 * day),
    ).toEqual([]);
  });
  it("reads separate JSON-LD demands, ignores offers and honors source expiry", () => {
    const request = {
      "@type": "Demand",
      datePublished: date,
      description: text,
      validThrough: new Date(now + hour).toISOString(),
      url,
    };
    const items = [
      request,
      { ...request, url: url + "#2", "@type": ["https://schema.org/Demand"] },
      { ...request, identifier: { value: 0 } },
      { ...request, identifier: 42 },
      { ...request, "@type": "Offer" },
      { ...request, datePublished: null },
      { ...request, validThrough: "invalid" },
      { ...request, url: "javascript:bad()" },
    ];
    const graph = {
      "@graph": [
        {
          "@type": "ItemList",
          itemListElement: items.map((item) => ({ "@type": "ListItem", item })),
        },
      ],
    };
    const body =
      '<script type="application/ld+json">broken</script><script type="application/ld+json">' +
      JSON.stringify(graph) +
      "</script>";
    const rows = parseConnector(feed("jsonld"), body, now);
    expect(rows.map((row) => row.url)).toEqual([url, url + "#2", url, url]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(4);
    expect(rows[0].id).not.toEqual(rows[1].id);
    const analysis = analyze(rows[0].text, now, false, null, rows[0]);
    expect(analysis).toMatchObject({
      hardDeadline: true,
      expires: now + hour,
      sourceExpiry: now + hour,
    });
    expect(() => parseConnector(feed("jsonld"), "<html/>", now)).toThrow();
  });
});
