import { compareOverviewEntries } from "../shared/overview.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type {
  OverviewCrs,
  OverviewEntry,
  OverviewStatus,
} from "../shared/overview.js";
import type { TrackGeoJSON, SelectedTrack } from "../shared/map.js";
import type { MapState } from "../shared/map-state.js";
import { api } from "./api.js";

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
) {
  const [version, setVersion] = useState<string>();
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
    // Poll fast only while the cache is being built; a ready library only
    // needs a low-frequency check for changes made outside this tab.
    refetchInterval: active
      ? (query) =>
          query.state.data?.state === "building" || query.state.data?.updating
            ? 1000
            : 10_000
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
    [kind, version, dates.from, dates.to, dates.sort, browseCandidates],
  );
  // A temporary map scope must not reset the original list's filters or page.
  const listSearch = mapScope?.search ?? queryText;
  const listKind = mapScope?.kind ?? kind;
  const listDates = mapScope?.dates ?? dates;
  const listVersion = version ?? query.data?.version;
  // Candidate selections are paged and "select all" walks every page; fetch
  // the whole candidate set once and slice locally instead of per page.
  const candidateCache = useRef<
    { key: string; entries: OverviewEntry[] } | undefined
  >(undefined);
  async function fetchEntries(
    params: Record<string, string>,
    signal?: AbortSignal,
  ): Promise<OverviewEntries> {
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
      collected.sort((a, b) =>
        compareOverviewEntries(a, b, params.sort ?? "date-desc"),
      );
      entries = collected;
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
  const matching = useQuery({
    queryKey: ["overview-candidates", listVersion, id],
    enabled: active && !!listVersion && !!id,
    queryFn: ({ signal }) =>
      api<OverviewEntries>(
        `/api/overview/entries?${new URLSearchParams({ version: listVersion!, ids: id })}`,
        undefined,
        signal,
      ),
    retry: (count, error) => count < 2 && !error.message.includes("版本已过期"),
    retryDelay: (attempt) => Math.min(500 * 2 ** attempt, 2000),
  });
  const detail = useQuery({
    queryKey: ["overview-detail", listVersion, id],
    enabled: active && !!listVersion && !!id,
    queryFn: ({ signal }) =>
      api<OverviewDetail>(
        `/api/overview/entries/${encodeURIComponent(id)}/geometry?version=${listVersion}`,
        undefined,
        signal,
      ),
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
  const selected =
    matching.data?.entries.find((e) => e.id === id) ?? detail.data?.entry;
  const selectedTrack: SelectedTrack | undefined = detail.data
    ? {
        entry: detail.data.entry.entry,
        sha256: detail.data.entry.sha256,
        points: detail.data.entry.points,
        geojson: detail.data.geometry,
      }
    : undefined;
  // An expired version is replaced from status, never retried in a tight request loop.
  const recovery = useRef("");
  useEffect(() => {
    const error = list.error ?? matching.error ?? detail.error;
    if (
      error?.message.includes("版本已过期") &&
      recovery.current !== listVersion
    ) {
      recovery.current = listVersion ?? "";
      setVersion(undefined);
      void query.refetch();
    }
  }, [list.error, matching.error, detail.error, listVersion]);
  return {
    query,
    list,
    detail,
    selected,
    selectedTrack,
    id,
    setId,
    candidates,
    setCandidates,
    listSearch,
    fetchEntries,
    matching,
    offset,
    setOffset,
    version: listVersion,
    tileError,
    setTileError,
    loading,
    setLoading,
    published: useCallback((next: string) => {
      setVersion(next);
      setTileError("");
    }, []),
    retry: async () => {
      setTileError("");
      await api(`/api/overview/retry?crs=${crs}`, {});
      await query.refetch();
    },
  };
}
