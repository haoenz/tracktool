import { expect, it, vi } from "vitest";
import type { OverviewStatus } from "../../src/shared/overview.js";
import {
  OverviewLoadError,
  stageBasemap,
} from "../../src/web/map/stage-basemap.js";

const stale: OverviewStatus = {
  state: "ready",
  crs: "gcj02",
  archiveId: "archive",
  updating: true,
  version: "a".repeat(32),
  maxZoom: 18,
};
const fresh = { ...stale, version: "b".repeat(32), updating: false };
const current = () => true;

it("retries an expired overview once with the newly published version", async () => {
  const status = vi.fn().mockResolvedValueOnce(stale).mockResolvedValue(fresh);
  const stage = vi
    .fn()
    .mockRejectedValueOnce(new OverviewLoadError())
    .mockResolvedValue(true);
  await expect(stageBasemap(status, stage, current)).resolves.toBe(true);
  expect(stage.mock.calls).toEqual([[stale], [fresh]]);
});
it("does not stage a replacement after the user chooses another source", async () => {
  let active = true;
  const status = vi
    .fn()
    .mockResolvedValueOnce(stale)
    .mockImplementation(async () => {
      active = false;
      return fresh;
    });
  const stage = vi.fn().mockRejectedValue(new OverviewLoadError());
  await expect(stageBasemap(status, stage, () => active)).resolves.toBe(false);
  expect(stage).toHaveBeenCalledTimes(1);
});
it.each([stale, { ...fresh, archiveId: "other" }, { ...fresh, crs: "wgs84" }])(
  "does not retry a matching version or a different archive or CRS",
  async (latest) => {
    const status = vi
      .fn()
      .mockResolvedValueOnce(stale)
      .mockResolvedValue(latest);
    const stage = vi.fn().mockRejectedValue(new OverviewLoadError());
    await expect(stageBasemap(status, stage, current)).rejects.toThrow(
      OverviewLoadError,
    );
    expect(stage).toHaveBeenCalledTimes(1);
  },
);
it("keeps unrelated failures visible without probing again", async () => {
  const status = vi.fn().mockResolvedValue(stale);
  const stage = vi.fn().mockRejectedValue(new Error("offline"));
  await expect(stageBasemap(status, stage, current)).rejects.toThrow("offline");
  expect(status).toHaveBeenCalledTimes(1);
});
it("does not loop if the second set of tiles also fails", async () => {
  const status = vi
    .fn()
    .mockResolvedValueOnce(stale)
    .mockResolvedValue({ ...fresh, updating: true });
  const stage = vi.fn().mockRejectedValue(new OverviewLoadError());
  await expect(stageBasemap(status, stage, current)).rejects.toThrow(
    OverviewLoadError,
  );
  expect(stage).toHaveBeenCalledTimes(2);
  expect(status).toHaveBeenCalledTimes(2);
});
