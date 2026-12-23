import type { ReactNode } from "react";
import type {
  AnalysisMetric,
  TrackAnalysis,
} from "../../shared/track-analysis.js";
import { formatNumber, formatDuration } from "./analysis-format.js";

export function Stats({ rows }: { rows: [string, ReactNode][] }) {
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

export function MetricStats({
  metric,
  data,
}: {
  metric: AnalysisMetric;
  data: TrackAnalysis;
}) {
  const timeRows: [string, string][] = [
    ["运动耗时", formatDuration(data.moving_s)],
    ["平均速度", formatNumber(data.average_kmh, " km/h")],
    ["运动平均速度", formatNumber(data.moving_average_kmh, " km/h")],
    ["最高速度（区间）", formatNumber(data.max_kmh, " km/h")],
  ];
  const heightRows: [string, string][] = [
    ["最高海拔", formatNumber(data.max_altitude, " m", 0)],
    ["最低海拔", formatNumber(data.min_altitude, " m", 0)],
    ["累计爬升", formatNumber(data.ascent_m, " m", 0)],
    ["累计下降", formatNumber(data.descent_m, " m", 0)],
  ];
  return (
    <>
      {" "}
      <Stats rows={metric === "altitude" ? heightRows : timeRows} />
      {metric === "altitude" &&
        (data.terrain ? (
          <Stats
            rows={[
              ["爬升占比", formatNumber(data.terrain.ascent * 100, "%")],
              ["下降占比", formatNumber(data.terrain.descent * 100, "%")],
              ["平路占比", formatNumber(data.terrain.flat * 100, "%")],
            ]}
          />
        ) : (
          <p className="analysis-muted">地形占比无数据</p>
        ))}
    </>
  );
}

export function DataQuality({ data }: { data: TrackAnalysis }) {
  const timeIssues = [
    data.time_issues.duplicate && "重复",
    data.time_issues.missing && "缺失",
    data.time_issues.reversed && "倒退",
  ]
    .filter(Boolean)
    .join("、");
  return (
    <section className="analysis-quality" aria-label="数据质量">
      <h3>数据质量</h3>
      <Stats
        rows={[
          ["轨迹点数", data.points.toLocaleString("zh-CN")],
          ["海拔覆盖率", formatNumber(data.elevation_coverage * 100, "%")],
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
  );
}
