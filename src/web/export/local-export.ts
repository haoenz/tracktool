import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import type { CollectionOptions } from "../../shared/collection-export.js";
import type { OverviewStatus } from "../../shared/overview.js";
import { pointLimit } from "../../shared/packed.js";
import { readyCatalog, subscribeCatalog } from "../cache/track-cache.js";
import { matchesCatalog } from "../cache/catalog.js";
import type { LightJob, LightResult } from "./lightweight-messages.js";

function prepare(job: LightJob, signal: AbortSignal) {
  return new Promise<LightResult | null>((resolve, reject) => {
    signal.throwIfAborted();
    const worker = new Worker(
      new URL("./lightweight.worker.ts", import.meta.url),
      { type: "module" },
    );
    const finish = (result: LightResult | null) => {
      worker.terminate();
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      resolve(result);
    };
    const abort = () => {
      reject(signal.reason);
      finish(null);
    };
    const timeout = setTimeout(() => finish(null), 60_000);
    signal.addEventListener("abort", abort, { once: true });
    worker.onerror = worker.onmessageerror = () => finish(null);
    worker.onmessage = ({ data }: MessageEvent<LightResult | null>) =>
      finish(data);
    worker.postMessage(job);
  });
}

export function useLocalExport(
  status: OverviewStatus | undefined,
  options: CollectionOptions | undefined,
  entries?: string[],
) {
  const catalog = useSyncExternalStore(subscribeCatalog, readyCatalog);
  const eligible =
    !!options?.lightweight &&
    !!options.categories.length &&
    status?.state === "ready" &&
    !status.updating &&
    matchesCatalog(catalog, status);
  const result = useQuery({
    queryKey: [
      "local-kml",
      eligible ? catalog?.version : null,
      options,
      entries,
    ],
    enabled: eligible,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!eligible || !options || !catalog) return null;
      await new Promise((resolve) => setTimeout(resolve, 220));
      signal.throwIfAborted();
      const selected = entries && new Set(entries);
      const rows = selected
        ? catalog.entries.filter((row) => selected.has(row.entry))
        : catalog.entries;
      if (selected && rows.length !== selected.size) return null;
      const matching = rows.filter((e) =>
        options.categories.some((kind) => kind === e.kind),
      );
      if (matching.some((row) => row.error || row.points > pointLimit))
        return null;
      return prepare(
        { archiveId: catalog.archiveId, rows: matching, options },
        signal,
      );
    },
  });
  return {
    pending: eligible && result.isPending,
    data: eligible ? result.data : undefined,
  };
}
