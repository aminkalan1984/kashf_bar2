import { day, hour, normalize, type Freight } from "./freight";
import { z } from "zod";

const term = z.string().trim().max(120).default("");
export const criteria = z.object({
  origin: term,
  destination: term,
  vehicle: term,
  product: term,
  query: term,
  source: term,
  capacity: z.number().positive().max(10000).optional(),
  hours: z.number().int().positive().max(744).optional(),
  minCopies: z.number().int().min(1).max(1000).default(1),
});
export type Criteria = z.infer<typeof criteria>;
export const searchCommand = z.object({
  action: z.enum(["search", "partner-v1"]),
  criteria,
  status: z
    .enum(["active", "review", "closed", "expired", "other", "signal", "all"])
    .default("active"),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(200).default(30),
});

export function matchesLoad(item: Freight, filters: Criteria, now: number) {
  if (filters.source && item.source !== filters.source) return false;
  if (item.copies < filters.minCopies) return false;
  if (
    filters.hours &&
    (item.publicationEstimated || item.published < now - filters.hours * hour)
  )
    return false;
  if (filters.capacity) {
    const match = normalize(item.weight).match(
      /^(\d+(?:[٫.]\d+)?)\s*(تن|کیلوگرم)$/,
    );
    const tons = match
      ? Number(match[1].replace("٫", ".")) / (match[2] === "تن" ? 1 : 1000)
      : item.extracted?.quantityT;
    if (!tons || tons > filters.capacity) return false;
  }
  for (const field of [
    "origin",
    "destination",
    "product",
    "vehicle",
  ] as const) {
    if (
      filters[field] &&
      !normalize(item[field]).includes(normalize(filters[field]))
    )
      return false;
  }
  return (
    !filters.query ||
    normalize(
      [
        item.origin,
        item.destination,
        item.vehicle,
        item.product,
        item.sourceName,
        item.text,
      ].join(" "),
    ).includes(normalize(filters.query))
  );
}

export function searchLoads(
  rows: Freight[],
  input: z.infer<typeof searchCommand>,
  now: number,
) {
  const matches = rows.filter(
    (item) =>
      (input.status === "all" || input.status === item.status) &&
      matchesLoad(item, input.criteria, now),
  );
  if (input.status === "review")
    matches.sort((a, b) => a.expires - b.expires || b.score - a.score);
  const page = matches.slice(input.offset, input.offset + input.limit);
  return {
    version: 1,
    total: matches.length,
    next:
      input.offset + page.length < matches.length
        ? input.offset + page.length
        : null,
    items:
      input.action === "partner-v1"
        ? page.map(
            ({
              id,
              source,
              origin,
              destination,
              vehicle,
              weight,
              product,
              status,
              published,
              expires,
              confirmed,
            }) => ({
              id,
              source,
              origin,
              destination,
              vehicle,
              weight,
              product,
              status,
              published,
              expires,
              confirmed,
            }),
          )
        : page,
  };
}

export function forecast(rows: Freight[], now: number) {
  // Use two complete seven-day windows. Ignore signals, supply and uncertain dates.
  const end = Math.floor(now / day) * day;
  let recent = 0,
    previous = 0;
  for (const row of rows) {
    if (
      row.publicationEstimated ||
      row.published >= end ||
      row.published < end - 14 * day ||
      !(
        row.verdict === "active" ||
        row.confirmed ||
        row.analysis.status === "active"
      ) ||
      row.verdict === "other"
    )
      continue;
    if (row.published >= end - 7 * day) recent++;
    else previous++;
  }
  return {
    recent,
    previous,
    nextWeek:
      previous && recent ? Math.round((recent * 2 + previous) / 3) : null,
  };
}
