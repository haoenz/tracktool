import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { CatalogSummary } from "../../shared/map.js";
import { api } from "../api/api.js";
import type { Overview, MapError } from "./map-types.js";
import { message } from "../lib/error-message.js";

export function useMapArchive(
  initialArchive: string,
  setError: MapError,
  setNotice: (text: string) => void,
) {
  const operations = useRef(0);
  const queryClient = useQueryClient();
  const [catalog, setCatalog] = useState<CatalogSummary>();
  const [catalogError, setCatalogError] = useState("");
  const [busy, setBusy] = useState(false);
  const openArchive = async (path = initialArchive) => {
    const sequence = ++operations.current;
    setBusy(true);
    setError((previous) =>
      previous === `轨迹库读取失败：${catalogError}` ? "" : previous,
    );
    setCatalogError("");
    try {
      const data = await api<CatalogSummary>("/api/archive", {
        path,
        summary: true,
      });
      if (sequence !== operations.current) return;
      setCatalog(data);
    } catch (e) {
      if (sequence !== operations.current) return;
      const text = message(e);
      setError(`轨迹库读取失败：${text}`);
      setCatalogError(text);
    } finally {
      if (sequence === operations.current) setBusy(false);
    }
  };
  useEffect(() => {
    if (initialArchive) void openArchive(initialArchive);
    return () => {
      operations.current++;
    };
  }, []);
  useEffect(() => {
    if (!catalogError) return;
    // Reconnect only retries this read; user mutations are never replayed.
    const retry = () => void openArchive();
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [catalogError]);
  const refreshCatalog = async (
    changed: Overview["changed"],
    path: string,
    options?: { quiet?: boolean; entryId?: string },
  ) => {
    if (
      catalog &&
      path !== catalog.archive &&
      path.replace(/[/\\]archive\.sqlite3$/, "") !==
        catalog.archive.replace(/[/\\]archive\.sqlite3$/, "")
    ) {
      throw new Error(
        "该处理记录来自其他轨迹库；当前网页只使用后台配置的轨迹库。",
      );
    }
    if (!catalog) {
      await openArchive(initialArchive);
      return;
    }
    changed(options?.entryId);
    void queryClient.invalidateQueries({ queryKey: ["overview"] });
    void queryClient.invalidateQueries({ queryKey: ["track-history"] });
    void queryClient.invalidateQueries({ queryKey: ["collection-sizes"] });
    void queryClient.invalidateQueries({ queryKey: ["prepare-export"] });
    // Inactive edit snapshots must not seed the next edit with a pre-restore version.
    queryClient.removeQueries({ queryKey: ["track-detail"], type: "inactive" });
    const next = await api<CatalogSummary>("/api/archive", {
      path: catalog.archive,
      summary: true,
    });
    setCatalog((previous) =>
      previous?.archiveId === next.archiveId &&
      previous.revision > next.revision
        ? previous
        : next,
    );
    if (!options?.quiet) setNotice("轨迹库已刷新；当前地图选择已保留。");
  };

  return {
    initialArchive,
    catalog,
    catalogError,
    busy,
    openArchive,
    refreshCatalog,
  };
}
export type MapArchive = ReturnType<typeof useMapArchive>;
