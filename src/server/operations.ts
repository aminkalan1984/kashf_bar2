import { desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/index";
import { attempts, jobs, labels, sources } from "../../db/schema";
import { normalize, type Freight } from "../lib/freight";
import { forecast, type Criteria, matchesLoad } from "../lib/operations";
import { engineStatus } from "./engine";
import { rulesVersion } from "./detection";

export async function health() {
  const [queue, history, quality, engine] = await Promise.all([
    db
      .select({
        source: jobs.source,
        state: jobs.state,
        available: jobs.available,
        failures: jobs.failures,
        used: jobs.used,
        quotaDay: jobs.quotaDay,
        policy: jobs.policy,
        gap: sources.updateGap,
        enabled: sources.enabled,
      })
      .from(jobs)
      .innerJoin(sources, eq(sources.id, jobs.source)),
    db.select().from(attempts).orderBy(desc(attempts.started)).limit(30),
    db
      .select({
        source: labels.source,
        version: labels.version,
        samples: sql<number>`count(*)::int`,
        predicted: sql<number>`count(*) filter(where predicted='active')::int`,
        actual: sql<number>`count(*) filter(where actual='active')::int`,
        correct: sql<number>`count(*) filter(where predicted='active' and actual='active')::int`,
      })
      .from(labels)
      .groupBy(labels.source, labels.version),
    engineStatus(),
  ]);
  return { queue, history, quality, python: engine.available, rulesVersion };
}

const tariff = z
  .object({
    origin: z.string().min(1),
    destination: z.string().min(1),
    vehicle: z.string().min(1),
    validFrom: z.number().int(),
    validUntil: z.number().int(),
    minToman: z.number().positive(),
    maxToman: z.number().positive(),
    hours: z.number().positive(),
    reference: z.string().min(1),
  })
  .refine(
    (row) => row.maxToman >= row.minToman && row.validUntil > row.validFrom,
  );

export function planning(rows: Freight[], criteria: Criteria, now: number) {
  if (process.env.KASHF_PILOT_APPROVED !== "1") return null;
  const rates = z
    .array(tariff)
    .parse(JSON.parse(process.env.KASHF_TARIFFS ?? "[]"));
  const selected = rates.filter(
    (row) =>
      row.validFrom <= now &&
      row.validUntil > now &&
      (["origin", "destination", "vehicle"] as const).every(
        (field) => normalize(row[field]) === normalize(criteria[field]),
      ),
  );
  const matches = rows.filter((row) =>
    matchesLoad(row, { ...criteria, hours: undefined }, now),
  );
  return { forecast: forecast(matches, now), tariffs: selected };
}
