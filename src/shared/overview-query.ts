import type { GeometryCatalog } from "./packed.js";
import { fragmentBounds } from "./overview-geometry.js";
import {
  compareOverviewSortKeys,
  overviewSortKey,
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
export function filterOverview(
  entries: OverviewEntry[],
  query: OverviewFilters,
  ids?: ReadonlySet<string>,
) {
  const text = query.q.toLowerCase();

  return entries
    .filter(
      (e) =>
        (!query.from || (!!e.date && e.date >= query.from)) &&
        (!query.to || (!!e.date && e.date <= query.to)) &&
        (query.kinds
          ? !query.kinds.length || query.kinds.includes(e.kind)
          : !query.kind || query.kind === "all" || e.kind === query.kind) &&
        (!ids || ids.has(e.id)) &&
        (!text || entryText(e).includes(text)),
    )
    .map((entry) => ({ entry, key: overviewSortKey(entry) }))
    .sort(
      (a, b) =>
        compareOverviewSortKeys(a.key, b.key, query.sort) ||
        a.entry.id.localeCompare(b.entry.id, "en"),
    )
    .map((row) => row.entry);
}

export function localBounds(
  catalog: GeometryCatalog,
  ids: string[] | undefined,
  showTunnels: boolean,
) {
  const byId = new Map(catalog.entries.map((e) => [e.id, e]));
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
