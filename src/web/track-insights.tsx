import {
  metricRange,
  MAX_PROFILE_PIXELS,
  m4Indices,
  profileExtent,
  profilePosition,
  type ProfileAxis,
  type SpeedMode,
} from "../shared/speed-chart.js";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "./components/controls.js";
import {
  LoadingFeedback,
  LoadingPlaceholder,
} from "./components/loading-feedback.js";
import { api } from "./api.js";
import type { TrackDetail } from "../shared/track-edit.js";
import type { AdministrativeLocation } from "../shared/endpoint-location.js";
import type { OverviewEntry } from "../shared/overview.js";
import type {
  AnalysisMetric,
  AnalysisSample,
  TrackAnalysis,
} from "../shared/track-analysis.js";

export type AnalysisOverlay = {
  key: string;
  metric: AnalysisMetric | "original";
  analysis: TrackAnalysis;
  fullSpeedRange: boolean;
  sample?: AnalysisSample;
};
const number = (n: number | null | undefined, unit = "", digits = 1) =>
  n == null
    ? "无数据"
    : `${n.toLocaleString("zh-CN", { maximumFractionDigits: digits })}${unit}`;
export function duration(seconds: number | null | undefined) {
  if (seconds == null) return "无数据";
  const s = Math.round(seconds);
  return s >= 3600
    ? `${Math.floor(s / 3600)}小时${Math.floor((s % 3600) / 60)}分`
    : `${Math.floor(s / 60)}分${s % 60}秒`;
}
const date = (ms: number | null | undefined) =>
  ms == null
    ? "无数据"
    : new Date(ms).toLocaleString("zh-CN", { hour12: false });
const unit = (metric: AnalysisMetric) => (metric === "speed" ? "km/h" : "m");
const plot = {
  width: 320,
  height: 160,
  left: 36,
  right: 310,
  top: 12,
  bottom: 130,
};
function Stats({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="analysis-stat-list">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
function endpointLabel(location?: AdministrativeLocation) {
  if (!location) return "未知";
  const names = [location.province, location.city, location.district].filter(
    (name): name is string => !!name,
  );
  return [...new Set(names)].join(" · ") || location.country || "未知";
}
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
  const [selection, setSelection] = useState<SpeedMode>("auto");
  const analysisUrl = `/api/tracks/${encodeURIComponent(entry.id)}/analysis?sha256=${entry.sha256}`;
  const queryOptions = { staleTime: Infinity, gcTime: 60_000, retry: 1 };
  const query = useQuery({
    ...queryOptions,
    queryKey: ["track-analysis", scope, entry.id, entry.sha256],
    queryFn: ({ signal }) => api<TrackAnalysis>(analysisUrl, undefined, signal),
    enabled: active,
  });
  // Availability belongs to the original analysis, even while showing calculated speeds.
  const canSwitch =
    query.data?.speed_source === "recorded" ||
    query.data?.speed_source === "mixed";
  const requested = canSwitch && selection === "derived";
  const derived = useQuery({
    ...queryOptions,
    queryKey: ["track-analysis", scope, entry.id, entry.sha256, "derived"],
    queryFn: ({ signal }) =>
      api<TrackAnalysis>(analysisUrl + "&source=derived", undefined, signal),
    enabled: active && requested,
  });
  const speedMode: SpeedMode = requested && derived.data ? "derived" : "auto";
  const locations = useQuery({
    queryKey: [
      "track-detail",
      entry.id,
      "endpoints",
      scope,
      entry.sha256,
      entry.display_key,
    ],
    queryFn: ({ signal }) =>
      api<TrackDetail>(
        `/api/tracks/${encodeURIComponent(entry.id)}`,
        undefined,
        signal,
      ),
    enabled: active,
    staleTime: 0,
    gcTime: 60_000,
    retry: 1,
  });
  const endpoints = locations.data?.endpoint_locations;
  const start = endpoints?.find((e) => e.endpoint === "start")?.location;
  const end = endpoints?.find((e) => e.endpoint === "end")?.location;
  const locationLabel = (value?: AdministrativeLocation) =>
    !locations.data && locations.isError
      ? "读取失败"
      : locations.isPending
        ? "读取中…"
        : endpointLabel(value);
  const startLabel = locationLabel(start);
  const endLabel = locationLabel(end);
  const sameEndpoint = startLabel === endLabel;
  const tag = <span className="track-tag">{entry.tags || "未设置 tag"}</span>;
  const data = speedMode === "derived" ? derived.data : query.data;
  const timeIssues = [
    data?.time_issues.duplicate && "重复",
    data?.time_issues.missing && "缺失",
    data?.time_issues.reversed && "倒退",
  ]
    .filter(Boolean)
    .join("、");
  const pendingText = query.isError ? (
    "计算失败"
  ) : (
    <span className="track-value-skeleton" aria-hidden="true" />
  );
  const distance = data?.distance_m ?? entry.distance_m;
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
  const timeRows: [string, string][] = [
    ["运动耗时", duration(data?.moving_s)],
    ["平均速度", number(data?.average_kmh, " km/h")],
    ["运动平均速度", number(data?.moving_average_kmh, " km/h")],
    ["最高速度（区间）", number(data?.max_kmh, " km/h")],
  ];
  const heightRows: [string, string][] = [
    ["最高海拔", number(data?.max_altitude, " m", 0)],
    ["最低海拔", number(data?.min_altitude, " m", 0)],
    ["累计爬升", number(data?.ascent_m, " m", 0)],
    ["累计下降", number(data?.descent_m, " m", 0)],
  ];
  return (
    <>
      {locations.isPending ? (
        <LoadingPlaceholder
          active={active}
          variant="route"
          label="正在读取起终点…"
        />
      ) : (
        <div
          className={`track-route${sameEndpoint ? " track-route-same" : ""}`}
          aria-label="起终点行政区划"
        >
          <strong>{startLabel}</strong>
          {sameEndpoint ? (
            tag
          ) : (
            <>
              <span className="track-route-connector">
                {tag}
                <span aria-hidden="true">→</span>
              </span>
              <strong>{endLabel}</strong>
            </>
          )}
        </div>
      )}
      <LoadingFeedback
        active={
          !!(
            (locations.data && locations.isFetching) ||
            (data && query.isFetching)
          )
        }
        label="正在更新轨迹详情…"
      />
      {locations.isError && (
        <p role="alert">
          起终点读取失败：{locations.error.message}
          <Button size="sm" onClick={() => void locations.refetch()}>
            重试行政区
          </Button>
        </p>
      )}
      <dl className="track-stats">
        <div>
          <dt className="sr-only">总里程</dt>
          <dd>
            {distance === undefined
              ? data
                ? "无数据"
                : pendingText
              : number(distance / 1000, " km")}
          </dd>
        </div>
        <div className="track-stat-duration">
          <dt className="sr-only">耗时</dt>
          <dd>{data ? duration(data.elapsed_s) : pendingText}</dd>
        </div>
      </dl>
      <Stats
        rows={[
          ["开始时间", data ? date(data.start_ms) : pendingText],
          ["结束时间", data ? date(data.end_ms) : pendingText],
        ]}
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
            <Stats rows={metric === "altitude" ? heightRows : timeRows} />
            {metric === "altitude" &&
              (data.terrain ? (
                <Stats
                  rows={[
                    ["爬升占比", number(data.terrain.ascent * 100, "%")],
                    ["下降占比", number(data.terrain.descent * 100, "%")],
                    ["平路占比", number(data.terrain.flat * 100, "%")],
                  ]}
                />
              ) : (
                <p className="analysis-muted">地形占比无数据</p>
              ))}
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
              <span>{unit(metric)}</span>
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
                  <strong>{number(hover[metric], ` ${unit(metric)}`)}</strong>
                  <span>
                    里程 {number(hover.distance_m / 1000, " km", 2)} ·{" "}
                    {hover.time_ms === null
                      ? "无时间记录"
                      : date(hover.time_ms)}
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
                <span>{number(overlayRange[0], ` ${unit(overlay)}`)}</span>
                <span>{number(overlayRange[1], ` ${unit(overlay)}`)}</span>
                <small>灰色表示缺少有效数据</small>
              </div>
            )}
          </section>
          <section className="analysis-quality" aria-label="数据质量">
            <h3>数据质量</h3>
            <Stats
              rows={[
                ["轨迹点数", data.points.toLocaleString("zh-CN")],
                ["海拔覆盖率", number(data.elevation_coverage * 100, "%")],
                [
                  "时间记录",
                  timeIssues
                    ? `存在${timeIssues}${data.points < 2 ? "、轨迹点不足" : ""}`
                    : data.points < 2
                      ? "轨迹点不足"
                      : "完整",
                ],
                [
                  "速度统计排除",
                  `${data.excluded_speed_intervals.toLocaleString("zh-CN")} 个区间`,
                ],
              ]}
            />
          </section>
        </>
      )}
    </>
  );
}
type ChartProps = {
  data: TrackAnalysis;
  range: [number, number];
  axis: ProfileAxis;
  hover?: AnalysisSample;
  onHover: (sample?: AnalysisSample) => void;
};
function SpeedChart({
  speedMode,
  entry,
  scope,
  active,
  ...props
}: ChartProps & {
  speedMode: SpeedMode;
  entry: OverviewEntry;
  scope: string;
  active: boolean;
}) {
  const { data, axis, onHover } = props;
  const container = useRef<HTMLDivElement>(null);
  const [pixels, setPixels] = useState(0);
  useEffect(() => {
    const element = container.current!;
    const measure = () => {
      const width = element.getBoundingClientRect().width;
      if (width > 0)
        setPixels(
          Math.min(
            MAX_PROFILE_PIXELS,
            Math.ceil(
              ((width * (plot.right - plot.left)) / plot.width) *
                window.devicePixelRatio,
            ),
          ),
        );
    };
    // A resize can otherwise start and cancel a worker for every intermediate width.
    let timer: number | undefined;
    const resize = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(measure, 120);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    window.addEventListener("resize", resize);
    measure();
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      window.removeEventListener("resize", resize);
    };
  }, []);
  // The persistent map/elevation profile may have skipped peaks. Never resample that subset.
  const query = useQuery({
    queryKey: [
      "speed-profile",
      scope,
      entry.id,
      entry.sha256,
      speedMode,
      axis,
      pixels,
    ],
    queryFn: ({ signal }) =>
      api<TrackAnalysis>(
        `/api/tracks/${encodeURIComponent(entry.id)}/analysis?sha256=${entry.sha256}&source=${speedMode}&axis=${axis}&pixels=${pixels}`,
        undefined,
        signal,
      ),
    enabled: active && data.sampled && pixels > 0,
    staleTime: Infinity,
    gcTime: 60000,
    retry: 1,
  });
  const profile = useMemo(() => {
    if (!pixels) return;
    if (data.sampled) return query.data;
    if (data.samples.length <= pixels) return data;
    const samples: AnalysisSample[] = [];
    m4Indices(
      data.samples.length,
      pixels,
      profileExtent(data, axis),
      (i) => profilePosition(data.samples[i]!, axis, data.start_ms),
      (i) => data.samples[i]!.speed,
      (i) => data.samples[i]!.segment,
      (i) => samples.push(data.samples[i]!),
    );
    return { ...data, samples };
  }, [pixels, data, axis, query.data]);
  useEffect(() => {
    onHover(undefined);
  }, [profile, onHover]);
  return (
    <div ref={container}>
      {profile ? (
        <ProfileChart {...props} data={profile} metric="speed" />
      ) : query.isError ? (
        <div role="alert">
          速度图读取失败，{query.error.message}
          <Button size="sm" onClick={() => void query.refetch()}>
            重试
          </Button>
        </div>
      ) : (
        <LoadingPlaceholder
          active={active}
          variant="chart"
          label="正在绘制速度图…"
        />
      )}
    </div>
  );
}

function ProfileChart({
  range,
  data,
  metric,
  axis,
  hover,
  onHover,
}: ChartProps & { metric: AnalysisMetric }) {
  const { width, height, left, right, top, bottom } = plot;
  const [min, max] = range;
  const extent = profileExtent(data, axis);
  const xValue = (p: AnalysisSample) => profilePosition(p, axis, data.start_ms);
  const x = (p: AnalysisSample) => left + (xValue(p) / extent) * (right - left);
  const y = (v: number) =>
    v > max
      ? top
      : bottom -
        (max === min ? 0.5 : (Math.min(v, max) - min) / (max - min)) *
          (bottom - top);
  const paths = useMemo(() => {
    const groups: AnalysisSample[][] = [];
    let current: AnalysisSample[] = [];
    for (const sample of data.samples) {
      if (
        sample[metric] === null ||
        (current.length && sample.segment !== current[0]!.segment)
      ) {
        if (current.length) groups.push(current);
        current = [];
      }
      if (sample[metric] !== null) current.push(sample);
    }
    if (current.length) groups.push(current);
    return groups;
  }, [data, metric]);
  // Path text is rebuilt only when the series changes, not on every hover.
  const drawn = useMemo(
    () =>
      paths.map((points) =>
        points
          .map(
            (p, i) =>
              `${i ? "L" : "M"}${x(p).toFixed(2)},${y(p[metric]!).toFixed(2)}`,
          )
          .join(" "),
      ),
    [paths, metric, extent, min, max],
  );
  const pick = (clientX: number, clientY: number, rect: DOMRect) => {
    const target =
      Math.max(
        0,
        Math.min(
          1,
          (((clientX - rect.left) / rect.width) * width - left) /
            (right - left),
        ),
      ) * extent;
    let closest: AnalysisSample | undefined,
      difference = Infinity,
      horizontal = Infinity;
    for (const sample of data.samples) {
      // Several extrema can share a pixel, especially at a stop on the distance axis.
      const dx =
        ((Math.abs(xValue(sample) - target) / extent) *
          (right - left) *
          rect.width) /
        width;
      const dy =
        sample[metric] === null
          ? Infinity
          : Math.abs(
              (y(sample[metric]!) * rect.height) / height + rect.top - clientY,
            );
      const rank =
        metric === "speed" && dx <= 1 ? Math.min(dy / rect.height, 1) : dx;
      if (rank < difference || (rank === difference && dx < horizontal)) {
        horizontal = dx;
        closest = sample;
        difference = rank;
      }
    }
    onHover(closest);
  };
  return (
    <svg
      className="analysis-chart"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${metric === "altitude" ? "海拔" : "速度"}变化图，横轴为${axis === "distance" ? "累计里程" : "经过时间"}`}
      tabIndex={0}
      onPointerMove={(e) =>
        pick(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect())
      }
      onPointerDown={(e) =>
        pick(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect())
      }
      onPointerLeave={(e) => {
        if (e.pointerType === "mouse") onHover(undefined);
      }}
      onBlur={() => onHover(undefined)}
      onKeyDown={(e) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
        e.preventDefault();
        const index = hover ? data.samples.indexOf(hover) : -1;
        const next =
          e.key === "Home"
            ? 0
            : e.key === "End"
              ? data.samples.length - 1
              : Math.max(
                  0,
                  Math.min(
                    data.samples.length - 1,
                    index + (e.key === "ArrowRight" ? 1 : -1),
                  ),
                );
        onHover(data.samples[next]);
      }}
    >
      <title>{metric === "altitude" ? "海拔变化图" : "速度变化图"}</title>
      {[min, min + (max - min) / 2, max]
        .filter((v, i, all) => all.indexOf(v) === i)
        .map((value) => (
          <g key={value}>
            <line
              x1={left}
              x2={right}
              y1={y(value)}
              y2={y(value)}
              stroke="var(--border)"
            />
            <text x={left - 5} y={y(value) + 3} textAnchor="end">
              {number(value, "", metric === "speed" ? 1 : 0)}
            </text>
          </g>
        ))}
      {paths.map((points, index) => {
        const path = drawn[index]!;
        return (
          <g key={index}>
            {metric === "altitude" && (
              <path
                d={`${path} L${x(points.at(-1)!)},${bottom} L${x(points[0]!)},${bottom} Z`}
                fill="#2c806b18"
              />
            )}
            <path
              d={path}
              fill="none"
              stroke={metric === "altitude" ? "#2c806b" : "#3179bb"}
              strokeWidth="1.8"
            />
            {points.length === 1 && (
              <circle
                cx={x(points[0]!)}
                cy={y(points[0]![metric]!)}
                r="2"
                fill="#3179bb"
              />
            )}
          </g>
        );
      })}
      {metric === "speed" &&
        data.samples
          .filter((p) => p.speed !== null && p.speed > max)
          .map((p, index) => (
            <path
              key={`overflow-${index}`}
              d={`M${x(p)},${top - 4} l-3,5 h6 Z`}
              fill="#b45309"
            >
              <title>{`超出纵轴范围：${number(p.speed, " km/h")}`}</title>
            </path>
          ))}
      <text x={left} y="150">
        0
      </text>
      <text x={right} y="150" textAnchor="end">
        {axis === "distance"
          ? number(data.distance_m / 1000, " km")
          : duration(data.elapsed_s)}
      </text>
      {hover && (
        <g>
          <line
            x1={x(hover)}
            x2={x(hover)}
            y1={top}
            y2={bottom}
            stroke="var(--muted-foreground)"
            strokeDasharray="3 3"
          />
          {hover[metric] !== null && (
            <circle
              cx={x(hover)}
              cy={y(hover[metric]!)}
              r="4"
              fill="var(--background)"
              stroke="#2c806b"
              strokeWidth="2"
            />
          )}
        </g>
      )}
    </svg>
  );
}
