import { metricRange, type ProfileAxis } from "../../shared/speed-chart.js";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "../components/controls/button.js";
import {
  LoadingFeedback,
  LoadingPlaceholder,
} from "../components/loading-feedback.js";
import type { OverviewEntry } from "../../shared/overview.js";
import type {
  AnalysisMetric,
  AnalysisSample,
} from "../../shared/track-analysis.js";
import { formatNumber, formatDate, metricUnit } from "./analysis-format.js";
import { ProfileChart } from "./profile-chart.js";
import { SpeedChart } from "./speed-chart.js";
import { useTrackAnalysis } from "./use-track-analysis.js";
import { MetricStats, DataQuality } from "./track-stats.js";
import { TrackSummary } from "./track-summary.js";
import type { AnalysisOverlay } from "./analysis-overlay.js";

export function TrackInsights({
  entry,
  scope,
  active,
  onOverlay,
  onSample,
  children,
}: {
  entry: OverviewEntry;
  scope: string;
  active: boolean;
  onOverlay: (value: AnalysisOverlay | undefined) => void;
  onSample?: (sample?: AnalysisSample) => void;
  children: ReactNode;
}) {
  const [metric, setMetric] = useState<AnalysisMetric>("altitude");
  const [axis, setAxis] = useState<ProfileAxis>("distance");
  const [fullSpeedRange, setFullSpeedRange] = useState(false);
  const [overlay, setOverlay] = useState<AnalysisMetric | "original">(
    "original",
  );
  const [hover, setHover] = useState<AnalysisSample>();

  const {
    data,
    query,
    canSwitch,
    requested,
    derived,
    speedMode,
    setSelection,
  } = useTrackAnalysis(entry, scope, active);
  useEffect(() => {
    onOverlay(
      active && data
        ? {
            key: entry.id + entry.sha256,
            metric: overlay,
            analysis: data,
            fullSpeedRange,
          }
        : undefined,
    );
    return () => onOverlay(undefined);
  }, [
    active,
    data,
    entry.id,
    entry.sha256,
    overlay,
    fullSpeedRange,
    onOverlay,
  ]);
  useEffect(() => {
    onSample?.(hover);
  }, [hover, onSample]);
  const currentAxis = data?.time_complete ? axis : "distance";
  const range = data && metricRange(data, metric, fullSpeedRange);
  const overlayRange =
    data && overlay !== "original"
      ? metricRange(data, overlay, fullSpeedRange)
      : undefined;
  const clipped =
    data?.speed_range && data.speed_range.full_max > data.speed_range.max;
  return (
    <>
      <TrackSummary
        entry={entry}
        scope={scope}
        active={active}
        data={data}
        fetching={query.isFetching}
        failed={query.isError}
      />
      {children}
      {!data && !query.isError && (
        <section
          className="track-analysis"
          aria-label="轨迹分析"
          aria-busy="true"
        >
          <h3>轨迹分析</h3>
          <LoadingPlaceholder
            active={active}
            variant="chart"
            label="正在计算轨迹统计…"
            hint="轨迹统计仍在计算，耗时取决于轨迹点数。"
          />
        </section>
      )}
      {query.error && (
        <div role="alert">
          统计计算失败：{query.error.message}
          <Button size="sm" onClick={() => void query.refetch()}>
            重试统计
          </Button>
        </div>
      )}
      {data && (
        <>
          <section className="track-analysis" aria-label="轨迹分析">
            <div className="analysis-heading">
              <h3>轨迹分析</h3>
              <div
                className="analysis-switch"
                role="group"
                aria-label="图表指标"
              >
                {(["altitude", "speed"] as const).map((value) => (
                  <Button
                    key={value}
                    size="sm"
                    variant="ghost"
                    aria-pressed={metric === value}
                    onClick={() => {
                      setMetric(value);
                      setHover(undefined);
                    }}
                  >
                    {value === "altitude" ? "海拔" : "速度"}
                  </Button>
                ))}
              </div>
            </div>
            <MetricStats metric={metric} data={data} />
            {metric === "speed" && canSwitch && (
              <>
                <div className="analysis-chart-controls">
                  <span>速度来源</span>
                  <div
                    className="analysis-switch"
                    role="group"
                    aria-label="速度来源"
                    aria-busy={requested && derived.isFetching}
                  >
                    {(["auto", "derived"] as const).map((mode) => (
                      <Button
                        key={mode}
                        size="sm"
                        variant="ghost"
                        aria-pressed={speedMode === mode}
                        disabled={
                          mode === "derived" &&
                          (data.max_kmh === null || derived.isFetching)
                        }
                        onClick={() => {
                          setHover(undefined);
                          setSelection(mode);
                          if (
                            mode === "derived" &&
                            requested &&
                            derived.isError
                          )
                            void derived.refetch();
                        }}
                      >
                        {mode === "auto" ? "轨迹自带" : "坐标计算"}
                      </Button>
                    ))}
                  </div>
                </div>
                <LoadingFeedback
                  active={requested && derived.isFetching}
                  label="正在计算坐标速度…"
                />
                {requested && derived.isError && (
                  <p role="alert">
                    坐标速度计算失败，仍显示轨迹自带速度。可再次点击“坐标计算”重试。
                  </p>
                )}
              </>
            )}
            <div className="analysis-chart-controls">
              <span>{metricUnit(metric)}</span>
              {metric === "speed" && clipped && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setFullSpeedRange(!fullSpeedRange)}
                >
                  {fullSpeedRange ? "自动范围" : "完整范围"}
                </Button>
              )}
              <div
                className="analysis-switch"
                role="group"
                aria-label="图表横轴"
              >
                <Button
                  size="sm"
                  variant="ghost"
                  aria-pressed={currentAxis === "distance"}
                  onClick={() => {
                    setHover(undefined);
                    setAxis("distance");
                  }}
                >
                  里程
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-pressed={currentAxis === "time"}
                  disabled={!data.time_complete || data.elapsed_s === null}
                  onClick={() => {
                    setHover(undefined);
                    setAxis("time");
                  }}
                >
                  时间
                </Button>
              </div>
            </div>
            {metric === "speed" && data.speed_source && (
              <div className="analysis-muted">
                {data.speed_source === "mixed" && (
                  <span>缺少自带速度的轨迹段按坐标计算。 </span>
                )}
                {!canSwitch && <span>按坐标与时间估算 </span>}
                {clipped && !fullSpeedRange && <span>▲ 超出显示范围</span>}
              </div>
            )}
            {range ? (
              metric === "speed" ? (
                <SpeedChart
                  speedMode={speedMode}
                  active={active}
                  entry={entry}
                  scope={scope}
                  data={data}
                  range={range}
                  axis={currentAxis}
                  hover={hover}
                  onHover={setHover}
                />
              ) : (
                <ProfileChart
                  range={range}
                  data={data}
                  metric={metric}
                  axis={currentAxis}
                  hover={hover}
                  onHover={setHover}
                />
              )
            ) : (
              <div className="analysis-empty">
                没有可用的{metric === "altitude" ? "海拔" : "速度"}数据
              </div>
            )}
            <div className="analysis-hover" aria-live="polite">
              {hover ? (
                <>
                  <strong>
                    {formatNumber(hover[metric], ` ${metricUnit(metric)}`)}
                  </strong>
                  <span>
                    里程 {formatNumber(hover.distance_m / 1000, " km", 2)} ·{" "}
                    {hover.time_ms === null
                      ? "无时间记录"
                      : formatDate(hover.time_ms)}
                  </span>
                </>
              ) : (
                <span>在图表上移动、触摸或使用方向键查看轨迹位置</span>
              )}
            </div>
            <div className="analysis-overlay-controls">
              <span>地图着色</span>
              <div
                className="analysis-switch"
                role="group"
                aria-label="地图着色"
              >
                {(["original", "speed", "altitude"] as const).map((value) => (
                  <Button
                    key={value}
                    size="sm"
                    variant="ghost"
                    aria-pressed={overlay === value}
                    disabled={value !== "original" && !metricRange(data, value)}
                    onClick={() => setOverlay(value)}
                  >
                    {value === "original"
                      ? "无"
                      : value === "speed"
                        ? "速度"
                        : "海拔"}
                  </Button>
                ))}
              </div>
            </div>
            {overlayRange && overlay !== "original" && (
              <div className="analysis-legend" aria-label="地图着色色标">
                <div />
                <span>
                  {formatNumber(overlayRange[0], ` ${metricUnit(overlay)}`)}
                </span>
                <span>
                  {formatNumber(overlayRange[1], ` ${metricUnit(overlay)}`)}
                </span>
                <small>灰色表示缺少有效数据</small>
              </div>
            )}
          </section>
          <DataQuality data={data} />
        </>
      )}
    </>
  );
}
