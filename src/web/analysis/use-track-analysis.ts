import { loadAnalysis } from "./local-analysis.js";
import { ANALYSIS_VERSION } from "../../shared/track-analysis.js";
import type { SpeedMode } from "../../shared/speed-chart.js";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { OverviewEntry } from "../../shared/overview.js";

export function useTrackAnalysis(
  entry: OverviewEntry,
  scope: string,
  active: boolean,
) {
  const [selection, setSelection] = useState<SpeedMode>("auto");
  const queryOptions = { staleTime: Infinity, gcTime: 60_000, retry: 1 };
  const query = useQuery({
    ...queryOptions,
    queryKey: ["track-analysis", ANALYSIS_VERSION, scope, entry.sha256],
    queryFn: ({ signal }) => loadAnalysis(entry, signal),
    enabled: active,
  });
  // Availability belongs to the original analysis, even while showing calculated speeds.
  const canSwitch =
    query.data?.speed_source === "recorded" ||
    query.data?.speed_source === "mixed";
  const requested = canSwitch && selection === "derived";
  const derived = useQuery({
    ...queryOptions,
    queryKey: [
      "track-analysis",
      ANALYSIS_VERSION,
      scope,
      entry.sha256,
      "derived",
    ],
    queryFn: ({ signal }) => loadAnalysis(entry, signal, "derived"),
    enabled: active && requested,
  });
  const speedMode: SpeedMode = requested && derived.data ? "derived" : "auto";
  const data = speedMode === "derived" ? derived.data : query.data;
  return {
    data,
    query,
    canSwitch,
    requested,
    derived,
    speedMode,
    setSelection,
  };
}
