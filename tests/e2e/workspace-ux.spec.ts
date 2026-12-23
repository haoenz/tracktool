import { pickEditorPoint } from "./map-tools.js";
import { filterTracks, expectTrackFilter } from "./map-tools.js";
import { test, expect, type Page } from "@playwright/test";
import { disableTrackCache, tool } from "./map-tools.js";
import type {} from "../../src/drawing/globals.js";
import type { TrackGeoJSON } from "../../src/shared/map.js";
import { displayCoordinate } from "../../src/shared/coordinates.js";
async function call<T>(page: Page, url: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ url, body }) => {
      const response = await fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Tracktool-Token": document.querySelector<HTMLMetaElement>(
            'meta[name="tracktool-token"]',
          )!.content,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!response.ok) throw new Error(await response.text());
      return response.json();
    },
    { url, body },
  ) as Promise<T>;
}

test("list visibility covers all matching pages and stays independent of batch selection", async ({
  page,
}) => {
  await disableTrackCache(page);
  const batchPages: URLSearchParams[] = [];
  await page.route("**/api/overview/entries?*", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.has("ids")) {
      await route.continue();
      return;
    }
    const rows = Array.from({ length: 501 }, (_, i) => ({
      id: `ux-${i}`,
      entry: `Default/2026-10-01 行程${i}.kml`,
      name: `行程${i}`,
      kind: "Default",
      date: "2026-10-01",
      sha256: "0".repeat(64),
      points: 2,
      segments: 1,
      distance_m: 1000,
    }));
    const q = url.searchParams.get("q") ?? "";
    const filtered = rows.filter((r) => r.name.includes(q));
    const offset = Number(url.searchParams.get("offset") ?? 0),
      limit = Number(url.searchParams.get("limit") ?? 50);
    if (limit === 500) batchPages.push(url.searchParams);
    await route.fulfill({
      json: {
        version: url.searchParams.get("version"),
        total: filtered.length,
        entries: filtered.slice(offset, offset + limit),
      },
    });
  });
  await page.goto("/map?panel=library");
  await expect(
    page.getByRole("complementary", { name: "地图控制面板" }),
  ).toBeVisible();
  if (
    await page
      .getByRole("button", { name: "轨迹列表", exact: true })
      .isVisible()
  )
    await page.getByRole("button", { name: "轨迹列表", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "隐藏 行程0", exact: true }),
  ).toBeVisible();
  await expect(
    page.locator(".map-track-list").getByRole("checkbox"),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "批量操作", exact: true }).click();
  await page
    .getByRole("button", { name: "勾选全部筛选结果", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "所选轨迹操作" }),
  ).toContainText("已选 501 条");
  await page.getByRole("button", { name: "清空全部勾选", exact: true }).click();
  await expect(page.getByRole("region", { name: "所选轨迹操作" })).toBeHidden();
  expect(batchPages.map((p) => p.get("offset"))).toEqual(["0", "500"]);
  await page.getByRole("checkbox", { name: "全选本页", exact: true }).check();
  await expect(
    page.getByRole("region", { name: "所选轨迹操作" }),
  ).toContainText("已选 50 条");
  await page.getByRole("button", { name: "下一页", exact: true }).click();
  await page
    .getByRole("checkbox", { name: "选择 行程50", exact: true })
    .check();
  await expect(
    page.getByRole("region", { name: "所选轨迹操作" }),
  ).toContainText("已选 51 条");
  await filterTracks(page, "行程54");
  await expect(
    page.getByRole("checkbox", { name: "选择 行程54", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "所选轨迹操作" }),
  ).toContainText("已选 51 条");
  await page.getByRole("button", { name: "筛选", exact: true }).click();
  await page.getByLabel("起始日期", { exact: true }).fill("2026-10-01");
  const filteredPage = page.waitForResponse((r) => {
    const url = new URL(r.url());
    return (
      url.pathname === "/api/overview/entries" &&
      url.searchParams.get("limit") === "50" &&
      url.searchParams.get("from") === "2026-10-01"
    );
  });
  await page.getByRole("button", { name: "应用", exact: true }).click();
  expect((await filteredPage).ok()).toBe(true);
  await page.getByRole("button", { name: "批量操作", exact: true }).click();
  await page
    .getByRole("button", { name: "切换当前列表可见性", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "显示 行程54", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "批量操作", exact: true }).click();
  await expect(page.getByRole("region", { name: "所选轨迹操作" })).toBeHidden();
  await page
    .getByRole("button", { name: "勾选全部筛选结果", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "所选轨迹操作" }),
  ).toContainText("已选 1 条");
  expect(batchPages.filter((p) => p.get("q") === "行程54")).toHaveLength(0);
  await page.getByRole("button", { name: "批量操作", exact: true }).click();
  await filterTracks(page, "");
  await expect(
    page.getByRole("button", { name: "隐藏 行程0", exact: true }),
  ).toBeVisible();
  const visibility = page.getByRole("button", {
    name: "切换当前列表可见性",
    exact: true,
  });
  // Toggle the entire matching list, including later pages, independently of selection.
  await visibility.click();
  await expect(
    page.getByRole("button", { name: "显示 行程0", exact: true }),
  ).toBeVisible();
  await visibility.click();
  await page.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "隐藏 行程54", exact: true }),
  ).toBeVisible();
  await visibility.click();
  await expect(
    page.getByRole("button", { name: "显示 行程54", exact: true }),
  ).toBeVisible();
  await filterTracks(page, "行程54");
  await expect(
    page.getByRole("button", { name: "显示 行程54", exact: true }),
  ).toBeVisible();
  await visibility.click();
  await expect(
    page.getByRole("button", { name: "隐藏 行程54", exact: true }),
  ).toBeVisible();
  await filterTracks(page, "");
  await expect(
    page.getByRole("button", { name: "显示 行程0", exact: true }),
  ).toBeVisible();
  await filterTracks(page, "行程54");
  await page.reload();
  await expectTrackFilter(page, "行程54");
  await page.getByRole("button", { name: "批量操作", exact: true }).click();
  await expect(page.getByRole("region", { name: "所选轨迹操作" })).toBeHidden();
  await page
    .getByRole("checkbox", { name: "选择 行程54", exact: true })
    .check();
  await expect(
    page.getByRole("region", { name: "所选轨迹操作" }),
  ).toContainText("已选 1 条");
});

test("details preserve list scroll; hover and focus do not repaint map highlights; mobile sheet stays usable", async ({
  page,
}, info) => {
  await disableTrackCache(page);
  await page.goto("/map?panel=library");
  await expect(
    page.getByRole("complementary", { name: "地图控制面板" }),
  ).toBeVisible();
  if (
    await page
      .getByRole("button", { name: "轨迹列表", exact: true })
      .isVisible()
  )
    await page.getByRole("button", { name: "轨迹列表", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "查看 Train/same.kml", exact: true }),
  ).toBeVisible();
  await page.waitForFunction(() => window.renderer?.map.loaded());
  const before = await page.evaluate(() => window.renderer!.state.camera);
  const highlights = () =>
    page.evaluate(() => {
      const map = window.renderer!.map;
      return map
        .getStyle()
        .layers.filter((layer) => layer.id.startsWith("overview-"))
        .map((layer) => ({ id: layer.id, paint: layer.paint }));
    });
  await expect.poll(async () => (await highlights()).length).toBeGreaterThan(0);
  const beforeHighlights = await highlights();
  const track = page.getByRole("button", {
    name: "查看 Train/same.kml",
    exact: true,
  });
  await track.hover();
  await expect
    .poll(() => track.evaluate((el) => el.matches(":hover")))
    .toBe(true);
  expect(await highlights()).toEqual(beforeHighlights);
  await track.focus();
  await expect(track).toBeFocused();
  expect(await highlights()).toEqual(beforeHighlights);
  expect(await page.evaluate(() => window.renderer!.state.camera)).toEqual(
    before,
  );
  const controls = page.getByRole("complementary", { name: "地图控制面板" });
  await controls.evaluate((e) => (e.scrollTop = 180));
  const scroll = await controls.evaluate((e) => e.scrollTop);
  const detailResponse = page.waitForResponse((response) =>
    /\/api\/overview\/entries\/[^/]+\/geometry\?/.test(response.url()),
  );
  await page
    .getByRole("button", { name: "查看 Train/same.kml", exact: true })
    .click();
  await expect(page.getByRole("region", { name: "轨迹详情" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const { geometry } = (await (await detailResponse).json()) as {
    geometry: TrackGeoJSON;
  };
  const crs = await page.evaluate(() => window.renderer!.crs);
  const coordinates = geometry.features.flatMap((feature) =>
    (feature.geometry.type === "MultiLineString"
      ? feature.geometry.coordinates.flat()
      : feature.geometry.coordinates
    ).map((point) => displayCoordinate(point, crs)),
  );
  expect(coordinates.length).toBeGreaterThan(0);
  const expectLocated = async (avoidPanel: boolean) => {
    await expect
      .poll(() =>
        page.evaluate(
          ({ coordinates, avoidPanel }) => {
            const renderer = window.renderer!;
            const canvas = renderer.mapElement.getBoundingClientRect();
            const scale = canvas.width / renderer.mapElement.clientWidth;
            const stage = document
              .querySelector(".map-stage")!
              .getBoundingClientRect();
            const panel = document
              .getElementById("map-panel")!
              .getBoundingClientRect();
            const left =
              avoidPanel && stage.width > 700 ? panel.right : stage.left;
            const bottom =
              avoidPanel && stage.width <= 700 ? panel.top : stage.bottom;
            return coordinates.every(([lon, lat]) => {
              const longitude =
                lon +
                360 * Math.round((renderer.map.getCenter().lng - lon) / 360);
              const point = renderer.map.project([longitude, lat]);
              const x = canvas.left + point.x * scale;
              const y = canvas.top + point.y * scale;
              return (
                x >= left + 14 &&
                x <= stage.right - 14 &&
                y >= stage.top + 14 &&
                y <= bottom - 14
              );
            });
          },
          { coordinates, avoidPanel },
        ),
      )
      .toBe(true);
  };
  await page.getByRole("button", { name: "定位轨迹", exact: true }).click();
  await expectLocated(true);
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  expect(await controls.evaluate((e) => e.scrollTop)).toBe(scroll);
  await page.setViewportSize({ width: 390, height: 844 });
  const sheetHandle = page.getByRole("button", { name: /调整面板高度/ });
  const handleBox = (await sheetHandle.boundingBox())!;
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 22);
  await page.mouse.down();
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + 380, {
    steps: 12,
  });
  await page.mouse.up();
  await expect(controls).toBeHidden();
  await page.getByRole("button", { name: "打开轨迹列表", exact: true }).click();
  await expect(page.locator(".map-app")).toHaveAttribute("data-sheet", "half");
  await page.getByRole("button", { name: /调整面板高度/ }).press("End");
  await expect
    .poll(async () => (await controls.boundingBox())!.height)
    .toBeGreaterThan(600);
  await page.getByRole("button", { name: /调整面板高度/ }).press("ArrowDown");
  await expect
    .poll(async () => (await controls.boundingBox())!.height)
    .toBeLessThan(500);
  expect(await controls.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(
    true,
  );
  await page.screenshot({ path: info.outputPath("library-mobile.png") });
  await page.getByRole("button", { name: /调整面板高度/ }).press("End");
  await expect
    .poll(async () => (await controls.boundingBox())!.height)
    .toBeGreaterThan(750);
  await page
    .getByRole("button", { name: "查看 Train/same.kml", exact: true })
    .click();
  await page.getByRole("button", { name: "定位轨迹", exact: true }).click();
  await expect(page.locator(".map-app")).toHaveAttribute("data-sheet", "full");
  const fullCamera = await page.evaluate(() => window.renderer!.state.camera);
  await expectLocated(false);
  // Compare with a hidden panel to prove the full sheet uses the viewport.
  await controls.evaluate((element) => (element.style.display = "none"));
  await page
    .getByRole("button", {
      name: "定位轨迹",
      exact: true,
      includeHidden: true,
    })
    .evaluate((element) => (element as HTMLButtonElement).click());
  const viewportCamera = await page.evaluate(
    () => window.renderer!.state.camera,
  );
  expect(fullCamera.zoom).toBeCloseTo(viewportCamera.zoom, 8);
  expect(fullCamera.center[0]).toBeCloseTo(viewportCamera.center[0], 8);
  expect(fullCamera.center[1]).toBeCloseTo(viewportCamera.center[1], 8);
  await page
    .locator("#map-panel")
    .evaluate((element) => element.style.removeProperty("display"));
  await sheetHandle.press("Home");
  await expect(controls).toBeHidden();
  await page.getByRole("button", { name: "打开轨迹列表", exact: true }).click();
  await expect(page.getByRole("region", { name: "轨迹详情" })).toBeVisible();
  await expect
    .poll(async () => Math.round((await controls.boundingBox())!.height))
    .toBe(405);
  await page.getByRole("button", { name: "定位轨迹", exact: true }).click();
  const halfCamera = await page.evaluate(() => window.renderer!.state.camera);
  expect(halfCamera).not.toEqual(fullCamera);
  await expectLocated(true);
  await expect(
    page.getByText("地图可见区域太小，请收起面板后再定位。"),
  ).toHaveCount(0);
});

for (const mobile of [false, true]) {
  test(`map picks real points and preserves the draft when leaving is cancelled (${mobile ? "mobile" : "desktop"})`, async ({
    page,
  }, info) => {
    test.setTimeout(90000);
    if (mobile) await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/map?panel=library");
    await expect(
      page.getByRole("complementary", { name: "地图控制面板" }),
    ).toBeVisible();
    if (
      await page
        .getByRole("button", { name: "轨迹列表", exact: true })
        .isVisible()
    )
      await page.getByRole("button", { name: "轨迹列表", exact: true }).click();
    const fixture = await call<{ id: string; path: string }>(
      page,
      "/api/test/edit-fixture",
      {},
    );
    try {
      await filterTracks(page, fixture.path);
      await page
        .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
        .click();
      await page.getByRole("button", { name: "编辑轨迹", exact: true }).click();
      await page
        .getByRole("button", { name: "删除轨迹点", exact: true })
        .click();
      await pickEditorPoint(page, 1);
      await pickEditorPoint(page, 2, false);
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.renderer!.data?.features.find(
                (f) => f.properties?.segment_id === "ux-delete",
              )?.geometry,
          ),
        )
        .toEqual({
          type: "MultiLineString",
          coordinates: [
            [
              [120.01, 30],
              [120.02, 30],
            ],
          ],
        });
      const keepDraft = async (leave: () => Promise<void>) => {
        const prompt = page.waitForEvent("dialog", { timeout: 5000 });
        const action = leave();
        const dialog = await prompt;
        await dialog.dismiss();
        await action;
        expect(dialog.message()).toContain("放弃并结束编辑");
        await expect(page.locator("#map-panel")).toBeVisible();
        await expect(page).toHaveURL(/panel=library/);
        await expect(
          page.getByRole("button", { name: "删除", exact: true }),
        ).toBeEnabled();
      };
      if (mobile)
        await keepDraft(() =>
          page.getByRole("button", { name: /调整面板高度/ }).press("Home"),
        );
      await keepDraft(() =>
        page.getByRole("button", { name: "设置", exact: true }).click(),
      );
      await page.getByRole("button", { name: "删除", exact: true }).click();
      await expect(
        page
          .locator('[data-sonner-toast][data-type="success"]')
          .getByText("编辑已保存，旧版本保留在历史中。", { exact: true }),
      ).toBeVisible({ timeout: 20000 });
      await expect(page.locator(".map-stage")).toHaveCount(1);
      await page.screenshot({ path: info.outputPath("map-edit-range.png") });
      const detail = await call<{ segments: { point_count: number }[] }>(
        page,
        `/api/tracks/${fixture.id}`,
      );
      expect(detail.segments.reduce((n, s) => n + s.point_count, 0)).toBe(4);
      await tool(page, "设置");
      await tool(page, "轨迹库");
      await expect(
        page.getByRole("button", { name: "删除", exact: true }),
      ).toHaveCount(0);
    } finally {
      await call(page, "/api/test/edit-cleanup", { id: fixture.id });
    }
  });
}

test("an open edit draft pins its geometry version and refuses a concurrent library change", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.goto("/map?panel=library");
  await expect(
    page.getByRole("complementary", { name: "地图控制面板" }),
  ).toBeVisible();
  if (
    await page
      .getByRole("button", { name: "轨迹列表", exact: true })
      .isVisible()
  )
    await page.getByRole("button", { name: "轨迹列表", exact: true }).click();
  const fixture = await call<{ id: string; path: string }>(
    page,
    "/api/test/edit-fixture",
    {},
  );
  try {
    const before = await call<{
      entry: {
        version_id: string;
        presentation_id: string;
        generation: number;
      };
    }>(page, `/api/tracks/${fixture.id}`);
    await filterTracks(page, fixture.path);
    const geometryRequests: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes(`/api/tracks/${fixture.id}/geometry?`))
        geometryRequests.push(r.url());
    });
    await page
      .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
      .click();
    const editEntry = page.getByRole("button", {
      name: "编辑轨迹",
      exact: true,
    });
    await editEntry.click();
    await expect.poll(() => geometryRequests.length).toBeGreaterThan(0);
    const params = new URL(geometryRequests[0]!).searchParams;
    expect(params.get("version_id")).toBe(before.entry.version_id);
    expect(params.get("presentation_id")).toBe(before.entry.presentation_id);
    await page.getByRole("button", { name: "断开轨迹", exact: true }).click();
    await pickEditorPoint(page, 1);
    await call(page, "/api/test/edit-presentation", { id: fixture.id });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const request = page.waitForRequest((r) =>
      r.url().endsWith("/api/tracks/edit-previews"),
    );
    await page.getByRole("button", { name: "保存", exact: true }).click();
    expect((await request).postDataJSON().target.generation).toBe(
      before.entry.generation,
    );
    await expect(
      page.getByRole("button", { name: "重新载入轨迹", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "确认应用编辑", exact: true }),
    ).toHaveCount(0);
    page.once("dialog", (d) => d.accept());
    await page
      .getByRole("button", { name: "重新载入轨迹", exact: true })
      .click();

    await pickEditorPoint(page, 1);
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(
      page
        .locator('[data-sonner-toast][data-type="success"]')
        .getByText("编辑已保存，旧版本保留在历史中。", { exact: true }),
    ).toBeVisible({ timeout: 20000 });
  } finally {
    await call(page, "/api/test/edit-cleanup", { id: fixture.id });
  }
});

for (const width of [1280, 390]) {
  test(`list toolbar orders visibility, filter, search and sort at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/map?panel=library");
    await expect(
      page.getByRole("complementary", { name: "地图控制面板" }),
    ).toBeVisible();
    if (
      await page
        .getByRole("button", { name: "轨迹列表", exact: true })
        .isVisible()
    )
      await page.getByRole("button", { name: "轨迹列表", exact: true }).click();
    const toolbar = page.locator(".list-visibility-toolbar");
    const visibility = toolbar.getByRole("button", {
      name: "切换当前列表可见性",
      exact: true,
    });
    const filter = toolbar.getByRole("button", { name: "筛选", exact: true });
    const search = toolbar.getByRole("textbox", {
      name: "筛选轨迹",
      exact: true,
    });
    const sort = toolbar.getByRole("button", { name: "排序", exact: true });
    await expect(search).toBeVisible();
    const boxes = await Promise.all(
      [visibility, filter, search, sort].map((el) => el.boundingBox()),
    );
    for (let i = 1; i < boxes.length; i++) {
      expect(boxes[i]!.x).toBeGreaterThanOrEqual(
        boxes[i - 1]!.x + boxes[i - 1]!.width,
      );
      expect(
        Math.abs(
          boxes[i]!.y +
            boxes[i]!.height / 2 -
            boxes[0]!.y -
            boxes[0]!.height / 2,
        ),
      ).toBeLessThan(2);
    }
    await expect(filter).toHaveText("");
    await expect(sort).toHaveText("");
    await search.fill("same");
    await filter.click();
    const dialog = page.getByRole("dialog", { name: "筛选", exact: true });
    await dialog.getByLabel("起始日期", { exact: true }).fill("2026-10-10");
    await dialog.getByLabel("截止日期", { exact: true }).fill("2026-10-01");
    await expect(
      dialog.getByRole("button", { name: "应用", exact: true }),
    ).toBeDisabled();
    await dialog.getByRole("button", { name: "取消", exact: true }).click();
    await expect(filter).toBeFocused();
    await filter.click();
    await expect(dialog.getByLabel("起始日期", { exact: true })).toHaveValue(
      "",
    );
    await dialog.getByLabel("起始日期", { exact: true }).fill("2099-01-01");
    await dialog.getByRole("button", { name: "应用", exact: true }).click();
    await expect(page.getByText("无匹配", { exact: true })).toBeVisible();
    await expect(filter).toHaveAttribute("title", "筛选：已设置");
    await filter.click();
    await dialog.getByRole("button", { name: "重置", exact: true }).click();
    await dialog.getByRole("button", { name: "应用", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "查看 Train/same.kml", exact: true }),
    ).toBeVisible();
    await expect(search).toHaveValue("same");
    await sort.click();
    await page
      .getByRole("radio", { name: "日期从旧到新", exact: true })
      .click();
    await sort.click();
    await expect(
      page.getByRole("radio", { name: "日期从旧到新", exact: true }),
    ).toBeChecked();
    await page.keyboard.press("Escape");
    await expect(sort).toBeFocused();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  });
}
