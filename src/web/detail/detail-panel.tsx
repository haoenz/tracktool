import type { AnalysisOverlay } from "../analysis/analysis-overlay.js";
import type { ReactNode } from "react";
import type { OverviewEntry } from "../../shared/overview.js";
import type { AnalysisSample } from "../../shared/track-analysis.js";
import { Button } from "../components/controls/button.js";
import { LoadingPlaceholder } from "../components/loading-feedback.js";
import { TrackInsights } from "../analysis/track-insights.js";

/** Detail shell: loading/error states, the insights frame and its editor slot. */
export function DetailPanel({
  hidden,
  editing,
  entry,
  scope,
  insightsActive,
  onOverlay,
  onSample,
  error,
  onRetry,
  children,
  editor,
  dialog,
}: {
  hidden: boolean;
  editing: boolean;
  entry?: OverviewEntry;
  scope: string;
  insightsActive: boolean;
  onOverlay: (value: AnalysisOverlay | undefined) => void;
  onSample?: (sample?: AnalysisSample) => void;
  error?: Error;
  onRetry: () => void;
  children: ReactNode;
  editor?: ReactNode;
  dialog?: ReactNode;
}) {
  return (
    <section hidden={hidden}>
      <div role="region" aria-label="轨迹详情">
        <div className="track-summary" hidden={editing}>
          {!entry && !error && (
            <LoadingPlaceholder
              active={!hidden && !editing}
              variant="detail"
              label="正在读取轨迹详情…"
            />
          )}
          {error && (
            <p role="alert">
              {error.message}
              <Button size="sm" onClick={onRetry}>
                重试详情
              </Button>
            </p>
          )}
          {entry && (
            <TrackInsights
              key={scope + ":" + entry.id + ":" + entry.sha256}
              entry={entry}
              scope={scope}
              active={insightsActive}
              onOverlay={onOverlay}
              onSample={onSample}
            >
              {children}
            </TrackInsights>
          )}
        </div>
        {editor}
        {dialog}
      </div>
    </section>
  );
}
