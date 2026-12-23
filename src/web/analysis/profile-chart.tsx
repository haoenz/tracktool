import {
  profileExtent,
  profilePosition,
  type ProfileAxis,
} from "../../shared/speed-chart.js";
import { useMemo } from "react";
import type {
  AnalysisMetric,
  AnalysisSample,
  TrackAnalysis,
} from "../../shared/track-analysis.js";
import { formatNumber, formatDuration } from "./analysis-format.js";

export const plot = {
  width: 320,
  height: 160,
  left: 36,
  right: 310,
  top: 12,
  bottom: 130,
};
export type ChartProps = {
  data: TrackAnalysis;
  range: [number, number];
  axis: ProfileAxis;
  hover?: AnalysisSample;
  onHover: (sample?: AnalysisSample) => void;
};
export function ProfileChart({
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
              {formatNumber(value, "", metric === "speed" ? 1 : 0)}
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
              <title>{`超出纵轴范围：${formatNumber(p.speed, " km/h")}`}</title>
            </path>
          ))}
      <text x={left} y="150">
        0
      </text>
      <text x={right} y="150" textAnchor="end">
        {axis === "distance"
          ? formatNumber(data.distance_m / 1000, " km")
          : formatDuration(data.elapsed_s)}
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
