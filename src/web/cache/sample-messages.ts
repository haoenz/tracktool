import type { OverviewEntry } from "../../shared/overview.js";
import type { SpeedMode, SpeedViewport } from "../../shared/speed-chart.js";
import type { TrackAnalysis } from "../../shared/track-analysis.js";
import type { TrackGeoJSON } from "../../shared/map.js";

export interface AnalysisTask {
  op: "analysis";
  archive: string;
  entry: OverviewEntry;
  budget: number;
  mode: SpeedMode;
  viewport?: SpeedViewport;
}

export type SampleTask =
  { op: "geometry"; archive: string; entry: OverviewEntry } | AnalysisTask;
export type SampleOutput<T extends SampleTask> = T extends { op: "geometry" }
  ? TrackGeoJSON
  : TrackAnalysis;

export type SampleResponse<T extends SampleTask = SampleTask> =
  { value: SampleOutput<T>; hit?: boolean } | undefined;
