import { filterOverview, sortOverview } from "../../shared/overview-query.js";
import {
  currentCatalog,
  waitForCachedCatalog,
  cachedEntry,
  localDetail,
  watchGeometry,
} from "../cache/track-cache.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
  CurrentOverviewDetail,
  OverviewCrs,
  OverviewEntry,
  OverviewStatus,
} from "../../shared/overview.js";
import type {
  CatalogSummary,
  TrackGeoJSON,
  SelectedTrack,
} from "../../shared/map.js";
import type { MapState } from "../../shared/map-state.js";
import { api } from "../api/api.js";

export interface OverviewEntries {
  version: string;
  total: number;
  entries: OverviewEntry[];
}
export interface OverviewDetail {
  version: string;
  crs: "wgs84";
  entry: OverviewEntry;
  geometry: TrackGeoJSON;
}
export interface OverviewListScope {
  search: string;
  kind: string[];
  dates: { from: string; to: string; sort: string };
  candidates: string[];
  offset: number;
}
export function rememberedCamera(
  archive: string,
): MapState["camera"] | undefined {
  try {
    const v = JSON.parse(
      sessionStorage.getItem(`tracktool-browse:${archive}`) ?? "null",
    ) as MapState["camera"] | null;
    if (
      v &&
      Array.isArray(v.center) &&
      v.center.length === 2 &&
      v.center.every(Number.isFinite) &&
      Math.abs(v.center[1]!) <= 85 &&
      Number.isFinite(v.zoom) &&
      v.zoom >= 0 &&
      v.zoom <= 18
    )
      return v;
  } catch {
    /* Storage may be disabled. */
  }
}
export function rememberCamera(archive: string, camera: MapState["camera"]) {
  try {
    sessionStorage.setItem(
      `tracktool-browse:${archive}`,
      JSON.stringify(camera),
    );
  } catch {
    /* Optional session persistence. */
  }
}
export function useOverview(
  crs: OverviewCrs,
  search: string,
  kind: string[],
  active = true,
  dates: { from: string; to: string; sort: string } = {
    from: "",
    to: "",
    sort: "date-desc",
  },
  mapScope?: OverviewListScope,
  catalog?: CatalogSummary,
) {
  const [tileVersion, setTileVersion] = useState<string>();
  const [change, setChange] = useState({ serial: 0, id: "" });
  const changed = useCallback(
    (entryId = "") =>
      setChange((previous) => ({ serial: previous.serial + 1, id: entryId })),
    [],
  );
  const behind = (status?: OverviewStatus) =>
    !!catalog &&
    catalog.archiveId === status?.archiveId &&
    catalog.revision > (status.revision ?? -1);
  const [id, setId] = useState("");
  const [browseCandidates, setCandidates] = useState<string[]>([]);
  const [browseOffset, setOffset] = useState(0);
  const candidates = mapScope?.candidates ?? browseCandidates;
  const offset = mapScope?.offset ?? browseOffset;
  const [queryText, setQueryText] = useState(search);
  const [tileError, setTileError] = useState("");
  const [loading, setLoading] = useState(false);
  const query = useQuery({
    queryKey: ["overview", crs],
    enabled: active,
    queryFn: ({ signal }) =>
      api<OverviewStatus>(`/api/overview?crs=${crs}`, undefined, signal),
    refetchInterval: active
      ? ({ state: { data, dataUpdateCount } }) => {
          // Check short cold builds early, then settle at one check per second.
          if (data?.state === "building")
            return Math.min(1000, 250 * Math.max(1, dataUpdateCount));
          return data?.updating || (data?.state === "ready" && behind(data))
            ? 1000
            : 10_000;
        }
      : false,
    retry: (count, error) => count < 2 && !error.message.includes("版本已过期"),
    retryDelay: (attempt) => Math.min(500 * 2 ** attempt, 2000),
  });
  useEffect(() => {
    const timer = setTimeout(() => {
      setQueryText(search);
      setOffset(0);
    }, 200);
    return () => clearTimeout(timer);
  }, [search]);
  useEffect(
    () => setOffset(0),
    [
      kind,
      query.data?.version,
      dates.from,
      dates.to,
      dates.sort,
      browseCandidates,
    ],
  );
  // A temporary map scope must not reset the original list's filters or page.
  const listSearch = mapScope?.search ?? queryText;
  const listKind = mapScope?.kind ?? kind;
  const listDates = mapScope?.dates ?? dates;
  // Rows and detail can switch as soon as the manifest is published. Tiles
  // finish separately and may be delayed by a slow or failed tile request.
  const listVersion = query.data?.version;
  useEffect(() => {
    if (active && query.data?.version) return watchGeometry(query.data);
  }, [active, listVersion]);
  const localRows = useRef<{ key: string; rows: OverviewEntry[] } | undefined>(
    undefined,
  );
  function localMatching(params: Record<string, string>) {
    const data = currentCatalog(query.data);
    if (!data || data.version !== params.version) return;
    const {
      q = "",
      from = "",
      to = "",
      sort = "date-desc",
      kinds = "[]",
    } = params;
    const key = JSON.stringify([
      data.version,
      q,
      from,
      to,
      sort,
      kinds,
      candidates,
    ]);
    if (localRows.current?.key !== key) {
      localRows.current = {
        key,
        rows: filterOverview(
          data.entries,
          { q, from, to, sort, kinds: JSON.parse(kinds) as string[] },
          candidates.length ? new Set(candidates) : undefined,
        ),
      };
    }
    return localRows.current.rows;
  }
  // Candidate selections are paged and "select all" walks every page; fetch
  // the whole candidate set once and slice locally instead of per page.
  const candidateCache = useRef<
    { key: string; entries: OverviewEntry[] } | undefined
  >(undefined);
  useEffect(() => {
    localRows.current = undefined;
    candidateCache.current = undefined;
  }, [listVersion]);
  async function fetchEntries(
    params: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<OverviewEntries> {
    await waitForCachedCatalog();
    signal?.throwIfAborted();
    const rows = localMatching(params);
    if (rows) {
      const start = Number(params.offset ?? 0);
      return {
        version: params.version!,
        total: rows.length,
        entries: rows.slice(start, start + Number(params.limit ?? 50)),
      };
    }
    const fetch = (query: Record<string, string>) =>
      api<OverviewEntries>(
        `/api/overview/entries?${new URLSearchParams(query)}`,
        undefined,
        signal,
      );
    if (!candidates.length) return fetch(params);
    const { offset: _offset, limit: _limit, ...identity } = params;
    void _offset;
    void _limit;
    const key = JSON.stringify([identity, candidates]);
    let entries =
      candidateCache.current?.key === key
        ? candidateCache.current.entries
        : undefined;
    if (!entries) {
      const collected: OverviewEntry[] = [];
      const chunks: string[][] = [];
      for (let i = 0; i < candidates.length; i += 100)
        chunks.push(candidates.slice(i, i + 100));
      // Keep large selections fast without flooding the local server.
      for (let i = 0; i < chunks.length; i += 4) {
        const results = await Promise.all(
          chunks.slice(i, i + 4).map((ids) =>
            fetch({
              ...params,
              ids: ids.join(","),
              offset: "0",
              limit: "100",
            }),
          ),
        );
        for (const result of results) collected.push(...result.entries);
      }
      entries = sortOverview(collected, params.sort ?? "date-desc");
      candidateCache.current = { key, entries };
    }
    const offset = Number(params.offset ?? 0);
    return {
      version: params.version!,
      total: entries.length,
      entries: entries.slice(offset, offset + Number(params.limit ?? 50)),
    };
  }
  const list = useQuery<OverviewEntries>({
    queryKey: [
      "overview-entries",
      listVersion,
      listSearch,
      listKind,
      offset,
      listDates,
      candidates,
    ],
    enabled: active && !!listVersion,
    // Retain the last page when only the overview version changes. Filters,
    // candidates and pagination must never show another scope's old rows.
    placeholderData: (previous, previousQuery) =>
      previousQuery &&
      JSON.stringify(previousQuery.queryKey.slice(2)) ===
        JSON.stringify([listSearch, listKind, offset, listDates, candidates])
        ? previous
        : undefined,
    queryFn: ({ signal }) =>
      fetchEntries(
        {
          version: listVersion!,
          q: listSearch,
          kinds: JSON.stringify(listKind),
          ...listDates,
          offset: String(offset),
          limit: "50",
        },
        signal,
      ),
    retry: (count, error) => count < 2 && !error.message.includes("版本已过期"),
    retryDelay: (attempt) => Math.min(500 * 2 ** attempt, 2000),
  });
  // A write can complete before even the catalog summary reaches this tab.
  // Key by write as well as entry so a slower, earlier read cannot win.
  const requested = !!id && (change.id === id || behind(query.data));
  const current = useQuery({
    queryKey: [
      "overview-current",
      catalog?.archiveId,
      requested ? id : "",
      change.serial,
    ],
    enabled: active && requested,
    queryFn: ({ signal }) =>
      api<CurrentOverviewDetail>(
        `/api/overview/entries/${encodeURIComponent(id)}/current`,
        undefined,
        signal,
      ),
    staleTime: Infinity,
    gcTime: 0,
    retry: 1,
  });
  const caughtUp =
    !!current.data &&
    current.data.archiveId === query.data?.archiveId &&
    current.data.revision <= (query.data.revision ?? -1);
  const waitForManifest =
    requested && !caughtUp && (!current.isError || behind(query.data));
  const matching = useQuery({
    queryKey: ["overview-candidates", listVersion, id],
    enabled: active && !!listVersion && !!id && !waitForManifest,
    queryFn: ({ signal }) => {
      const match = cachedEntry(listVersion!, id);
      if (match) return { version: listVersion!, total: 1, entries: [match] };
      return api<OverviewEntries>(
        `/api/overview/entries?${new URLSearchParams({ version: listVersion!, ids: id })}`,
        undefined,
        signal,
      );
    },
    retry: (count, error) => count < 2 && !error.message.includes("版本已过期"),
    retryDelay: (attempt) => Math.min(500 * 2 ** attempt, 2000),
  });
  const detail = useQuery({
    queryKey: ["overview-detail", listVersion, id],
    enabled: active && !!listVersion && !!id && !waitForManifest,
    queryFn: async ({ signal }) => {
      // A later revision may already contain another edit to the same track.
      if (
        caughtUp &&
        current.data?.geometry &&
        current.data.revision === query.data?.revision
      ) {
        const { crs, entry, geometry } = current.data;
        return { version: listVersion!, crs, entry, geometry };
      }
      const cached = await localDetail(listVersion!, id, signal);
      if (cached) return cached;
      return api<OverviewDetail>(
        `/api/overview/entries/${encodeURIComponent(id)}/geometry?version=${listVersion}`,
        undefined,
        signal,
      );
    },
    retry: (count, error) => count < 2 && !error.message.includes("版本已过期"),
    retryDelay: (attempt) => Math.min(500 * 2 ** attempt, 2000),
  });
  const loggedErrors = useRef(new Map<string, string>());
  useEffect(() => {
    for (const [resource, error] of [
      ["overview", query.error],
      ["list", list.error],
      ["matching", matching.error],
      ["detail", detail.error],
    ] as const) {
      if (!error) {
        loggedErrors.current.delete(resource);
        continue;
      }
      if (loggedErrors.current.get(resource) === error.message) continue;
      loggedErrors.current.set(resource, error.message);
      console.warn("[轨迹资源]", { resource, error });
    }
  }, [query.error, list.error, matching.error, detail.error]);
  const useCurrent =
    waitForManifest || (!!current.data && !detail.data && !detail.error);
  const selectedDetail = useCurrent ? current.data : detail.data;
  const selected =
    selectedDetail?.entry ??
    (useCurrent ? undefined : matching.data?.entries.find((e) => e.id === id));
  const selectedTrack = useMemo<SelectedTrack | undefined>(
    () =>
      selectedDetail?.geometry
        ? {
            entry: selectedDetail.entry.entry,
            sha256: selectedDetail.entry.sha256,
            points: selectedDetail.entry.points,
            geojson: selectedDetail.geometry,
          }
        : undefined,
    [selectedDetail],
  );
  const replacement =
    waitForManifest || tileVersion !== listVersion ? selectedTrack : undefined;
  useEffect(() => {
    if (change.id === id && caughtUp && (detail.data || detail.error))
      setChange((prev) => (prev === change ? { ...prev, id: "" } : prev));
  }, [change, id, caughtUp, detail.data, detail.error]);
  // An expired version is replaced from status, never retried in a tight request loop.
  const recovery = useRef("");
  useEffect(() => {
    const error = list.error ?? matching.error ?? detail.error;
    if (
      error?.message.includes("版本已过期") &&
      recovery.current !== listVersion
    ) {
      recovery.current = listVersion ?? "";
      setTileVersion(undefined);
      void query.refetch();
    }
  }, [list.error, matching.error, detail.error, listVersion]);
  return {
    query,
    list,
    changed,
    replacement,
    selectedDetail,
    detailError:
      (useCurrent ? current.error : (detail.error ?? matching.error)) ??
      undefined,
    retryDetail: () => {
      if (requested) void current.refetch();
      else {
        void detail.refetch();
        void matching.refetch();
      }
    },
    selected,
    selectedTrack,
    id,
    setId,
    candidates,
    setCandidates,
    listSearch,
    fetchEntries,
    localMatching,
    offset,
    setOffset,
    version: listVersion,
    tileError,
    setTileError,
    loading,
    setLoading,
    published: useCallback((next: string) => {
      setTileVersion(next);
      setTileError("");
    }, []),
    retry: async () => {
      setTileError("");
      await api(`/api/overview/retry?crs=${crs}`, {});
      await query.refetch();
    },
  };
}
