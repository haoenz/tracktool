import type { GeometryCatalog } from "./packed.js";
import { fragmentBounds } from "./overview-geometry.js";
import {
  compareOverviewSortKeys,
  overviewSortKey,
  overviewById,
  type OverviewEntry,
} from "./overview.js";
const searchText = new WeakMap<OverviewEntry, string>();
function entryText(entry: OverviewEntry) {
  let text = searchText.get(entry);
  if (text === undefined) {
    text =
      `${entry.name} ${entry.entry} ${entry.kind} ${entry.date} ${entry.tags ?? ""}`.toLowerCase();
    searchText.set(entry, text);
  }
  return text;
}

export interface OverviewFilters {
  q: string;
  from: string;
  to: string;
  kind?: string;
  kinds?: string[];
  sort: string;
}
// Keep only the last full order per snapshot. A search never owns or mutates it.
const orders = new WeakMap<
  OverviewEntry[],
  { sort: string; rows: OverviewEntry[]; text?: string[] }
>();

export function sortOverview(entries: OverviewEntry[], sort: string) {
  return entries
    .map((entry) => ({ entry, key: overviewSortKey(entry) }))
    .sort(
      (a, b) =>
        compareOverviewSortKeys(a.key, b.key, sort) ||
        a.entry.id.localeCompare(b.entry.id, "en"),
    )
    .map((row) => row.entry);
}

export function filterOverview(
  entries: OverviewEntry[],
  query: OverviewFilters,
  ids?: ReadonlySet<string>,
) {
  const text = query.q.toLowerCase();
  const order = orders.get(entries);
  const sorted = order?.sort === query.sort ? order : undefined;
  const orderedText =
    sorted && text && !ids
      ? (sorted.text ??= sorted.rows.map(entryText))
      : undefined;
  const matches = (e: OverviewEntry, cachedText?: string) =>
    (!query.from || (!!e.date && e.date >= query.from)) &&
    (!query.to || (!!e.date && e.date <= query.to)) &&
    (query.kinds
      ? !query.kinds.length || query.kinds.includes(e.kind)
      : !query.kind || query.kind === "all" || e.kind === query.kind) &&
    (!text || (cachedText ?? entryText(e)).includes(text));

  if (ids && ids.size * 4 < entries.length) {
    if (!ids.size) return [];
    const byId = overviewById(entries);
    const rows: OverviewEntry[] = [];
    for (const id of ids) {
      const entry = byId.get(id);
      if (entry && matches(entry)) rows.push(entry);
    }
    return sortOverview(rows, query.sort);
  }
  const rows = (sorted?.rows ?? entries).filter(
    (e, index) => (!ids || ids.has(e.id)) && matches(e, orderedText?.[index]),
  );
  if (sorted) return rows;
  const result = sortOverview(rows, query.sort);
  if (rows.length === entries.length)
    orders.set(entries, { sort: query.sort, rows: result.slice() });
  return result;
}

export function localBounds(
  catalog: GeometryCatalog,
  ids: string[] | undefined,
  showTunnels: boolean,
) {
  const byId = overviewById(catalog.entries);
  const selected: string[] = [];
  for (const id of ids ?? byId.keys()) {
    const entry = byId.get(id);
    if (!entry) return;
    if (entry.error) continue;
    if (
      !Object.hasOwn(catalog.fragments, id) ||
      !catalog.fragments[id]?.visible
    )
      return;
    selected.push(id);
  }
  const bounds = fragmentBounds(catalog.fragments, selected, showTunnels);
  return { bounds, count: selected.length, ids: ids ? selected : undefined };
}
