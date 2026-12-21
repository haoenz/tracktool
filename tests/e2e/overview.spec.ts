import { pickAppearance } from "./map-tools.js";
import { filterTracks, pickBasemap } from "./map-tools.js";
import { disableTrackCache, tool } from "./map-tools.js";
import type {} from "../../src/drawing/globals.js";
import { test, expect, type Page } from "@playwright/test";
import { resetDisplay } from "./display-reset.js";

async function loaded(page: Page) {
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
  await page.waitForFunction(() => {
    const m = window.renderer?.map;
    return (
      m?.isStyleLoaded() &&
      m
        .getStyle()
        ?.layers.some(
          (l) =>
            l.id.startsWith("overview-") &&
            l.id.endsWith("-line") &&
            m.getPaintProperty(l.id, "line-opacity") !== 0 &&
            Array.isArray(m.getPaintProperty(l.id, "line-color")),
        )
    );
  });
}
async function overviewSource(page: Page) {
  return page.evaluate(
    () =>
      (
        window
          .renderer!.map.getStyle()
          ?.layers.find(
            (l) =>
              l.id.startsWith("overview-") &&
              l.id.endsWith("-line") &&
              window.renderer!.map.getPaintProperty(l.id, "line-opacity") !==
                0 &&
              Array.isArray(
                window.renderer!.map.getPaintProperty(l.id, "line-color"),
              ),
          ) as { source: string } | undefined
      )?.source,
  );
}

async function selectedTrackId(page: Page) {
  return page.evaluate(() => {
    const map = window.renderer!.map;
    const layer = map
      .getStyle()
      .layers.find(
        (layer) =>
          layer.id.startsWith("overview-") && layer.id.endsWith("-line"),
      );
    if (!layer) return undefined;
    const color = map.getPaintProperty(layer.id, "line-color") as unknown[];
    return (color[1] as unknown[])[2];
  });
}

async function clickMapAt(page: Page, coordinate: [number, number]) {
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const menu = page.locator(".app-icon");
  if ((await menu.getAttribute("aria-expanded")) === "true") await menu.click();
  await expect(page.locator("#map-panel")).toBeHidden();
  await page.evaluate((center) => {
    window.renderer!.map.jumpTo({ center, zoom: 8 });
  }, coordinate);
  await page.waitForFunction(() => window.renderer!.map.areTilesLoaded());
  const point = await page.evaluate((coordinate) => {
    const renderer = window.renderer!;
    const p = renderer.map.project(coordinate);
    const rect = renderer.mapElement.getBoundingClientRect();
    return {
      x: rect.left + (p.x * rect.width) / renderer.mapElement.clientWidth,
      y: rect.top + (p.y * rect.height) / renderer.mapElement.clientHeight,
    };
  }, coordinate);
  await page.mouse.click(point.x, point.y);
}

test("closing the editor releases map selection and drops the editing view", async ({
  page,
}) => {
  await loaded(page);
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await button("查看 Train/same.kml").click();
  await expect.poll(() => selectedTrackId(page)).toBeTruthy();
  const id = await selectedTrackId(page);
  const prompts: string[] = [];
  page.on("dialog", async (dialog) => {
    prompts.push(dialog.message());
    await dialog.dismiss();
  });
  await button("编辑轨迹").click();
  await expect(button("断开轨迹")).toBeVisible();
  await button("打开轨迹列表").click();
  await expect(page.locator("#map-panel")).toBeHidden();
  await expect.poll(() => selectedTrackId(page)).toBe(id);
  await tool(page, "轨迹库");
  await button("编辑轨迹").click();
  await button("断开轨迹").click();
  await expect(
    page.getByRole("heading", { name: "断开轨迹", exact: true }),
  ).toBeVisible();
  await tool(page, "设置");
  await tool(page, "轨迹库");
  await button("编辑轨迹").click();
  await expect(button("断开轨迹")).toBeVisible();
  await page.goBack();
  await expect(button("设置")).toHaveAttribute("aria-expanded", "true");
  await tool(page, "轨迹库");
  await button("编辑轨迹").click();
  await expect(button("断开轨迹")).toBeVisible();
  await clickMapAt(page, [101, 27]);
  await expect(page.locator("#map-panel")).toBeVisible();
  await expect.poll(() => selectedTrackId(page)).not.toBe(id);
  await page.keyboard.press("Escape");
  await expect.poll(() => selectedTrackId(page)).toBe("");
  expect(prompts).toEqual([]);
});

for (const width of [1280, 390]) {
  test(`selection survives panels and clears explicitly at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await loaded(page);
    const row = page.getByRole("button", {
      name: "查看 Train/same.kml",
      exact: true,
    });
    await row.click();
    await expect.poll(() => selectedTrackId(page)).toBeTruthy();
    const id = await selectedTrackId(page);
    await page.getByRole("button", { name: "返回列表", exact: true }).click();
    await expect(row).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "收起菜单", exact: true }).click();
    await expect.poll(() => selectedTrackId(page)).toBe(id);
    await tool(page, "设置");
    await expect.poll(() => selectedTrackId(page)).toBe(id);
    await tool(page, "导出轨迹");
    await expect.poll(() => selectedTrackId(page)).toBe(id);
    await tool(page, "出图");
    await expect.poll(() => selectedTrackId(page)).toBe("");
    await page.keyboard.press("Escape");
    await expect.poll(() => selectedTrackId(page)).toBe(id);
    await tool(page, "轨迹库");
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect.poll(() => selectedTrackId(page)).toBe(id);
    await page.keyboard.press("Escape");
    await expect.poll(() => selectedTrackId(page)).toBe("");
    await expect(row).toHaveAttribute("aria-pressed", "false");
    await row.click();
    await expect.poll(() => selectedTrackId(page)).toBe(id);
    await clickMapAt(page, [0, 0]);
    await expect.poll(() => selectedTrackId(page)).toBe("");
    await tool(page, "轨迹库");
    await expect(page.getByRole("region", { name: "轨迹详情" })).toBeHidden();
    await expect(row).toHaveAttribute("aria-pressed", "false");
  });

  test(`map detail preserves search, categories and dates at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await loaded(page);
    await page
      .getByRole("button", { name: "切换当前列表可见性", exact: true })
      .click();
    await page
      .getByRole("button", { name: "显示 原始中文", exact: true })
      .click();
    await filterTracks(page, "same");
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await page.getByRole("combobox", { name: "轨迹分类", exact: true }).click();
    await page.getByRole("option", { name: "Train", exact: true }).click();
    await page.keyboard.press("Escape");
    await page.getByLabel("起始日期").fill("2099-01-01");
    await page.getByRole("button", { name: "应用", exact: true }).click();
    await expect(page.getByText("无匹配", { exact: true })).toBeVisible();
    await clickMapAt(page, [101, 27]);
    await expect(page.getByRole("region", { name: "轨迹详情" })).toBeVisible();
    await expect(page.locator(".track-detail-heading")).toHaveText("原始中文");
    await page.getByRole("button", { name: "返回列表", exact: true }).click();
    await expect(page.getByLabel("筛选轨迹", { exact: true })).toHaveValue(
      "same",
    );
    await expect(page.getByText("无匹配", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await expect(page.getByLabel("起始日期")).toHaveValue("2099-01-01");
    await expect(
      page.getByRole("button", { name: "移除 Train", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await page.reload();
    await expect(page.getByLabel("筛选轨迹", { exact: true })).toHaveValue(
      "same",
    );
    await expect.poll(() => selectedTrackId(page)).toBe("");
  });

  test(`map candidates restore the original page and scroll at ${width}px`, async ({
    page,
  }) => {
    await disableTrackCache(page);
    await page.setViewportSize({ width, height: 844 });
    await page.route("**/api/overview/entries?*", async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.has("ids")) return route.continue();
      const offset = Number(url.searchParams.get("offset") ?? 0);
      url.searchParams.set("offset", "0");
      url.searchParams.set("q", "");
      const response = await route.fetch({ url: url.toString() });
      const body = await response.json();
      const entries = Array.from({ length: 120 }, (_, index) => ({
        ...body.entries[0],
        id: `scroll-${index}`,
        name: `行程 ${index}`,
        entry: `scroll/${index}.kml`,
      }));
      await route.fulfill({
        response,
        json: {
          ...body,
          total: entries.length,
          entries: entries.slice(offset, offset + 50),
        },
      });
    });
    await loaded(page);
    const filtered = page.waitForResponse(
      (response) =>
        response.url().includes("/api/overview/entries?") &&
        new URL(response.url()).searchParams.get("q") === "行程",
    );
    await filterTracks(page, "行程");
    await filtered;
    await expect(page.locator(".map-track-list")).toHaveAttribute(
      "aria-busy",
      "false",
    );
    await page.getByRole("button", { name: "下一页", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "查看 scroll/50.kml", exact: true }),
    ).toBeVisible();
    const scroller = page.locator(
      width > 700 ? ".map-track-list" : ".map-controls",
    );
    await scroller.evaluate((element) => {
      element.scrollTop = 480;
    });
    await expect
      .poll(() => scroller.evaluate((element) => element.scrollTop))
      .toBe(480);
    await clickMapAt(page, [101, 27]);
    await expect(
      page.getByRole("heading", { name: "此处的轨迹", exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("筛选轨迹", { exact: true })).toHaveValue("");
    await page.screenshot({
      path: test.info().outputPath("map-candidates.png"),
    });
    await page
      .getByRole("button", { name: "查看 Train/same.kml", exact: true })
      .click();
    await page.getByRole("button", { name: "返回列表", exact: true }).click();
    await page
      .getByRole("button", { name: "返回筛选结果", exact: true })
      .click();
    await expect(page.getByLabel("筛选轨迹", { exact: true })).toHaveValue(
      "行程",
    );
    await expect(
      page.getByRole("spinbutton", { name: "跳转页码" }),
    ).toHaveValue("2");
    await expect
      .poll(() => scroller.evaluate((element) => element.scrollTop))
      .toBe(480);
  });
}

test.beforeEach(async ({ request }) => {
  await resetDisplay(request);
});

test("default overview requests viewport tiles, checks visible tracks, and restores camera", async ({
  page,
}) => {
  await disableTrackCache(page);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));
  const summary = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/api/archive",
  );
  await loaded(page);
  const response = await summary;
  expect(response.request().postDataJSON()).toMatchObject({ summary: true });
  const catalog = await response.json();
  expect(catalog.count).toBeGreaterThan(0);
  expect(catalog).not.toHaveProperty("entries");
  expect(requests.some((u) => u.includes("/api/overview/tiles/"))).toBe(true);
  expect(requests.some((u) => u.includes("/geometry"))).toBe(false);
  await expect(
    page.getByRole("button", { name: "隐藏 索引未命中", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  const view = page.getByRole("button", {
    name: "查看 Default/2026-10-01 中文.kml",
    exact: true,
  });
  await view.click();
  await expect(page.getByRole("region", { name: "轨迹详情" })).toContainText(
    "轨迹点数",
  );
  await expect(page.getByRole("button", { name: "定位轨迹" })).toBeEnabled();
  await page.getByRole("button", { name: "定位轨迹" }).click();
  const source = await overviewSource(page);
  const selected = await page.evaluate(
    (source) =>
      window.renderer!.map.getPaintProperty(source + "-line", "line-color"),
    source,
  );
  expect(JSON.stringify(selected)).toContain("#ff5722");
  const width = await page.evaluate(
    (source) =>
      window.renderer!.map.getPaintProperty(source + "-line", "line-width"),
    source,
  );
  expect(JSON.stringify(width)).toContain("trackId");
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  await view.click();
  await expect(page.getByRole("button", { name: "定位轨迹" })).toBeEnabled();
  expect(requests.filter((url) => url.includes("/geometry?"))).toHaveLength(1);
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  await filterTracks(page, "no-such-track");
  await expect(page.getByText("无匹配", { exact: true })).toBeVisible();
  expect(await overviewSource(page)).toBe(source);
  await page.evaluate(() =>
    window.renderer!.map.jumpTo({ center: [117, 40], zoom: 8.2 }),
  );
  const camera = await page.evaluate(() => window.renderer!.state.camera);
  await page.reload();
  await page.waitForFunction(() => !!window.renderer?.map.isStyleLoaded());
  await expect
    .poll(() => page.evaluate(() => window.renderer!.state.camera))
    .toEqual(camera);
  expect(errors).toEqual([]);
});
test("new versions keep visible old tiles until the replacement is ready and retry failed tiles", async ({
  page,
}) => {
  // The simulated HTTP failure must reach the tile transport.
  await page.addInitScript(() =>
    localStorage.setItem(
      "tracktool-local-cache",
      JSON.stringify({
        mode: "auto",
        maps: 512,
        tracks: 256,
        experiment: false,
      }),
    ),
  );
  await loaded(page);
  const old = await overviewSource(page);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route("**/api/overview/tiles/**", async (route) => {
    if (!route.request().url().includes(old!.slice(9, 41))) await gate;
    await route.continue();
  });
  await page.evaluate(async () => {
    const token = document.querySelector<HTMLMetaElement>(
      'meta[name="tracktool-token"]',
    )!.content;
    await fetch("/api/overview/retry?crs=wgs84", {
      method: "POST",
      headers: { "X-Tracktool-Token": token },
    });
  });
  await page.waitForFunction(
    (old) =>
      Object.keys(window.renderer!.map.getStyle().sources).some(
        (s) => s.startsWith("overview-") && s !== old,
      ),
    old,
  );
  expect(await overviewSource(page)).toBe(old);
  release();
  await expect.poll(() => overviewSource(page)).not.toBe(old);
  await page.unroute("**/api/overview/tiles/**");
  await page.route("**/api/overview/tiles/**", (route) =>
    route.fulfill({ status: 503, body: "synthetic tile failure" }),
  );
  await page.evaluate(() =>
    window.renderer!.map.jumpTo({ center: [120, 30], zoom: 13 }),
  );
  await expect(page.locator(".overview-resource-error")).toBeVisible({
    timeout: 15000,
  });
  await page.unroute("**/api/overview/tiles/**");
  await page.getByRole("button", { name: "重试概览", exact: true }).click();
  await expect(page.locator(".overview-resource-error")).toHaveCount(0);
  await page.waitForFunction(() => window.renderer!.map.areTilesLoaded());
});
test("style reload restores the overview; export preview excludes it; mobile panels keep the map", async ({
  page,
}) => {
  await loaded(page);
  await tool(page, "设置");
  await pickAppearance(page, "深色");
  await expect.poll(() => overviewSource(page)).toBeTruthy();
  await expect
    .poll(() => page.evaluate(() => window.renderer!.state.style.appearance), {
      timeout: 20000,
    })
    .toBe("dark");
  await page.waitForFunction(() =>
    window
      .renderer!.map.getStyle()
      ?.layers.some(
        (l) =>
          l.id.startsWith("overview-") &&
          l.id.endsWith("-line") &&
          window.renderer!.map.getPaintProperty(l.id, "line-opacity") !== 0 &&
          Array.isArray(
            window.renderer!.map.getPaintProperty(l.id, "line-color"),
          ),
      ),
  );
  await tool(page, "出图");
  await expect.poll(() => overviewSource(page)).toBeTruthy();
  await tool(page, "返回浏览");
  await expect.poll(() => overviewSource(page)).toBeTruthy();
  await page.setViewportSize({ width: 390, height: 844 });
  const collapse = page.getByRole("button", { name: "收起菜单" });
  if (await collapse.isVisible()) await collapse.click();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  expect(await page.locator(".map-stage").count()).toBe(1);
});
test("cold build, empty library and failures offer usable status and import/retry actions", async ({
  page,
}) => {
  let state = "building";
  await page.route("**/api/overview?crs=*", (route) =>
    route.fulfill({
      json:
        state === "building"
          ? {
              state,
              crs: "wgs84",
              version: null,
              updating: true,
              maxZoom: 18,
              progress: { completed: 3, total: 10, phase: "reading" },
            }
          : state === "error"
            ? {
                state,
                crs: "wgs84",
                version: null,
                updating: false,
                maxZoom: 18,
                error: "测试构建失败",
              }
            : {
                state: "ready",
                crs: "wgs84",
                version: "a".repeat(32),
                updating: false,
                maxZoom: 18,
                bounds: null,
                summary: { entries: 0, valid: 0, invalid: 0, points: 0 },
              },
    }),
  );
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
  await expect(page.locator(".map-status")).toContainText("3/10");
  state = "error";
  await expect(
    page.getByRole("button", { name: "重试概览", exact: true }),
  ).toBeVisible();
  state = "empty";
  await page.getByRole("button", { name: "重试概览", exact: true }).click();
  await expect(page.getByText(/轨迹库为空/)).toBeVisible();
  await page.getByRole("button", { name: "导入 KML", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "选择文件", exact: true }),
  ).toBeVisible();
});

test("clicking overlapping tracks offers all candidates and keeps list selection linked", async ({
  page,
}) => {
  await loaded(page);
  await filterTracks(page, "no-such-track");
  await page.getByRole("button", { name: "筛选", exact: true }).click();
  await page.getByLabel("起始日期").fill("2099-01-01");
  await page.getByRole("button", { name: "应用", exact: true }).click();
  await expect(page.getByText("无匹配", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "收起菜单" }).click();
  await page.evaluate(() =>
    window.renderer!.map.jumpTo({ center: [101, 27], zoom: 8 }),
  );
  await page.waitForFunction(() => window.renderer!.map.areTilesLoaded());
  const point = await page.evaluate(() => {
    const r = window.renderer!,
      p = r.map.project([101, 27]),
      rect = r.mapElement.getBoundingClientRect();
    return {
      x: rect.left + (p.x * rect.width) / r.mapElement.clientWidth,
      y: rect.top + (p.y * rect.height) / r.mapElement.clientHeight,
    };
  });
  await page.mouse.click(point.x, point.y);
  const toggle = page.getByRole("button", {
    name: "打开轨迹列表",
    exact: true,
  });
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await toggle.click();
  await expect(page.locator("#map-panel")).toBeHidden();
  await toggle.click();
  await expect(
    page.getByRole("button", { name: "筛选", exact: true }),
  ).toHaveAttribute("title", "筛选：已设置");
  await expect(page.getByRole("button", { name: "清除位置筛选" })).toBeHidden();
  await expect(page.getByLabel("筛选轨迹", { exact: true })).toHaveValue("");
  await page.getByRole("button", { name: "筛选", exact: true }).click();
  await expect(page.getByLabel("起始日期")).toHaveValue("");
  await page.getByLabel("截止日期").fill("2000-01-01");
  await page.getByRole("button", { name: "应用", exact: true }).click();
  await expect(page.getByText("无匹配", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "筛选", exact: true }).click();
  await expect(page.getByRole("group", { name: "位置筛选" })).toBeVisible();
  await page.getByLabel("截止日期").fill("");
  await page.getByRole("button", { name: "应用", exact: true }).click();
  await expect(page.locator(".track-list-section")).toContainText("索引未命中");
  await expect(page.locator(".track-list-section")).toContainText("原始中文");
  await page
    .locator(".track-list-section")
    .getByRole("button", { name: "查看 Train/same.kml", exact: true })
    .click();
  await expect(
    page
      .getByRole("region", { name: "轨迹详情" })
      .locator(".track-route > strong"),
  ).toHaveText("未知");
  await toggle.click();
  await expect(page.locator("#map-panel")).toBeHidden();
  await toggle.click();
  await expect(page.getByRole("region", { name: "轨迹详情" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator(".overview-row.selected")).toHaveCount(1);
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "隐藏 索引未命中", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("button", { name: "查看 Train/same.kml", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "筛选", exact: true }).click();
  const filters = page.getByRole("dialog", { name: "筛选", exact: true });
  await expect(filters.getByRole("group", { name: "位置筛选" })).toContainText(
    "点选附近：",
  );
  await filters.getByRole("button", { name: "清除位置筛选" }).click();
  await filters.getByRole("button", { name: "取消", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "筛选", exact: true }),
  ).toHaveAttribute("title", "筛选：已设置");
  await page.getByRole("button", { name: "筛选", exact: true }).click();
  await expect(
    filters.getByRole("button", { name: "清除位置筛选" }),
  ).toBeVisible();
  await filters.getByRole("button", { name: "重置", exact: true }).click();
  await expect(filters.getByRole("group", { name: "位置筛选" })).toBeHidden();
  await filters.getByRole("button", { name: "应用", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "筛选", exact: true }),
  ).toHaveAttribute("title", "筛选：已设置");
  await expect(page.getByLabel("筛选轨迹", { exact: true })).toHaveValue(
    "no-such-track",
  );
  await expect(page.getByText("无匹配", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "筛选", exact: true }).click();
  await expect(page.getByLabel("起始日期")).toHaveValue("2099-01-01");
  await filters.getByRole("button", { name: "重置", exact: true }).click();
  await filters.getByRole("button", { name: "应用", exact: true }).click();
  await filterTracks(page, "");
  await expect(
    page.getByRole("button", {
      name: "查看 Default/2026-10-01 中文.kml",
      exact: true,
    }),
  ).toBeVisible();
});
test("GCJ02 basemap switches the canvas and overview together", async ({
  page,
}) => {
  await loaded(page);
  const before = await overviewSource(page);
  await page
    .getByRole("button", { name: "查看 Train/same.kml", exact: true })
    .click();
  await tool(page, "地图样式");
  await pickBasemap(page, "amap-road");
  await expect
    .poll(() => page.evaluate(() => window.renderer!.state.style.basemap), {
      timeout: 20000,
    })
    .toBe("amap-road");
  await expect
    .poll(() => page.evaluate(() => window.renderer!.crs), { timeout: 20000 })
    .toBe("gcj02");
  await expect.poll(() => overviewSource(page)).toBeTruthy();
  expect(await overviewSource(page)).not.toBe(before);
  await page.evaluate(() => {
    const r = window.renderer!;
    r.map.setStyle(r.map.getStyle(), { diff: false });
  });
  await page.waitForFunction(() => window.renderer!.map.isStyleLoaded());
  await expect.poll(() => overviewSource(page)).toBeTruthy();
  await tool(page, "轨迹库");
  await expect(
    page
      .getByRole("region", { name: "轨迹详情" })
      .locator(".track-route > strong"),
  ).toHaveText("未知");
});

test("overview uses default category colors and opacity while selection uses the current style", async ({
  page,
}, info) => {
  await loaded(page);
  const source = await overviewSource(page);
  const paint = await page.evaluate((source) => {
    const map = window.renderer!.map;
    return {
      color: map.getPaintProperty(source + "-line", "line-color"),
      opacity: map.getPaintProperty(source + "-line", "line-opacity"),
      point: map.getPaintProperty(source + "-point", "circle-color"),
      kinds: [
        ...new Set(
          map
            .querySourceFeatures(source!, { sourceLayer: "tracks" })
            .map((f) => f.properties.kind),
        ),
      ],
    };
  }, source);
  expect(paint.color).toEqual([
    "case",
    ["==", ["get", "trackId"], ""],
    "#ffd700",
    [
      "match",
      ["get", "kind"],
      "Default",
      "#ff5722",
      "Train",
      "#8564ff",
      "Flight",
      "#00adb5",
      "#69796f",
    ],
  ]);
  expect(paint.point).toEqual(paint.color);
  expect(JSON.stringify(paint.opacity)).toContain(String(26 / 255));
  expect(paint.kinds).toEqual(
    expect.arrayContaining(["Default", "Train", "Flight"]),
  );
  await page
    .getByRole("button", { name: "查看 Train/same.kml", exact: true })
    .click();
  expect(
    await page.evaluate(
      (source) =>
        window.renderer!.map.getPaintProperty(source + "-line", "line-color"),
      source,
    ),
  ).toEqual([
    "case",
    ["==", ["get", "trackId"], expect.any(String)],
    "#ffd700",
    (paint.color as unknown[])[3],
  ]);
  await page.getByRole("button", { name: "定位轨迹", exact: true }).click();
  await page.getByRole("button", { name: "收起菜单", exact: true }).click();
  await page.waitForFunction(() => window.renderer!.map.areTilesLoaded());
  await expect(page.locator(".map-status")).toHaveCount(0, { timeout: 10000 });
  await page.screenshot({
    path: info.outputPath("category-map-desktop.png"),
    animations: "disabled",
  });
});

test("only pending work shows a translucent loading status and success notifications expire", async ({
  page,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route("**/api/overview/tiles/**", async (route) => {
    await gate;
    await route.continue();
  });
  try {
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
    await expect(page.locator(".map-status")).toContainText(/正在/, {
      timeout: 15000,
    });
    const alpha = await page.locator(".map-status").evaluate((el) => {
      const context = document.createElement("canvas").getContext("2d")!;
      context.fillStyle = getComputedStyle(el).backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return context.getImageData(0, 0, 1, 1).data[3]!;
    });
    expect(alpha).toBeGreaterThan(0);
    expect(alpha).toBeLessThan(255);
  } finally {
    release();
  }
  await page.waitForFunction(() => window.renderer?.map.areTilesLoaded());
  await expect(page.locator(".map-status")).toHaveCount(0, { timeout: 15000 });
  await expect(
    page.getByText("选择轨迹查看，拖动地图探索。", { exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "切换当前列表可见性", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: /^(显示|隐藏) 索引未命中$/, exact: true }),
  ).toBeEnabled();
  await page
    .getByRole("button", { name: "显示 索引未命中", exact: true })
    .click();
  await expect(page.locator("[data-sonner-toaster]")).toContainText(
    "已更新地图显示",
  );
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, {
    timeout: 10000,
  });
  await expect(page.locator(".map-status")).toHaveCount(0);
});

test("browse eye buttons filter map lines and points, survive searches and style reload, and select all again", async ({
  page,
}) => {
  await loaded(page);
  const source = await overviewSource(page);
  const baseFilter = await page.evaluate(
    (s) => window.renderer!.map.getFilter(s + "-line"),
    source,
  );
  await page
    .getByRole("button", { name: "切换当前列表可见性", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "切换当前列表可见性", exact: true }),
  ).toHaveAttribute("data-visibility", "none");
  const checkbox = page.getByRole("button", {
    name: /^(隐藏|显示) 索引未命中$/,
    exact: true,
  });
  await expect(checkbox).toHaveAttribute("aria-pressed", "false");
  await expect
    .poll(() =>
      page.evaluate((s) => window.renderer!.map.getFilter(s + "-line"), source),
    )
    .toEqual(["all", baseFilter, ["in", ["get", "trackId"], ["literal", []]]]);
  await expect(checkbox).toBeEnabled();
  await checkbox.click();
  await expect(
    page.getByRole("button", { name: "切换当前列表可见性", exact: true }),
  ).toHaveAttribute("data-visibility", "mixed");
  await expect(page.locator("[data-sonner-toaster]")).toContainText(
    "已更新地图显示",
  );
  const filters = await page.evaluate(
    (s) =>
      ["line", "point"].map((role) =>
        window.renderer!.map.getFilter(s + "-" + role),
      ),
    source,
  );
  for (const filter of filters)
    expect(JSON.stringify(filter)).toMatch(/"literal",\["[^"]+"\]/);
  await filterTracks(page, "no-such-track");
  await expect(page.getByText("无匹配", { exact: true })).toBeVisible();
  expect(
    await page.evaluate(
      (s) => window.renderer!.map.getFilter(s + "-line"),
      source,
    ),
  ).toEqual(filters[0]);
  await page.evaluate(() => {
    const m = window.renderer!.map;
    m.setStyle(m.getStyle(), { diff: false });
  });
  await expect
    .poll(() =>
      page.evaluate(() => {
        const m = window.renderer!.map;
        const l = m
          .getStyle()
          ?.layers.find(
            (l) => l.id.startsWith("overview-") && l.id.endsWith("-line"),
          );
        return l && m.getFilter(l.id);
      }),
    )
    .toEqual(filters[0]);
  await filterTracks(page, "");
  await expect(checkbox).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.getByRole("button", {
      name: /^(显示|隐藏) 原始中文$/,
      exact: true,
    }),
  ).toHaveAttribute("aria-pressed", "false");
  await page
    .getByRole("button", { name: "切换当前列表可见性", exact: true })
    .click();
  await expect(checkbox).toHaveAttribute("aria-pressed", "false");
  await expect(
    page.getByRole("button", { name: "切换当前列表可见性", exact: true }),
  ).toHaveAttribute("data-visibility", "none");
  await page
    .getByRole("button", { name: "切换当前列表可见性", exact: true })
    .click();
  await expect(
    page.getByRole("button", {
      name: /^(显示|隐藏) 原始中文$/,
      exact: true,
    }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => overviewSource(page)).toBeTruthy();
  await checkbox.click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const m = window.renderer!.map;
        const l = m
          .getStyle()
          ?.layers.find(
            (l) => l.id.startsWith("overview-") && l.id.endsWith("-line"),
          );
        return l && JSON.stringify(m.getFilter(l.id));
      }),
    )
    .toContain('["!",["in"');
});

test("list toolbar and page jump keep pagination at the desktop panel bottom", async ({
  page,
}) => {
  await disableTrackCache(page);
  await page.route("**/api/overview/entries?*", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, total: 150 } });
  });
  await loaded(page);
  const panel = page.getByRole("complementary", { name: "地图控制面板" });
  await expect(panel.locator(".panel-header")).toBeHidden();
  const batch = panel
    .locator(".list-visibility-toolbar")
    .getByRole("button", { name: "批量操作" });
  await batch.click();
  await expect(batch).toHaveAttribute("aria-pressed", "true");
  await batch.click();
  const jump = panel.getByRole("spinbutton", { name: "跳转页码" });
  await jump.fill("3");
  const request = page.waitForRequest(
    (request) =>
      request.url().includes("/api/overview/entries?") &&
      new URL(request.url()).searchParams.get("offset") === "100",
  );
  await jump.press("Enter");
  await request;
  await expect(jump).toHaveValue("3");
  await expect(
    panel.getByRole("button", { name: "下一页", exact: true }),
  ).toBeDisabled();
  const panelBounds = await panel.boundingBox();
  const footerBounds = await panel.locator(".track-list-footer").boundingBox();
  expect(panelBounds).not.toBeNull();
  expect(footerBounds).not.toBeNull();
  expect(
    Math.abs(
      panelBounds!.y +
        panelBounds!.height -
        footerBounds!.y -
        footerBounds!.height,
    ),
  ).toBeLessThan(3);
});

test("multi-select separates selection scope from actions and preserves other pages", async ({
  page,
}) => {
  await disableTrackCache(page);
  await page.route("**/api/overview/entries?*", async (route) => {
    const fixtureUrl = new URL(route.request().url());
    fixtureUrl.searchParams.set("offset", "0");
    const response = await route.fetch({ url: fixtureUrl.toString() });
    const body = await response.json();
    const url = new URL(route.request().url());
    const entries = Array.from({ length: 51 }, (_, index) => ({
      ...body.entries[0],
      id: `batch-${index}`,
      name: `批量轨迹 ${index}`,
      entry: `batch/${index}.kml`,
    }));
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 50);
    await route.fulfill({
      response,
      json: {
        ...body,
        total: entries.length,
        entries: entries.slice(offset, offset + limit),
      },
    });
  });
  await loaded(page);
  const panel = page.getByRole("complementary", { name: "地图控制面板" });
  const visibility = panel.getByRole("button", {
    name: "切换当前列表可见性",
    exact: true,
  });
  await expect(visibility).toHaveAttribute("data-visibility", "all");
  await panel
    .getByRole("button", { name: "隐藏 批量轨迹 0", exact: true })
    .click();
  await expect(visibility).toHaveAttribute("data-visibility", "mixed");
  await panel.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(
    panel.getByRole("button", { name: "隐藏 批量轨迹 50", exact: true }),
  ).toBeVisible();
  await expect(visibility).toHaveAttribute("data-visibility", "mixed");
  await panel.getByRole("button", { name: "上一页", exact: true }).click();
  await visibility.click();
  await expect(visibility).toHaveAttribute("data-visibility", "none");
  await expect(visibility).toHaveAttribute(
    "title",
    "全部隐藏：点击全部显示（包含所有分页）",
  );
  await visibility.click();
  await expect(visibility).toHaveAttribute("data-visibility", "all");
  await panel.getByRole("button", { name: "批量操作", exact: true }).click();
  const actions = panel.getByRole("region", { name: "所选轨迹操作" });
  const scope = panel.getByRole("region", { name: "多选范围" });
  const all = scope.getByRole("checkbox", { name: "全选本页" });
  await expect(actions).toBeHidden();
  await panel
    .getByRole("button", { name: "勾选全部筛选结果", exact: true })
    .click();
  await expect(actions).toContainText("已选 51 条");
  await expect(
    panel.getByRole("button", { name: "切换当前列表可见性", exact: true }),
  ).toHaveCount(0);
  await panel
    .getByRole("button", { name: "清空全部勾选", exact: true })
    .click();
  await expect(actions).toBeHidden();
  await expect(scope).toHaveText("全选本页");

  await panel
    .getByRole("button", { name: "选择 batch/0.kml", exact: true })
    .click();
  await expect(
    panel.getByRole("checkbox", { name: "选择 批量轨迹 0", exact: true }),
  ).toBeChecked();
  await expect(all).toHaveAttribute("data-state", "indeterminate");
  await expect(
    panel.getByRole("button", { name: "勾选全部筛选结果", exact: true }),
  ).toHaveAttribute("aria-pressed", "mixed");
  await expect(actions).toContainText("已选 1 条");
  await expect(panel.getByRole("region", { name: "轨迹详情" })).toBeHidden();
  await all.click();
  await expect(actions).toContainText("已选 50 条");
  await panel
    .getByRole("button", { name: "勾选全部筛选结果", exact: true })
    .click();
  await expect(actions).toContainText("已选 51 条");
  await panel.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(
    panel.getByRole("checkbox", { name: "选择 批量轨迹 50", exact: true }),
  ).toBeChecked();
  await all.click();
  await expect(actions).toContainText("已选 50 条");
  await expect(
    panel.getByRole("button", { name: "勾选全部筛选结果", exact: true }),
  ).toHaveAttribute("aria-pressed", "mixed");
  await panel
    .getByRole("button", { name: "勾选全部筛选结果", exact: true })
    .click();
  await expect(actions).toContainText("已选 51 条");
  await panel
    .getByRole("button", { name: "清空全部勾选", exact: true })
    .click();
  await expect(actions).toBeHidden();
  await expect(scope).toBeVisible();
  await panel
    .getByRole("button", { name: "选择 batch/50.kml", exact: true })
    .click();
  await panel.getByRole("button", { name: "批量操作", exact: true }).click();
  await panel.getByRole("button", { name: "批量操作", exact: true }).click();
  await expect(scope).toHaveText("全选本页");
  await expect(actions).toBeHidden();
  await panel
    .getByRole("button", { name: "勾选全部筛选结果", exact: true })
    .click();
  await expect(actions.getByRole("button")).toHaveCount(1);
  await actions.getByRole("button", { name: "导出", exact: true }).click();
  await expect(page).toHaveURL(/panel=export/);
  await expect(panel).toContainText("已选择 51 条轨迹用于导出");
  await page.route("**/api/work/preview", (route) => route.abort());
  for (const kind of ["压缩包", "聚合KML"]) {
    await panel
      .getByRole("combobox", { name: "导出类型", exact: true })
      .click();
    await page.getByRole("option", { name: kind, exact: true }).click();
    const pending = page.waitForRequest("**/api/work/preview");
    await panel.getByRole("button", { name: "导出", exact: true }).click();
    const request = await pending;
    expect(request.postDataJSON().options.entries).toHaveLength(51);
    expect(request.postDataJSON().options.entries).toContain("batch/50.kml");
    expect(request.postDataJSON().operation).toBe(
      kind === "压缩包" ? "archive:backup" : "archive:rebuild",
    );
  }
});

for (const width of [1280, 390]) {
  test(`selected export can return or clear its selection at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await loaded(page);
    const panel = page.getByRole("complementary", { name: "地图控制面板" });
    const batch = panel.getByRole("button", { name: "批量操作", exact: true });
    const actions = panel.getByRole("region", { name: "所选轨迹操作" });
    const requests: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.url().includes("/api/work/") &&
        !request.url().endsWith("/api/work/prepare-export")
      )
        requests.push(request.url());
    });
    await batch.click();
    const choices = panel.getByRole("button", { name: /^选择 / });
    for (let index = 0; index < 3; index++) await choices.nth(index).click();
    await expect(actions).toContainText("已选 3 条");
    await actions.getByRole("button", { name: "导出", exact: true }).click();
    await expect(panel).toContainText("已选择 3 条轨迹用于导出");
    const cancel = panel.getByRole("button", { name: "取消选择并返回列表" });
    await expect(cancel).toBeInViewport({ ratio: 1 });
    await panel.getByRole("button", { name: "返回轨迹列表" }).click();
    await expect(actions).toContainText("已选 3 条");

    await page.getByRole("button", { name: "导出轨迹", exact: true }).click();
    await expect(panel).toContainText("轨迹库中的全部轨迹");
    await expect(cancel).toHaveCount(0);
    await page
      .getByRole("button", { name: "打开轨迹列表", exact: true })
      .click();
    await expect(actions).toContainText("已选 3 条");
    await actions.getByRole("button", { name: "导出", exact: true }).click();
    await panel
      .getByRole("combobox", { name: "导出类型", exact: true })
      .click();
    await page.getByRole("option", { name: "压缩包", exact: true }).click();
    await cancel.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/panel=library/);
    await expect(batch).toHaveAttribute("aria-pressed", "false");
    await expect(actions).toBeHidden();
    await batch.click();
    await expect(panel.getByRole("checkbox", { checked: true })).toHaveCount(0);
    await page.getByRole("button", { name: "导出轨迹", exact: true }).click();
    await expect(panel).toContainText("轨迹库中的全部轨迹");
    expect(requests).toEqual([]);
  });
}

test("PNG frames only the batch selection even when the selected track is hidden", async ({
  page,
}) => {
  await loaded(page);
  const panel = page.getByRole("complementary", { name: "地图控制面板" });
  const entry = "Default/2026-10-01 中文.kml";
  await panel
    .locator(".overview-row")
    .filter({
      has: page.getByRole("button", { name: `查看 ${entry}`, exact: true }),
    })
    .getByRole("button", { name: /^隐藏 / })
    .click();
  await panel.getByRole("button", { name: "批量操作", exact: true }).click();
  await panel
    .getByRole("button", { name: `选择 ${entry}`, exact: true })
    .click();
  await panel
    .getByRole("region", { name: "所选轨迹操作" })
    .getByRole("button", { name: "导出", exact: true })
    .click();
  await expect(panel).toContainText("已选择 1 条轨迹用于导出");
  await panel.getByRole("combobox", { name: "导出类型", exact: true }).click();
  await page.getByRole("option", { name: "PNG图像", exact: true }).click();
  await expect(page.getByRole("region", { name: "出图设置" })).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: "导出类型", exact: true }),
  ).toContainText("PNG图像");
  await page.getByRole("button", { name: "调整取景范围", exact: true }).click();
  await expect(page.getByText("出图轨迹 1 条 · 自动取景")).toBeVisible();
  await expect(
    panel.getByRole("heading", { name: "导出轨迹", exact: true }),
  ).toBeVisible();
  await panel.getByRole("combobox", { name: "导出类型" }).click();
  await page.getByRole("option", { name: "压缩包", exact: true }).click();
  await expect(panel.getByRole("region", { name: "出图设置" })).toHaveCount(0);
  await expect(
    panel.getByRole("combobox", { name: "压缩包格式" }),
  ).toBeVisible();
  await expect(panel).toContainText("已选择 1 条轨迹用于导出");
});

test("category filters support multiple choices and clearing", async ({
  page,
}) => {
  await loaded(page);
  const filter = page.getByRole("button", { name: "筛选", exact: true });
  await filter.click();
  const dialog = page.getByRole("dialog", { name: "筛选", exact: true });
  const categories = dialog.getByRole("combobox", {
    name: "轨迹分类",
    exact: true,
  });
  await categories.click();
  await page.getByRole("option", { name: "Default", exact: true }).click();
  await page.getByRole("option", { name: "Train", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(categories).toContainText("已选择 2 项");
  await dialog.getByRole("button", { name: "应用", exact: true }).click();
  await expect(
    page.getByRole("button", {
      name: "查看 Default/2026-10-01 中文.kml",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "查看 Train/same.kml", exact: true }),
  ).toBeVisible();
  await filter.click();
  await dialog
    .getByRole("button", { name: "移除 Default", exact: true })
    .click();
  await dialog.getByRole("button", { name: "应用", exact: true }).click();
  await expect(
    page.getByRole("button", {
      name: "查看 Default/2026-10-01 中文.kml",
      exact: true,
    }),
  ).toBeHidden();
  await expect(
    page.getByRole("button", { name: "查看 Train/same.kml", exact: true }),
  ).toBeVisible();
  await filter.click();
  await categories.click();
  await page.getByRole("option", { name: "清除选择", exact: true }).click();
  await expect(categories).toContainText("全部分类");
  await dialog.getByRole("button", { name: "应用", exact: true }).click();
  await expect(
    page.getByRole("button", {
      name: "查看 Default/2026-10-01 中文.kml",
      exact: true,
    }),
  ).toBeVisible();
});
