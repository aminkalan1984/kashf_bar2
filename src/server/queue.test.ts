// @vitest-environment node
import { PGlite } from "@electric-sql/pglite";
import { db, openDatabase, closeDatabase } from "../../db/index";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, afterAll, it, expect, vi } from "vitest";
import { enqueue, claim, finish } from "./queue";

let local: PGlite;
let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "kashf-queue-"));
  vi.stubEnv("DATABASE_URL", undefined);
  vi.stubEnv("PGLITE_DIR", undefined);
  vi.stubEnv("LOCAL_DB_DIR", directory);
  await openDatabase();
  if (!(db.$client instanceof PGlite))
    throw new Error("Expected local database");
  local = db.$client;
  await local.exec(
    "insert into sources(id,name,enabled) values ('feed:test','test',true)",
  );
}, 30000);
afterAll(async () => {
  await closeDatabase();
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});
it("recovers expired jobs, fences stale workers and limits pilot attempts", async () => {
  const id = "feed:test";
  vi.stubEnv(
    "KASHF_PILOT",
    JSON.stringify({
      [id]: {
        owner: "test",
        permission: "fixture",
        dailyRuns: 3,
        intervalMinutes: 1,
      },
    }),
  );
  await enqueue([id, "tg:other"]);
  await enqueue([id]);
  const first = await claim(id);
  expect(first).toBeDefined();
  expect(await claim(id)).toBeUndefined();
  await local.exec("update monitor_jobs set available=0,last_start=0");
  const second = await claim(id);
  expect(second?.failures).toBe(1);
  await finish(first!, 1, "", false, 0, { hiMark: 10 });
  await finish(second!, 0, "offline");
  expect(await claim(id)).toBeUndefined();
  await local.exec("update monitor_jobs set available=0,last_start=0");
  const third = await claim(id);
  expect(third?.failures).toBe(2);
  await finish(third!, 2, "", false, 0, { hiMark: 20 });
  await enqueue([id]);
  await local.exec("update monitor_jobs set last_start=0");
  expect(await claim(id)).toBeUndefined();
  expect(
    (await local.query("select hi_mark::int as mark from sources")).rows,
  ).toEqual([{ mark: 20 }]);
  expect(
    (
      await local.query("select outcome from monitor_attempts order by started")
    ).rows.map((r: any) => r.outcome),
  ).toEqual(["timeout", "retry", "done"]);
}, 20000);

it("processes only the three configured pilot fixtures via scheduler and worker", async () => {
  const { schedule, work } = await import("./monitor");
  const policy = {
    owner: "test",
    permission: "fixtures only",
    dailyRuns: 10,
    intervalMinutes: 5,
  };
  vi.stubEnv(
    "KASHF_PILOT",
    JSON.stringify({
      "tg:testbar": policy,
      "eitaa:testeitaa": policy,
      "feed:partner": policy,
    }),
  );
  vi.stubEnv(
    "KASHF_FEEDS",
    JSON.stringify([
      {
        id: "partner",
        name: "Partner",
        url: "https://example.org/loads",
        kind: "json",
        enabled: true,
      },
    ]),
  );
  await local.exec(`
    insert into sources(id,name,enabled,backfill_done,hi_mark,lo_mark)
      values ('tg:testbar','test',true,true,4,1),('eitaa:testeitaa','test',true,true,4,1);
    insert into sources(id,name,enabled,checked,defaults_version)
      values ('feed:wp-oxinsteel','unused',false,null,null),
             ('feed:wp-chilan','paused',false,100,null),
             ('feed:wp-nahavand','paused after upgrade',false,null,1);
  `);
  const published = new Date().toISOString();
  const text = "اعلام بار از اصفهان به بندرعباس ۲۰ تن میلگرد نیازمند کامیون";
  const fetch = vi.fn(async (url: string) => {
    if (url === "https://example.org/loads")
      return Response.json([{ id: "load", text, published, url: "/load" }]);
    if (url === "https://t.me/s/testbar")
      return new Response(
        `<section class="tgme_channel_history js-message_history"><div class="tgme_widget_message js-widget_message" data-post="testbar/5"><div class="tgme_widget_message_text js-message_text">${text}</div><a class="tgme_widget_message_date" href="https://t.me/testbar/5"><time datetime="${published}"></time></a></div></section>`,
      );
    if (url === "https://eitaa.com/testeitaa")
      return new Response(
        `<div class="js-widget_message_wrap"><div class="js-widget_message" data-post="testeitaa/5"><div class="js-message_text">${text}</div><time datetime="${published}"></time></div></div>`,
      );
    throw new Error("Unexpected URL");
  });
  vi.stubGlobal("fetch", fetch);
  try {
    await schedule();
    await schedule();
    expect(
      (
        await local.query(
          "select id,enabled from sources where id like 'feed:wp-%' order by id",
        )
      ).rows,
    ).toEqual([
      { id: "feed:wp-chilan", enabled: false },
      { id: "feed:wp-nahavand", enabled: false },
      { id: "feed:wp-oxinsteel", enabled: true },
    ]);
    expect(await work()).toEqual({ checked: 3, errors: 0, count: 3 });
    expect(await work()).toEqual({ checked: 0, errors: 0, count: 0 });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(
      (await local.query("select count(*)::int as total from messages")).rows,
    ).toEqual([{ total: 3 }]);
  } finally {
    vi.unstubAllGlobals();
  }
}, 30000);

it("walks equal publication times across page boundaries without losing records", async () => {
  vi.stubEnv("KASHF_SKIP_STARTUP_SYNC", "1");
  const { recordPage } = await import("./monitor");
  const { analyze } = await import("./detection");
  const analysis = analyze("بار ۲۰ تن میلگرد از تهران به تبریز", Date.now());
  await local.query(
    "insert into messages(id,source,text,url,published,analysis) select 'bulk-'||i,'file','test','',100,$1::jsonb from generate_series(1,3001) i",
    [JSON.stringify(analysis)],
  );
  const ids = new Set<string>();
  let page = await recordPage();
  for (;;) {
    for (const row of page.records)
      if (row.id.startsWith("bulk-")) ids.add(row.id);
    if (!page.next) break;
    page = await recordPage(page.next);
  }
  expect(ids.size).toBe(3001);
}, 30000);

it("keeps one structured demand through deadline edits and a sparse withdrawal", async () => {
  const { ingest } = await import("./monitor");
  const { connectors, parseConnector } = await import("./connectors");
  const config = connectors(
    JSON.stringify([
      {
        id: "structured",
        name: "board",
        kind: "jsonld",
        url: "https://example.org/board",
      },
    ]),
  ).find((source) => source.kind === "jsonld")!;
  const now = Date.now();
  const published = new Date(now).toISOString();
  const body = (extra: object) =>
    parseConnector(
      config,
      '<script type="application/ld+json">' +
        JSON.stringify({
          "@type": "Demand",
          url: "/shipment",
          datePublished: published,
          ...extra,
        }) +
        "</script>",
      now,
    );
  const description =
    "اعلام بار از اصفهان به بندرعباس ۲۰ تن میلگرد نیازمند کامیون";
  for (const minutes of [120, 60]) {
    const expiry = now + minutes * 60000;
    const rows = body({
      description,
      validThrough: new Date(expiry).toISOString(),
    });
    await ingest(rows);
    await ingest(rows);
    expect(
      (
        await local.query(
          "select analysis->>'expires' as deadline from messages where source='feed:structured'",
        )
      ).rows,
    ).toEqual([{ deadline: String(expiry) }]);
  }
  await ingest(body({ availability: "https://schema.org/Discontinued" }));
  expect(
    (
      await local.query(
        "select text,analysis->>'status' as status from messages where source='feed:structured'",
      )
    ).rows,
  ).toEqual([{ text: "لغو شد\n" + description, status: "closed" }]);
}, 30000);
