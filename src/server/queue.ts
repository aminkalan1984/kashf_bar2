import type { Validators } from "./transport";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/index";
import { attempts, jobs, sources } from "../../db/schema";
import { day } from "../lib/freight";
import { rulesVersion } from "./detection";

const policySchema = z.object({
  owner: z.string().trim().min(1).max(100),
  permission: z.string().trim().min(1).max(120),
  dailyRuns: z.number().int().min(1).max(1440),
  intervalMinutes: z.number().int().min(1).max(1440),
});
export function pilot() {
  const raw = process.env.KASHF_PILOT;
  if (raw === undefined) return null;
  return new Map(
    Object.entries(z.record(z.string(), policySchema).parse(JSON.parse(raw))),
  );
}

export async function enqueue(ids: string[], manual = false) {
  const policies = pilot();
  const allowed = ids.filter((id) => !policies || policies.has(id));
  if (!allowed.length) return;
  const now = Date.now();
  await db
    .insert(jobs)
    .values(
      allowed.map((source) => ({
        source,
        available: now,
        policy: policies?.get(source) ?? null,
      })),
    )
    .onConflictDoUpdate({
      target: jobs.source,
      set: {
        state: "queued",
        available: now,
        failures: 0,
        policy: sql`excluded.policy`,
      },
      setWhere: manual
        ? inArray(jobs.state, ["done", "dead"])
        : eq(jobs.state, "done"),
    });
}

export async function claim(id: string) {
  const policies = pilot();
  const policy = policies?.get(id);
  if (policies && !policy) return;
  return db.transaction(async (tx) => {
    const now = Date.now();
    const [job] = await tx
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.source, id),
          lte(jobs.available, now),
          inArray(jobs.state, ["queued", "running", "retry"]),
        ),
      )
      .for("update", { skipLocked: true });
    if (!job) return;
    const [source] = await tx
      .select()
      .from(sources)
      .where(and(eq(sources.id, id), eq(sources.enabled, true)));
    if (!source) return;
    const today = Math.floor(now / day);
    const used = today === job.quotaDay ? job.used : 0;
    let failures = job.failures;
    if (job.state === "running") {
      await tx
        .update(attempts)
        .set({ finished: now, outcome: "timeout" })
        .where(eq(attempts.token, job.token));
      failures++;
      if (failures >= 5) {
        await tx
          .update(jobs)
          .set({ state: "dead", failures })
          .where(eq(jobs.source, id));
        return;
      }
    }
    const next = policy
      ? Math.max(
          used >= policy.dailyRuns ? (today + 1) * day : 0,
          (job.lastStart ?? 0) + policy.intervalMinutes * 60000,
        )
      : 0;
    if (next > now) {
      await tx
        .update(jobs)
        .set({ available: next, state: "queued", failures })
        .where(eq(jobs.source, id));
      return;
    }
    const token = randomUUID();
    await tx
      .update(jobs)
      .set({
        state: "running",
        token,
        available: now + 300000,
        lastStart: now,
        quotaDay: today,
        used: used + 1,
        failures,
        policy: policy ?? null,
      })
      .where(eq(jobs.source, id));
    await tx
      .insert(attempts)
      .values({ token, source: id, started: now, version: rulesVersion });
    return { token, source, failures, validators: job.validators };
  });
}

export type Lease = NonNullable<Awaited<ReturnType<typeof claim>>>;
export async function finish(
  lease: Lease,
  processed: number,
  error: string,
  permanent = false,
  retryAt = 0,
  patch: Partial<typeof sources.$inferInsert> = {},
  validators?: Validators,
) {
  const now = Date.now();
  const failures = error ? lease.failures + 1 : 0;
  const state = !error ? "done" : permanent || failures >= 5 ? "dead" : "retry";
  const available = error
    ? Math.max(now + 60000 * 2 ** lease.failures, retryAt)
    : now;
  await db.transaction(async (tx) => {
    const updated = await tx
      .update(jobs)
      .set({ state, failures, available, validators })
      .where(
        and(
          eq(jobs.source, lease.source.id),
          eq(jobs.token, lease.token),
          eq(jobs.state, "running"),
        ),
      )
      .returning({ id: jobs.source });
    if (!updated.length) return;
    await tx
      .update(attempts)
      .set({ finished: now, outcome: state, error, processed })
      .where(eq(attempts.token, lease.token));
    if (error || Object.keys(patch).length)
      await tx
        .update(sources)
        .set(
          error
            ? {
                checked: now,
                error,
                due: available,
                ...(permanent ? { enabled: false } : {}),
              }
            : patch,
        )
        .where(eq(sources.id, lease.source.id));
  });
}
