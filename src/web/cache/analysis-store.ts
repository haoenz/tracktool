import { ANALYSIS_PARAMS } from "../../shared/analyze-track.js";
import { analyzeSamples } from "../../shared/analyze-samples.js";
import {
  resultSchema,
  speedProfileSchema,
} from "../../shared/analysis-schema.js";
import type { TrackAnalysis } from "../../shared/track-analysis.js";
import { localRead, localWrite } from "./local-store.js";
import {
  analysisPrefix,
  gunzip,
  readSamples,
  sampleHash,
  samplesKey,
} from "./sample-store.js";
import type { OverviewEntry } from "../../shared/overview.js";
import type { SpeedMode, SpeedViewport } from "../../shared/speed-chart.js";
export interface AnalysisTask {
  op: "analysis";
  archive: string;
  entry: OverviewEntry;
  budget: number;
  mode: SpeedMode;
  viewport?: SpeedViewport;
}

const limit = 8 * 1024 ** 2;
const params = JSON.stringify(ANALYSIS_PARAMS);

async function restore(key: string, profile: boolean) {
  const item = await localRead("tracks", key);
  if (!item) return;
  const { identity, result } = JSON.parse(
    new TextDecoder().decode(await gunzip(item.data, limit)),
  );
  if (identity !== key + params) return;
  return (profile ? speedProfileSchema : resultSchema).parse(result);
}

async function save(
  key: string,
  source: string,
  result: TrackAnalysis,
  budget: number,
) {
  if (!budget || typeof CompressionStream === "undefined") return;
  const json = new Blob([JSON.stringify({ identity: key + params, result })]);
  if (json.size > limit) return;
  const data = await new Response(
    json.stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
  await localWrite("tracks", budget, [{ key, data }], [], undefined, source);
}

export async function cachedAnalysis(task: AnalysisTask) {
  const { archive, entry, mode, viewport, budget } = task;
  const hash = await sampleHash(archive, entry.sha256, true);
  if (!hash) return;
  const key =
    analysisPrefix(archive) +
    hash +
    "/" +
    mode +
    "/" +
    (viewport ? viewport.axis + "/" + viewport.pixels : "full");
  // Cache failures must never suppress an available local calculation.
  const hit = await restore(key, !!viewport).catch(() => undefined);
  if (hit && hit.points === entry.sampling?.points)
    return { value: hit, hit: true };
  const samples = await readSamples(
    archive,
    entry.sha256,
    mode === "auto" ? "all" : "analysis",
    true,
    hash,
  );
  if (!samples) return;
  const value = analyzeSamples(samples, mode, viewport);
  await save(key, samplesKey(archive, hash), value, budget).catch(() => {});
  return { value, hit: false };
}
