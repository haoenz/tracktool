import type {
  AnalysisMetric,
  AnalysisSample,
  TrackAnalysis,
} from "../../shared/track-analysis.js";

export type AnalysisOverlay = {
  key: string;
  metric: AnalysisMetric | "original";
  analysis: TrackAnalysis;
  fullSpeedRange: boolean;
  sample?: AnalysisSample;
};
