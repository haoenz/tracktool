import type { OverviewStatus } from "../../shared/overview.js";

export class OverviewLoadError extends Error {
  constructor() {
    super("新底图的轨迹概览加载失败，请重试");
  }
}

export async function stageBasemap(
  readStatus: () => Promise<OverviewStatus>,
  stage: (status: OverviewStatus) => Promise<boolean> | undefined,
  isCurrent: () => boolean,
) {
  const deadline = Date.now() + 120000;
  while (isCurrent()) {
    const status = await readStatus();
    if (!isCurrent()) return false;
    if (status.version || status.state === "unconfigured") {
      try {
        return await stage(status);
      } catch (error) {
        // A rebuild can retire the tile URLs between the probe and the first frame.
        if (
          !(error instanceof OverviewLoadError) ||
          !status.updating ||
          !status.version ||
          !isCurrent()
        )
          throw error;
        const latest = await readStatus();
        if (!isCurrent()) return false;
        if (
          !latest.version ||
          latest.version === status.version ||
          latest.archiveId !== status.archiveId ||
          latest.crs !== status.crs
        )
          throw error;
        return stage(latest);
      }
    }
    if (status.state === "error") throw new Error(status.error);
    if (Date.now() > deadline) throw new Error("轨迹概览准备超时，请重试");
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
