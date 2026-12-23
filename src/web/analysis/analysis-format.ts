import type { AnalysisMetric } from "../../shared/track-analysis.js";

export const formatNumber = (
  n: number | null | undefined,
  unit = "",
  digits = 1,
) =>
  n == null
    ? "无数据"
    : `${n.toLocaleString("zh-CN", { maximumFractionDigits: digits })}${unit}`;
export function formatDuration(seconds: number | null | undefined) {
  if (seconds == null) return "无数据";
  const s = Math.round(seconds);
  return s >= 3600
    ? `${Math.floor(s / 3600)}小时${Math.floor((s % 3600) / 60)}分`
    : `${Math.floor(s / 60)}分${s % 60}秒`;
}
export const formatDate = (ms: number | null | undefined) =>
  ms == null
    ? "无数据"
    : new Date(ms).toLocaleString("zh-CN", { hour12: false });
export const metricUnit = (metric: AnalysisMetric) =>
  metric === "speed" ? "km/h" : "m";
