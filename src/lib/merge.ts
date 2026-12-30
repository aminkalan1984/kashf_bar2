import { hour, type RecordItem, type Freight, type Source } from "./freight";

export function mergeRecords(
  rows: RecordItem[],
  sources: Source[],
  now: number,
): Freight[] {
  const byId = new Map(sources.map((source) => [source.id, source]));
  const groups = new Map<string, Freight>();
  const result: Freight[] = [];
  for (const row of [...rows].sort(
    (first, second) => first.published - second.published,
  )) {
    const info = row.analysis;
    const category =
      info.status === "signal" || info.status === "other"
        ? info.status
        : "load";
    const source = byId.get(row.source);
    // RSS/Atom may publish a cancellation under a new GUID. Partner boards
    // update the original listing and can have identical independent loads.
    let key = `${category}:${info.fingerprint}`;
    if (row.source.startsWith("feed:"))
      key =
        source?.category === "RSS"
          ? `${row.source}:${key}`
          : `listing:${row.id}`;
    const previous = groups.get(key);
    const duplicate =
      previous &&
      row.published - previous.published <
        (info.scope === "international" ? 48 : 24) * hour;
    const item: Freight = {
      ...row,
      analysis: info,
      ...info,
      status: row.verdict || info.status,
      confirmed: row.verdict === "active",
      copies: 1,
      sourceName:
        source?.name || (row.source === "manual" ? "ثبت دستی" : "فایل تلگرام"),
    };
    if (item.confirmed && row.reviewed && !info.hardDeadline)
      item.expires = row.reviewed + 12 * hour;
    if (
      (item.status === "review" || item.status === "active") &&
      item.expires <= now
    ) {
      item.status = "expired";
      item.confirmed = false;
      item.reasons = ["مهلت پیگیری گذشته است.", ...item.reasons];
    }
    if (duplicate && !row.saved && !row.verdict) {
      previous.copies++;
      const evidence = (previous.evidence ??= [
        {
          id: previous.id,
          source: previous.source,
          published: previous.published,
        },
      ]);
      evidence.push({
        id: row.id,
        source: row.source,
        published: row.published,
      });
      if (
        !previous.saved &&
        !previous.verdict &&
        item.status === "active" &&
        (previous.status === "review" || previous.status === "expired")
      ) {
        Object.assign(previous, item, { copies: previous.copies });
      }
      if (
        info.status === "closed" &&
        row.published >= (previous.reviewed || 0)
      ) {
        previous.status = "closed";
        previous.confirmed = false;
        previous.reasons = [
          "در پیام مرتبط، لغو یا تکمیل بار گزارش شده است.",
          ...info.reasons,
        ];
      }
      continue;
    }
    groups.set(key, item);
    result.push(item);
  }
  return result.sort((a, b) => b.published - a.published);
}
