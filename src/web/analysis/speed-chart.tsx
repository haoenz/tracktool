import { loadAnalysis } from "./local-analysis.js";
import { ANALYSIS_VERSION } from "../../shared/track-analysis.js";
import {
  MAX_PROFILE_PIXELS,
  m4Indices,
  profileExtent,
  profilePosition,
  type SpeedMode,
} from "../../shared/speed-chart.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "../components/controls/button.js";
import { LoadingPlaceholder } from "../components/loading-feedback.js";
import type { OverviewEntry } from "../../shared/overview.js";
import type { AnalysisSample } from "../../shared/track-analysis.js";

import { ProfileChart, plot, type ChartProps } from "./profile-chart.js";

export function SpeedChart({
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
      ANALYSIS_VERSION,
      scope,
      entry.sha256,
      speedMode,
      axis,
      pixels,
    ],
    queryFn: ({ signal }) =>
      loadAnalysis(entry, signal, speedMode, { axis, pixels }),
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
