import { basemapLabel } from "../settings/basemap-catalog.js";
import { Button } from "../components/controls/button.js";
import { LoadingFeedback } from "../components/loading-feedback.js";
import type { Viewport } from "./map-viewport.js";
import type { RefObject } from "react";
import type { Overview, PrintSession, MapError } from "./map-types.js";
import { message } from "../lib/error-message.js";
import type { MapDisplay } from "./use-map-display.js";
import type { MapArchive } from "./use-map-archive.js";
export function MapFeedback({
  archive,
  display,
  overview,
  print,
  overviewError,
  starting,
  error,
  setError,
  viewport,
}: {
  archive: MapArchive;
  display: MapDisplay;
  overview: Overview;
  print: PrintSession;
  overviewError: string;
  starting: boolean;
  error: string;
  setError: MapError;
  viewport: RefObject<Viewport | null>;
}) {
  const { catalogError, openArchive } = archive;
  const { config, switching, basemapError, baseRetry, switchBase } = display;
  const retryOverview = async () => {
    try {
      await overview.retry();
      viewport.current?.retryOverview();
    } catch (e) {
      overview.setTileError(message(e));
    }
  };
  const buildingOverview =
    overview.query.data?.state === "building" || overview.query.data?.updating;
  const overviewProgress = overview.query.data?.progress;
  const printLabels = {
    preparing: "正在准备地图导出…",
    resources: "正在加载出图资源…",
    rendering: "正在生成 PNG 图片…",
    done: "正在打开成品预览…",
    failed: "",
  };
  const loadingText = print.phase
    ? printLabels[print.phase]
    : switching
      ? `正在切换到底图「${basemapLabel(config, switching)}」…`
      : !overviewError && buildingOverview
        ? overviewProgress?.phase === "indexing"
          ? "正在完成轨迹概览…"
          : `正在生成轨迹概览${overviewProgress && overviewProgress.total > 0 ? ` · ${overviewProgress.completed}/${overviewProgress.total}` : "…"}`
        : !overviewError && (overview.query.isPending || overview.loading)
          ? "正在加载地图轨迹…"
          : "";
  const loadingTask = print.phase
    ? "print"
    : switching
      ? `basemap:${switching}`
      : "overview";
  const loadingHint = print.phase
    ? "底图资源和图片尺寸会影响耗时。生成后将打开成品预览。"
    : switching
      ? "底图仍在加载，耗时取决于图源连接；可以在设置中选择其他底图。"
      : buildingOverview
        ? "轨迹概览仍在生成，耗时取决于轨迹数量和点数。"
        : "地图轨迹仍在加载，请检查网络连接；已有轨迹会继续显示。";

  return (
    <>
      {" "}
      <div className="map-feedback">
        {(!!loadingText || (!overviewError && !basemapError)) && (
          <LoadingFeedback
            active={!starting && !!loadingText}
            label={loadingText}
            task={loadingTask}
            hint={loadingHint}
            className="map-status"
          />
        )}
        {overviewError && (
          <div
            className="map-feedback-error overview-resource-error"
            role="alert"
          >
            <div>轨迹概览暂时不可用：{overviewError}</div>
            <Button size="sm" onClick={() => void retryOverview()}>
              重试概览
            </Button>
          </div>
        )}
        {basemapError && (
          <div className="map-feedback-error" role="alert">
            <div>{basemapError}</div>
            {baseRetry && (
              <Button
                size="sm"
                onClick={() => void switchBase(baseRetry.id, baseRetry.style)}
              >
                重试底图
              </Button>
            )}
          </div>
        )}
      </div>
      <div className="map-errors" hidden={!error}>
        {error && (
          <>
            <div role="alert" className="map-error">
              {error}
            </div>
            <div className="map-actions">
              {catalogError && error === `轨迹库读取失败：${catalogError}` && (
                <Button size="sm" onClick={() => void openArchive()}>
                  重试读取轨迹库
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                aria-label="关闭错误提示"
                onClick={() => setError("")}
              >
                关闭
              </Button>
            </div>
          </>
        )}
      </div>
    </>
  );
}
