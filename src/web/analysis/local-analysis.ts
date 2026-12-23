import { MiB, preferences } from "../cache/cache-options.js";
import type { OverviewEntry } from "../../shared/overview.js";
import type { SpeedViewport, SpeedMode } from "../../shared/speed-chart.js";
import type { TrackAnalysis } from "../../shared/track-analysis.js";
import { api } from "../api/api.js";
import { sampleSource } from "../cache/track-cache.js";
import { runSampleTask } from "../cache/sample-tasks.js";

export async function loadAnalysis(
  entry: OverviewEntry,
  signal: AbortSignal,
  mode: SpeedMode = "auto",
  viewport?: SpeedViewport,
) {
  const source = sampleSource(entry);
  if (source) {
    const data = await runSampleTask(
      {
        ...source,
        op: "analysis",
        mode,
        viewport,
        budget: preferences.tracks * MiB,
      },
      signal,
    );
    if (data && sampleSource(entry)?.archive === source.archive) return data;
  }
  signal.throwIfAborted();
  const params = new URLSearchParams({ sha256: entry.sha256 });
  if (mode === "derived" || viewport) params.set("source", mode);
  if (viewport) {
    params.set("axis", viewport.axis);
    params.set("pixels", String(viewport.pixels));
  }
  return api<TrackAnalysis>(
    `/api/tracks/${encodeURIComponent(entry.id)}/analysis?${params}`,
    undefined,
    signal,
  );
}
