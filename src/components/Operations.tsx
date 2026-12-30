import { useEffect, useRef, useState, type FormEvent } from "react";
import { z } from "zod";
import { day, fa, time, type Freight } from "../lib/freight";
import { criteria, matchesLoad } from "../lib/operations";
import type { health, planning } from "../server/operations";
import { request } from "./Dialogs";
import { download } from "./Board";

const key = "kashf.watch.v1";
const watchSchema = z.object({
  filters: criteria,
  quietStart: z.number().min(0).max(23),
  quietEnd: z.number().min(0).max(23),
  seen: z.record(z.string(), z.string()),
});
type Watch = z.infer<typeof watchSchema>;

export function useWatch(rows: Freight[], now: number) {
  const [watch, setWatch] = useState<Watch | null>(null);
  useEffect(() => {
    try {
      const saved = watchSchema.safeParse(
        JSON.parse(localStorage.getItem(key) ?? "null"),
      );
      if (saved.success) setWatch(saved.data);
    } catch {
      /* Browser storage may be disabled. */
    }
  }, []);
  function save(next: Watch | null) {
    setWatch(next);
    try {
      if (next) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch {
      /* The watch still works for this tab. */
    }
  }
  const alerts: Freight[] = [];
  if (watch) {
    const hour = Number(
      new Intl.DateTimeFormat("en", {
        timeZone: "Asia/Tehran",
        hour: "2-digit",
        hourCycle: "h23",
      }).format(now),
    );
    const { quietStart: start, quietEnd: end, seen } = watch;
    const muted =
      start <= end ? hour >= start && hour < end : hour >= start || hour < end;
    if (!muted)
      for (const item of rows) {
        const wasActive =
          seen[item.id] === "active" ||
          item.evidence?.some((copy) => seen[copy.id] === "active");
        if (item.status === "active" && seen[item.id] === "active") continue;
        if (
          (item.status === "active" && matchesLoad(item, watch.filters, now)) ||
          (item.status === "closed" && wasActive)
        )
          alerts.push(item);
      }
  }
  function markRead() {
    if (!watch) return;
    const seen = { ...watch.seen };
    for (const item of alerts) {
      seen[item.id] = item.status;
      if (item.status === "closed")
        for (const copy of item.evidence ?? []) seen[copy.id] = "closed";
    }
    save({ ...watch, seen });
  }
  return { watch, save, alerts, markRead };
}

type Result = {
  items: Freight[];
  next: number | null;
  total: number;
  planning: ReturnType<typeof planning>;
};
const fields = {
  origin: "مبدأ",
  destination: "مقصد",
  vehicle: "ناوگان",
  product: "کالا",
  query: "عبارت جست‌وجو",
};
const numeric = {
  capacity: "ظرفیت (تن)",
  hours: "حداکثر عمر (ساعت)",
  minCopies: "حداقل تعداد پیام",
};
export function FleetSearch({
  watch,
  save,
  open,
  approved,
  refreshed,
}: {
  watch: Watch | null;
  save: (value: Watch | null) => void;
  open: (row: Freight) => void;
  approved: boolean;
  refreshed: number;
}) {
  const [result, setResult] = useState<Result>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [offset, setOffset] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  const defaults = watch?.filters;
  function search(event: FormEvent, action: string, start = 0) {
    event.preventDefault();
    const data = new FormData(form.current!);
    const values = Object.fromEntries(data);
    for (const name of Object.keys(numeric))
      if (!values[name]) delete values[name];
    const parsed = criteria.safeParse({
      ...values,
      ...Object.fromEntries(
        Object.keys(numeric)
          .filter((k) => values[k])
          .map((k) => [k, Number(values[k])]),
      ),
    });
    if (!parsed.success) {
      setError("مقادیر ظرفیت، ساعت و تعداد پیام را بررسی کنید.");
      return;
    }
    const filters = parsed.data;
    setError("");
    if (action === "watch") {
      save({
        filters,
        quietStart: Number(values.start),
        quietEnd: Number(values.end),
        seen: {},
      });
      return;
    }
    setOffset(start);
    setQuery(filters);
  }
  const [query, setQuery] = useState<Watch["filters"]>();
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    const { signal } = controller;
    setBusy(true);
    setError("");
    request<Result>({ action: "search", criteria: query, offset }, signal)
      .then((response) => {
        if (signal.aborted) return;
        if (!response.items.length && offset) setOffset(0);
        else setResult(response);
      })
      .catch((error: Error) => {
        if (signal.aborted) return;
        setResult(undefined);
        setError(error.message);
      })
      .finally(() => {
        if (!signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [query, offset, refreshed]);
  return (
    <details className="panel ops">
      <summary>
        جست‌وجوی پیشرفته و اعلان مسیر{watch ? " · اعلان فعال" : ""}
      </summary>
      <form
        ref={form}
        className="stack"
        key={JSON.stringify(defaults)}
        onChange={() => {
          setQuery(undefined);
          setResult(undefined);
          setBusy(false);
        }}
        onSubmit={(event) => search(event, "search")}
      >
        <fieldset disabled={busy} className="ops-fields">
          {Object.entries(fields).map(([name, label]) => (
            <label key={name}>
              {label}
              <input
                name={name}
                maxLength={120}
                defaultValue={defaults?.[name as keyof typeof fields]}
              />
            </label>
          ))}
          {approved && (
            <label>
              ظرفیت (تن)
              <input
                name="capacity"
                type="number"
                step="any"
                min="0.01"
                defaultValue={defaults?.capacity}
              />
            </label>
          )}
          <label>
            حداکثر عمر (ساعت)
            <input
              name="hours"
              type="number"
              min="1"
              max="744"
              defaultValue={defaults?.hours}
            />
          </label>
          <label>
            حداقل تعداد پیام
            <input
              name="minCopies"
              type="number"
              min="1"
              defaultValue={defaults?.minCopies ?? 1}
            />
          </label>
          <label>
            شروع سکوت (ساعت تهران)
            <input
              name="start"
              type="number"
              min="0"
              max="23"
              defaultValue={watch?.quietStart ?? 0}
            />
          </label>
          <label>
            پایان سکوت
            <input
              name="end"
              type="number"
              min="0"
              max="23"
              defaultValue={watch?.quietEnd ?? 0}
            />
          </label>
        </fieldset>
        <div className="toolbar">
          <button className="primary" disabled={busy}>
            جست‌وجوی بار فعال
          </button>
          <button
            className="outline"
            type="button"
            disabled={busy}
            onClick={(e) => search(e, "watch")}
          >
            ذخیره و اعلان در این مرورگر
          </button>
          {watch && (
            <button
              className="outline"
              type="button"
              onClick={() => save(null)}
            >
              حذف اعلان
            </button>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        {result && (
          <>
            <div className="toolbar">
              <strong>{fa(result.total)} بار فعال</strong>
              <button
                type="button"
                className="outline"
                disabled={busy || !offset}
                onClick={(e) => search(e, "search", offset - 30)}
              >
                قبلی
              </button>
              <button
                type="button"
                className="outline"
                disabled={busy || result.next === null}
                onClick={(e) => search(e, "search", result.next ?? 0)}
              >
                بعدی
              </button>
              <button
                type="button"
                className="outline"
                disabled={!result.items.length}
                onClick={() => download(result.items, false)}
              >
                خروجی این صفحه
              </button>
            </div>
            {result.planning && (
              <p>
                تعداد تقاضا در هفت روز کامل اخیر{" "}
                {fa(result.planning.forecast.recent)}، هفته قبل{" "}
                {fa(result.planning.forecast.previous)}، برآورد هفته آینده{" "}
                {result.planning.forecast.nextWeek === null
                  ? "داده ناکافی"
                  : fa(result.planning.forecast.nextWeek)}
              </p>
            )}
            {result.planning?.tariffs.map((rate, i) => (
              <p key={i}>
                {rate.reference} · {fa(rate.minToman)} تا {fa(rate.maxToman)}{" "}
                تومان · {fa(rate.hours)} ساعت
              </p>
            ))}
            {result.items.map((row) => (
              <button
                key={row.id}
                type="button"
                className="outline"
                onClick={() => open(row)}
              >
                {row.origin} ← {row.destination} · {row.product} · {row.weight}{" "}
                · {time(row.published, true)}
              </button>
            ))}
          </>
        )}
      </form>
    </details>
  );
}

const states: Record<string, string> = {
  queued: "در صف",
  running: "در حال اجرا",
  retry: "تلاش مجدد",
  done: "موفق",
  dead: "متوقف",
  timeout: "پایان مهلت",
};
export function Health() {
  const [data, setData] = useState<Awaited<ReturnType<typeof health>>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function load() {
    setBusy(true);
    setError("");
    try {
      setData(
        await request<Awaited<ReturnType<typeof health>>>({ action: "health" }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <details
      className="panel ops"
      onToggle={(e) => {
        if (e.currentTarget.open) void load();
      }}
    >
      <summary>سلامت پایش و کیفیت تشخیص</summary>
      <div className="stack">
        <button className="outline" disabled={busy} onClick={load}>
          {busy ? "در حال بررسی…" : "بررسی دوباره"}
        </button>
        {error && <p role="alert">{error}</p>}
        {data && (
          <>
            <p>
              موتور پایتون {data.python ? "آماده" : "در دسترس نیست"} · نسخه
              قواعد {fa(data.rulesVersion)} ·{" "}
              {fa(data.queue.filter((q) => q.state === "dead").length)} منبع
              متوقف · {fa(data.queue.filter((q) => q.gap).length)} شکاف دریافت
            </p>
            <details>
              <summary>صف و سهمیهٔ روزانه</summary>
              {data.queue.map((q) => (
                <p key={q.source}>
                  {q.source} · {q.enabled ? states[q.state] : "غیرفعال"} ·{" "}
                  {fa(q.quotaDay === Math.floor(Date.now() / day) ? q.used : 0)}{" "}
                  {q.policy
                    ? "از " +
                      fa(q.policy.dailyRuns) +
                      " اجرا · " +
                      q.policy.owner
                    : "اجرا"}{" "}
                  {q.gap ? "· شکاف دریافت" : ""}{" "}
                  {q.state === "retry" ? "· " + time(q.available, true) : ""}
                </p>
              ))}
            </details>
            <details>
              <summary>۳۰ تلاش اخیر</summary>
              {data.history.map((a) => (
                <p key={a.token}>
                  {a.source} · {time(a.started, true)} · {states[a.outcome]} ·{" "}
                  {fa(a.processed)} پیام · {a.error}
                </p>
              ))}
            </details>
            <details>
              <summary>کیفیت بر اساس تصمیم اپراتور</summary>
              {!data.quality.length && <p>هنوز تصمیم قطعی ثبت نشده است.</p>}
              {data.quality.map((q) => (
                <p key={q.source + ":" + q.version}>
                  {q.source} · نسخه {fa(q.version)} · {fa(q.samples)} نمونه ·
                  دقت فعال{" "}
                  {q.predicted
                    ? fa(Math.round((100 * q.correct) / q.predicted)) + "٪"
                    : "—"}{" "}
                  · بازیابی فعال{" "}
                  {q.actual
                    ? fa(Math.round((100 * q.correct) / q.actual)) + "٪"
                    : "—"}
                </p>
              ))}
            </details>
          </>
        )}
      </div>
    </details>
  );
}
