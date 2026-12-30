// @vitest-environment node
import { expect, it, vi, afterEach } from "vitest";
import { analyze, consolidate } from "./detection";
import {
  searchCommand,
  searchLoads,
  criteria,
  matchesLoad,
} from "../lib/operations";
import { planning } from "./operations";
import { day } from "../lib/freight";

const now = Date.now();
const text = "اعلام بار از اصفهان به بندرعباس ۲۰ تن میلگرد نیازمند کامیون";
const [item] = consolidate(
  [
    {
      id: "a",
      source: "manual",
      saved: false,
      text,
      published: now,
      url: "",
      analysis: analyze(text, now),
      verdict: null,
      note: "خصوصی",
      reviewed: null,
    },
  ],
  [],
  now,
);
afterEach(() => vi.unstubAllEnvs());
it("pages after consolidation and exports only public shipment fields", () => {
  const rows = Array.from({ length: 3003 }, (_, index) => ({
    ...item,
    id: String(index),
  }));
  const input = searchCommand.parse({
    action: "partner-v1",
    criteria: { origin: "اصفهان", query: "ميلگرد" },
    offset: 3000,
    limit: 2,
  });
  const result = searchLoads(rows, input, now);
  expect(result).toMatchObject({
    total: 3003,
    next: 3002,
    items: [{ id: "3000" }, { id: "3001" }],
  });
  for (const key of ["text", "note", "phone", "analysis"])
    expect(result.items[0]).not.toHaveProperty(key);
});
it("matches truck capacity with known normalized units only", () => {
  const filters = criteria.parse({ capacity: 20 });
  expect(matchesLoad({ ...item, weight: "۲۰۰۰۰ کیلوگرم" }, filters, now)).toBe(
    true,
  );
  expect(matchesLoad({ ...item, weight: "۲۱ تن" }, filters, now)).toBe(false);
  expect(
    matchesLoad({ ...item, weight: "", extracted: undefined }, filters, now),
  ).toBe(false);
});
it("gates forecasts on pilot approval and two observed weeks", () => {
  const filters = criteria.parse({});
  vi.stubEnv("KASHF_PILOT_APPROVED", "0");
  expect(planning([item], filters, now)).toBeNull();
  vi.stubEnv("KASHF_PILOT_APPROVED", "1");
  vi.stubEnv("KASHF_TARIFFS", "[]");
  expect(planning([item], filters, now)?.forecast.nextWeek).toBeNull();
  expect(
    planning(
      [2, 9].map((days) => ({
        ...item,
        analysis: { ...item.analysis, status: "review" as const },
        verdict: "active" as const,
        status: "expired" as const,
        confirmed: false,
        published: now - days * day,
      })),
      filters,
      now,
    )?.forecast.nextWeek,
  ).toBe(1);
});
