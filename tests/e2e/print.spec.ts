import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import sharp from "sharp";
import type {} from "../../src/drawing/globals.js";
import { displayCoordinate } from "../../src/shared/coordinates.js";
import type { MapState } from "../../src/shared/map-state.js";
import type { PrintDocument } from "../../src/shared/print.js";
import { resetDisplay } from "./display-reset.js";
import { disableTrackCache, pickBasemap, tool } from "./map-tools.js";

test.beforeEach(async ({ request }) => resetDisplay(request));

const camera = (page: Page) =>
  page.evaluate(() => window.renderer!.state.camera);
const previewButton = (page: Page) =>
  page.getByRole("button", { name: "生成预览图", exact: true });
const range = (page: Page) =>
  page.getByRole("button", { name: "调整取景范围", exact: true }).click();
async function hideAllTracks(page: Page) {
  await tool(page, "轨迹库");
  const visibility = page.getByRole("button", { name: "切换当前列表可见性" });
  await visibility.click();
  await expect(visibility).toHaveAttribute("data-visibility", "none");
}
async function selectForExport(page: Page, entry: string) {
  await page.getByLabel("筛选轨迹", { exact: true }).fill(entry);
  await page
    .getByRole("button", { name: `选择 ${entry}`, exact: true })
    .click();
  await page
    .getByRole("region", { name: "所选轨迹操作" })
    .getByRole("button", { name: "导出", exact: true })
    .click();
}
async function addTrackFromPrint(page: Page, entry: string) {
  await page.getByRole("button", { name: "调整导出轨迹", exact: true }).click();
  await selectForExport(page, entry);
}

for (const basemap of ["vector", "amap-road"]) {
  test(`template prints the Shanghai extent using batch-selected tracks on ${basemap}`, async ({
    page,
    request,
  }, info) => {
    await disableTrackCache(page);
    test.setTimeout(120_000);
    const headers = { "X-Tracktool-Token": "e2e" };
    const inserted = await request.post("/api/test/print-fixture", { headers });
    expect(inserted.ok(), await inserted.text()).toBe(true);
    const fixtures = (await inserted.json()) as { id: string; path: string }[];
    try {
      await page.goto("/map");
      await page.waitForFunction(() => window.renderer?.map.loaded());
      if (basemap !== "vector") {
        await tool(page, "地图样式");
        await pickBasemap(page, basemap);
        await page.waitForFunction(
          (id) => window.renderer?.state.style.basemap === id,
          basemap,
        );
      }
      await page.evaluate(() =>
        window.renderer!.map.jumpTo({ center: [116.4, 39.9], zoom: 12 }),
      );
      const browsing = await camera(page);
      await hideAllTracks(page);
      await tool(page, "设置");
      await page.getByRole("button", { name: "轨迹样式", exact: true }).click();
      await page.getByRole("switch", { name: "显示隧道连接线" }).uncheck();
      await tool(page, "出图");
      await expect(page.getByText("轨迹概览", { exact: true })).toBeVisible();
      await expect(page.locator(".map-stage.print")).toHaveCount(0);
      await page.getByLabel("标题", { exact: true }).fill("上海附近");
      await page.getByLabel("输出宽度（像素）").fill("1001");
      const bounds = page.waitForRequest((request) =>
        request.url().endsWith("/api/overview/selection-bounds"),
      );
      await range(page);
      expect((await bounds).postDataJSON()).toMatchObject({
        showTunnels: false,
      });
      await expect(previewButton(page)).toBeEnabled();
      await expect(page.getByText("轨迹库中的全部轨迹")).toBeVisible();
      await expect(
        page.getByRole("region", { name: "出图设置" }).getByRole("checkbox"),
      ).toHaveCount(0);
      await expect(page.getByRole("dialog", { name: "成品预览" })).toHaveCount(
        0,
      );
      await addTrackFromPrint(page, fixtures[0]!.path);
      await expect(previewButton(page)).toBeEnabled({ timeout: 25_000 });
      await expect
        .poll(async () => (await camera(page)).center[0])
        .toBeCloseTo(121.475, 2);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const map = window.renderer!.map;
            const layers = map
              .getStyle()
              .layers.filter(
                (layer) =>
                  layer.id.startsWith("overview-") && layer.type === "line",
              )
              .map((layer) => layer.id);
            return [
              ...new Set(
                map
                  .queryRenderedFeatures({ layers })
                  .map((feature) => feature.properties.trackId),
              ),
            ];
          }),
        )
        .toEqual([fixtures[0]!.id]);
      await expect(page.locator(".viewport-credit")).toBeVisible();

      const box = (await page.locator(".frame-holder").boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(
        box.x + box.width / 2 + 30,
        box.y + box.height / 2,
        { steps: 10 },
      );
      await page.mouse.up();
      await expect(page.getByText(/手动取景/)).toBeVisible();
      await page.waitForFunction(() => !window.renderer!.map.isMoving());
      const shanghai = await camera(page);
      await addTrackFromPrint(page, fixtures[1]!.path);
      await expect(previewButton(page)).toBeEnabled();
      expect(await camera(page)).toEqual(shanghai);
      const crs = basemap === "vector" ? "wgs84" : "gcj02";
      const edge = await page.evaluate(
        ({ start, end }) => {
          const renderer = window.renderer!;
          const canvas = renderer.mapElement.getBoundingClientRect();
          const frame = document
            .querySelector(".frame-holder")!
            .getBoundingClientRect();
          const scale = canvas.width / renderer.mapElement.clientWidth;
          const first = renderer.map.project(start);
          const next = renderer.map.project(end);
          const y = (frame.top - canvas.top + frame.height * 0.01) / scale;
          const x =
            first.x + ((y - first.y) * (next.x - first.x)) / (next.y - first.y);
          return (canvas.left + x * scale - frame.left) / frame.width;
        },
        {
          start: displayCoordinate([121.45, 31.21], crs),
          end: displayCoordinate([121.5, 31.3], crs),
        },
      );

      const response = page.waitForResponse(
        (r) =>
          r.url().endsWith("/api/print") && r.request().method() === "POST",
      );
      const pngResponse = page.waitForResponse((r) =>
        /\/api\/jobs\/[^/]+\/png$/.test(r.url()),
      );
      await previewButton(page).click();
      const submitted = await response;
      expect(submitted.ok(), await submitted.text()).toBe(true);
      const payload = submitted.request().postDataJSON() as {
        document: PrintDocument;
        scope: { ids: string[] };
      };
      expect(payload.document).toMatchObject({
        template: "overview",
        title: "上海附近",
        output: { width: 1001, height: 751 },
        tracks: [],
        style: { tracks: { showTunnels: false } },
      });
      expect(payload.scope.ids.toSorted()).toEqual(
        fixtures
          .slice(0, 2)
          .map(({ id }) => id)
          .toSorted(),
      );
      expect(payload.document.camera.zoom).toBeCloseTo(shanghai.zoom, 8);
      expect(payload.document.camera.center[0]).toBeCloseTo(
        shanghai.center[0],
        8,
      );
      const dialog = page.getByRole("dialog", { name: "成品预览" });
      await expect(dialog).toBeVisible({ timeout: 90_000 });
      const image = dialog.getByRole("img");
      await expect
        .poll(() =>
          image.evaluate((img) => (img as HTMLImageElement).naturalWidth),
        )
        .toBe(1001);
      const rendered = await request.get((await pngResponse).url(), {
        headers,
      });
      expect(rendered.ok()).toBe(true);
      const shown = await rendered.body();
      const downloading = page.waitForEvent("download");
      await dialog.getByRole("button", { name: "下载 PNG" }).click();
      const download = await downloading;
      expect(download.suggestedFilename()).toBe("上海附近.png");
      const png = await readFile((await download.path())!);
      expect(png.equals(shown)).toBe(true);
      expect(await sharp(png).metadata()).toMatchObject({
        width: 1001,
        height: 751,
      });
      const row = await sharp(png)
        .extract({ left: 0, top: 7, width: 1001, height: 1 })
        .removeAlpha()
        .raw()
        .toBuffer();
      const edgePixel = Math.round(edge * 1001);
      expect(edgePixel).toBeGreaterThan(5);
      expect(edgePixel).toBeLessThan(996);
      const red = Array.from(
        { length: 9 },
        (_, i) => row[(edgePixel + i - 4) * 3]!,
      );
      expect(Math.min(...red)).toBeLessThan(row[0]! - 7);
      await download.saveAs(info.outputPath("shanghai.png"));
      await dialog.getByRole("button", { name: "返回修改" }).click();
      await expect(page.getByText(/出图轨迹 2 条 · 手动取景/)).toBeVisible();
      expect(await camera(page)).toEqual(shanghai);

      await page
        .getByRole("button", { name: "适应导出轨迹", exact: true })
        .click();
      await expect
        .poll(async () => (await camera(page)).zoom)
        .toBeLessThan(shanghai.zoom - 3);
      await page
        .getByRole("button", { name: "使用当前视野", exact: true })
        .click();
      await expect
        .poll(async () => (await camera(page)).center[0])
        .toBeCloseTo(browsing.center[0], 6);
      await page.getByRole("button", { name: "导出轨迹", exact: true }).click();
      await expect.poll(() => camera(page)).toEqual(browsing);
    } finally {
      for (const { id } of fixtures)
        await request.post("/api/test/edit-cleanup", { headers, data: { id } });
    }
  });
}

test("mobile range stays above the half sheet and keeps a dateline extent through rotation", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const headers = { "X-Tracktool-Token": "e2e" };
  const inserted = await request.post("/api/test/print-fixture", { headers });
  const fixtures = (await inserted.json()) as { id: string; path: string }[];
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/map");
    await hideAllTracks(page);
    await page.getByRole("button", { name: "批量操作", exact: true }).click();
    await selectForExport(page, fixtures[2]!.path);
    await expect(page.getByText("已选择 1 条轨迹用于导出。")).toBeVisible();
    await tool(page, "出图");
    await range(page);
    await expect(previewButton(page)).toBeEnabled({ timeout: 25_000 });
    await expect
      .poll(async () => Math.abs((await camera(page)).center[0]))
      .toBeCloseTo(180, 1);
    const fitted: MapState["camera"] = await camera(page);
    expect(fitted.zoom).toBeGreaterThan(8);
    for (const size of [
      { width: 390, height: 844 },
      { width: 670, height: 560 },
    ]) {
      await page.setViewportSize(size);
      await expect
        .poll(async () => {
          const frame = (await page.locator(".frame-holder").boundingBox())!;
          const sheet = (await page.locator("#map-panel").boundingBox())!;
          return frame.height > 80 && frame.y + frame.height <= sheet.y;
        })
        .toBe(true);
      expect(await camera(page)).toEqual(fitted);
    }
    await page.reload();
    await expect(
      page.getByRole("button", { name: "调整取景范围" }),
    ).toBeVisible();
    await expect(page.locator(".map-stage.print")).toHaveCount(0);
    await expect(page.getByText("已选择 1 条轨迹用于导出。")).toBeVisible();
  } finally {
    for (const { id } of fixtures)
      await request.post("/api/test/edit-cleanup", { headers, data: { id } });
  }
});
