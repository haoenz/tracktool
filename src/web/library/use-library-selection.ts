import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import type { OverviewEntry } from "../../shared/overview.js";

import type { OverviewVisibility } from "../overview/overview-layer.js";
import { useSessionState } from "../app/session-state.js";
import { useEntryVisibility } from "./visibility-preference.js";
import type { Overview, MapError } from "../map/map-types.js";
import { message } from "../lib/error-message.js";
import type { LibraryFilters } from "./use-library-filters.js";
const emptyEntries: OverviewEntry[] = [];

export function useLibrarySelection(
  archive: string,
  overview: Overview,
  filters: LibraryFilters,
  listVisible: boolean,
  setError: MapError,
  setNotice: (text: string) => void,
) {
  const { filter, kind, dates } = filters;
  const [browseVisibility, setBrowseVisibility] = useEntryVisibility(
    `tracktool:${archive}:visibility`,
  );
  const [batchMode, setBatchMode] = useState(false);
  const [batch, setBatch] = useSessionState<Record<string, string>>(
    `tracktool:${archive}:batch`,
    {},
  );
  const selectedVisible =
    !!overview.selected &&
    browseVisibility.all !==
      Object.hasOwn(browseVisibility.exceptions, overview.selected.id);
  const chooseBrowse = (next: OverviewVisibility) => {
    setBrowseVisibility(next);
    setNotice("已更新地图显示");
  };
  const toggleBrowse = (id: string, entry: string, checked: boolean) => {
    const exceptions = { ...browseVisibility.exceptions };
    if (checked === browseVisibility.all) delete exceptions[id];
    else exceptions[id] = entry;
    chooseBrowse({ ...browseVisibility, exceptions });
  };
  const queryClient = useQueryClient();
  async function allMatching(signal: AbortSignal): Promise<OverviewEntry[]> {
    if (!overview.version) throw new Error("请等待列表加载完成");
    const filters = {
      version: overview.version,
      q: filter,
      kinds: JSON.stringify(kind),
      ...dates,
    };
    const local = overview.localMatching(filters);
    if (local) return local;
    const rows: OverviewEntry[] = [];
    for (let offset = 0; ; offset += 500) {
      const result = await overview.fetchEntries(
        {
          ...filters,
          offset: String(offset),
          limit: "500",
        },
        signal,
      );
      rows.push(...result.entries);
      if (rows.length >= result.total || !result.entries.length) return rows;
    }
  }
  const matchingRowsQuery = queryOptions({
    queryKey: [
      "overview-visibility-rows",
      overview.version,
      filter,
      kind,
      dates,
      overview.candidates,
    ],
    queryFn: ({ signal }) => allMatching(signal),
    staleTime: Infinity,
    // A single selection can contain every entry in the archive.
    gcTime: 0,
  });
  const currentPage =
    overview.listSearch === filter &&
    !overview.list.isPlaceholderData &&
    overview.list.data?.version === overview.version
      ? overview.list.data
      : undefined;
  function matchingRows() {
    if (currentPage && currentPage.total === currentPage.entries.length)
      return currentPage.entries;
    return queryClient.fetchQuery(matchingRowsQuery);
  }
  const [visibilityBusy, setVisibilityBusy] = useState(false);
  const visibilityScope = JSON.stringify([
    overview.version,
    filter,
    kind,
    dates,
    overview.candidates,
  ]);
  const visibilityScopeRef = useRef(visibilityScope);
  visibilityScopeRef.current = visibilityScope;
  async function toggleListVisibility() {
    setVisibilityBusy(true);
    setError("");
    try {
      const rows = await matchingRows();
      if (visibilityScopeRef.current !== visibilityScope || !rows.length)
        return;
      setBrowseVisibility((previous) => {
        const show = !rows.some(
          (row) => previous.all !== Object.hasOwn(previous.exceptions, row.id),
        );
        if (
          !overview.candidates.length &&
          !filter &&
          !kind.length &&
          !dates.from &&
          !dates.to
        )
          return { all: show, exceptions: {} };
        const exceptions = { ...previous.exceptions };
        for (const row of rows) {
          if (show === previous.all) delete exceptions[row.id];
          else exceptions[row.id] = row.entry;
        }
        return { ...previous, exceptions };
      });
      setNotice(`已更新当前列表 ${rows.length} 条轨迹的地图显示`);
    } catch (e) {
      setError(message(e));
    } finally {
      setVisibilityBusy(false);
    }
  }
  const [batchSelecting, setBatchSelecting] = useState(false);
  const batchRequest = useRef(0);
  function clearBatch(exit = false) {
    batchRequest.current++;
    setBatchSelecting(false);
    setBatch({});
    if (exit) setBatchMode(false);
  }
  function toggleBatchEntry(entry: OverviewEntry) {
    setBatch((old) => {
      const next = { ...old };
      if (Object.hasOwn(next, entry.id)) delete next[entry.id];
      else next[entry.id] = entry.entry;
      return next;
    });
  }
  async function selectAllMatching(checked = true) {
    const request = ++batchRequest.current;
    const scope = visibilityScope;
    setBatchSelecting(true);
    try {
      const rows = await matchingRows();
      if (
        request !== batchRequest.current ||
        scope !== visibilityScopeRef.current
      )
        return;
      setBatch((old) => {
        const next = { ...old };
        for (const row of rows) {
          if (checked) next[row.id] = row.entry;
          else delete next[row.id];
        }
        return next;
      });
    } catch (e) {
      if (request === batchRequest.current) setError(message(e));
    } finally {
      if (request === batchRequest.current) setBatchSelecting(false);
    }
  }
  const visible = overview.list.data?.entries ?? emptyEntries;
  const hasVisibilityExceptions = useMemo(
    () => Object.keys(browseVisibility.exceptions).length > 0,
    [browseVisibility.exceptions],
  );
  const needsVisibilityRows =
    hasVisibilityExceptions &&
    (overview.list.data?.total ?? 0) > visible.length;
  const visibilityRows = useQuery({
    ...matchingRowsQuery,
    enabled:
      listVisible &&
      !!currentPage &&
      (needsVisibilityRows ||
        (batchMode && currentPage.total > visible.length)),
  });
  const visibilityPending =
    overview.list.isFetching ||
    (needsVisibilityRows && visibilityRows.isPending);
  const batchEntries =
    (overview.list.data?.total ?? 0) > visible.length
      ? visibilityRows.data
      : visible;
  const batchPending =
    overview.list.isFetching ||
    ((overview.list.data?.total ?? 0) > visible.length &&
      visibilityRows.isPending);

  return {
    browseVisibility,
    selectedVisible,
    toggleBrowse,
    visible,
    visibilityRows,
    visibilityPending,
    visibilityBusy,
    toggleListVisibility,
    batch,
    setBatch,
    batchMode,
    setBatchMode,
    batchSelecting,
    batchEntries,
    batchPending,
    clearBatch,
    toggleBatchEntry,
    selectAllMatching,
  };
}
export type LibrarySelection = ReturnType<typeof useLibrarySelection>;
