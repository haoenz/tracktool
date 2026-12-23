import { useQuery } from "@tanstack/react-query";
import { Button } from "../components/controls/button.js";
import {
  LoadingFeedback,
  LoadingPlaceholder,
} from "../components/loading-feedback.js";
import { api } from "../api/api.js";
import type { TrackDetail } from "../../shared/track-edit.js";
import type { AdministrativeLocation } from "../../shared/endpoint-location.js";
import type { OverviewEntry } from "../../shared/overview.js";
import type { TrackAnalysis } from "../../shared/track-analysis.js";
import { formatNumber, formatDate, formatDuration } from "./analysis-format.js";
import { Stats } from "./track-stats.js";

function endpointLabel(location?: AdministrativeLocation) {
  if (!location) return "未知";
  const names = [location.province, location.city, location.district].filter(
    (name): name is string => !!name,
  );
  return [...new Set(names)].join(" · ") || location.country || "未知";
}

export function TrackSummary({
  entry,
  scope,
  active,
  data,
  fetching,
  failed,
}: {
  entry: OverviewEntry;
  scope: string;
  active: boolean;
  data?: TrackAnalysis;
  fetching: boolean;
  failed: boolean;
}) {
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
  const pendingText = failed ? (
    "计算失败"
  ) : (
    <span className="track-value-skeleton" aria-hidden="true" />
  );
  const distance = data?.distance_m ?? entry.distance_m;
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
          !!((locations.data && locations.isFetching) || (data && fetching))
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
              : formatNumber(distance / 1000, " km")}
          </dd>
        </div>
        <div className="track-stat-duration">
          <dt className="sr-only">耗时</dt>
          <dd>{data ? formatDuration(data.elapsed_s) : pendingText}</dd>
        </div>
      </dl>
      <Stats
        rows={[
          ["开始时间", data ? formatDate(data.start_ms) : pendingText],
          ["结束时间", data ? formatDate(data.end_ms) : pendingText],
        ]}
      />
    </>
  );
}
