import { readFile } from "node:fs/promises";
import { test, expect, type Page } from "@playwright/test";
import { tool, filterTracks } from "./map-tools.js";
import { resetDisplay } from "./display-reset.js";
test.beforeEach(async ({ request }) => resetDisplay(request));

async function synced(page: Page) {
  await page.goto("/map?panel=library");
  await tool(page, "设置");
  await page.getByRole("button", { name: "本机缓存" }).click();
  await expect(
    page.getByText(/已缓存 ([1-9]\d*) \/ \1 份轨迹采样/),
  ).toBeVisible({ timeout: 15000 });
  const requests: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (
      /^\/api\/(work\/(preview|prepare-export|collection-sizes)|overview\/(entries|selection-bounds))$/.test(
        path,
      )
    )
      requests.push(path);
  });
  await tool(page, "轨迹库");
  return requests;
}
async function download(page: Page) {
  const pending = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const file = await pending;
  expect(file.suggestedFilename()).toBe("Default.Lightweight.kml");
  return readFile((await file.path())!, "utf8");
}
test("local search, select all and print bounds avoid a round trip", async ({
  page,
}) => {
  const requests = await synced(page);
  await filterTracks(page, "中文.kml");
  await expect(page.locator(".overview-row")).toHaveCount(1);
  await page.getByRole("button", { name: "批量操作", exact: true }).click();
  await page
    .getByRole("button", { name: "勾选全部筛选结果", exact: true })
    .click();
  const actions = page.getByRole("region", { name: "所选轨迹操作" });
  await expect(actions).toContainText("已选 1 条");
  await actions.getByRole("button", { name: "导出", exact: true }).click();
  await expect(page.getByText("已选择 1 条轨迹用于导出。")).toBeVisible();
  await tool(page, "出图");
  await page.getByRole("button", { name: "调整取景范围", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "生成预览图", exact: true }),
  ).toBeEnabled();
  expect(requests).toEqual([]);
});
test("local KML preview and download match the server after geometry eviction", async ({
  page,
  request,
}) => {
  const headers = { "X-Tracktool-Token": "e2e" };
  const fixture = await (
    await request.post("/api/test/edit-fixture", {
      headers,
      data: { segmentCount: 1, withAltitude: true },
    })
  ).json();
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    const requests = await synced(page);
    await page.getByRole("button", { name: "批量操作", exact: true }).click();
    await page
      .getByRole("button", { name: "选择 " + fixture.path, exact: true })
      .click();
    await page
      .getByRole("region", { name: "所选轨迹操作" })
      .getByRole("button", { name: "导出", exact: true })
      .click();
    await page.getByRole("combobox", { name: "导出类型" }).click();
    await page.getByRole("option", { name: "聚合KML", exact: true }).click();
    await page.getByRole("checkbox", { name: "轻量化", exact: true }).check();
    await expect(page.getByText(/本机生成 · 4 → 4 点/)).toBeVisible();
    expect(await download(page)).toContain(
      "120,30 120.01,30 120.02,30 120.03,30",
    );
    const altitude = page.getByRole("checkbox", { name: "保留海拔" });
    await expect(altitude).not.toBeChecked();
    await altitude.check();
    await expect(
      page.getByRole("button", { name: "查看节省空间" }),
    ).toHaveCount(0);
    await expect(page.getByText(/本机生成 · 4 → 4 点/)).toBeVisible();
    expect(await download(page)).toContain(
      "120,30,0 120.01,30 120.02,30,9 120.03,30,-13.75",
    );
    const slider = page.getByLabel("轨迹简化容差（米）");
    await slider.fill("5");
    await expect(page.getByText(/本机生成 · 4 → 2 点/)).toBeVisible();
    await expect(
      page.getByRole("button", { name: "导出", exact: true }),
    ).toBeInViewport({ ratio: 1 });
    await page.getByRole("button", { name: "在地图上预览" }).click();
    await expect
      .poll(() =>
        page.evaluate(() => window.renderer!.data?.features.length ?? 0),
      )
      .toBeGreaterThan(0);
    await page.getByRole("button", { name: "结束预览" }).click();
    const xml = await download(page);
    expect(xml).toContain("120,30,0 120.03,30,-13.75");
    expect(requests).toEqual([]);
    await page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open("tracktool-resources");
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction("tracks", "readwrite");
            tx.objectStore("tracks").clear();
            tx.oncomplete = () => {
              db.close();
              resolve();
            };
            tx.onabort = () => reject(tx.error);
          };
        }),
    );
    await slider.fill("10");
    await expect(page.getByText(/将由服务端导出/)).toBeVisible();
    await slider.fill("5");
    await expect(page.getByText(/将由服务端导出/)).toBeVisible();
    const req = page.waitForRequest("**/api/work/preview");
    expect(await download(page)).toBe(xml);
    expect((await req).postDataJSON().options.collection).toMatchObject({
      rdpToleranceMeters: 5,
      keepAltitude: true,
    });
    await page.getByRole("checkbox", { name: "轻量化", exact: true }).uncheck();
    await expect(altitude).toHaveCount(0);
  } finally {
    await request.post("/api/test/edit-cleanup", {
      headers,
      data: { id: fixture.id },
    });
  }
});

test("a warm catalog pages locally and rejects a mismatched snapshot on reload", async ({
  page,
}) => {
  const status = "**/api/overview?crs=*";
  const catalog = "**/api/overview/catalog?*";
  await page.route(status, async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (body.summary) {
      body.summary.entries += 51;
      body.summary.valid += 51;
    }
    await route.fulfill({ response, json: body });
  });
  await page.route(catalog, async (route) => {
    // The fixture expands a full server snapshot into a synthetic library.
    const url = new URL(route.request().url());
    url.searchParams.delete("base");
    url.searchParams.delete("since");
    const response = await route.fetch({ url: url.href });
    if (!response.ok()) return route.fulfill({ response });
    const body = await response.json();
    const source = body.entries.find((row: { entry: string }) =>
      row.entry.endsWith("中文.kml"),
    );
    for (let i = 0; i < 51; i++)
      body.fragments["local-" + i] = body.fragments[source.id];
    body.entries.unshift(
      ...Array.from({ length: 51 }, (_, i) => ({
        ...source,
        id: "local-" + i,
        name: "分页测试" + i,
        entry: "分页测试" + i + ".kml",
      })),
    );
    await route.fulfill({ response, json: body });
  });
  const requests = await synced(page);
  await page.reload();
  await expect(page.locator(".overview-row")).toHaveCount(50);
  await filterTracks(page, "分页测试");
  await expect(
    page.getByRole("button", { name: /^查看 分页测试/ }),
  ).toHaveCount(50);
  await page.getByRole("button", { name: "下一页", exact: true }).click();
  await expect(page.locator(".overview-row")).toHaveCount(1);
  await page.getByRole("button", { name: "批量操作", exact: true }).click();
  await page
    .getByRole("button", { name: "勾选全部筛选结果", exact: true })
    .click();
  await expect(
    page.getByRole("region", { name: "所选轨迹操作" }),
  ).toContainText("已选 51 条");
  expect(requests).toEqual([]);
  await page.unroute(status);
  await page.unroute(catalog);
  const reread = page.waitForResponse(catalog);
  await page.reload();
  await reread;
  await tool(page, "轨迹库");
  await filterTracks(page, "中文.kml");
  await expect(page.locator(".overview-row")).toHaveCount(1);
  expect(requests).toContain("/api/overview/entries");
});

test("analyzes full speed profiles in the browser across source, axis and width changes", async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const headers = { "X-Tracktool-Token": "e2e" };
  const fixture = await (
    await request.post("/api/test/analysis-fixture", {
      headers,
      data: { longSpeed: true },
    })
  ).json();
  try {
    await page.setViewportSize({ width: 390, height: 900 });
    await synced(page);
    const requests: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/analysis?") || r.url().includes("/geometry?"))
        requests.push(r.url());
    });
    await filterTracks(page, fixture.path);
    await page
      .getByRole("button", { name: "查看 " + fixture.path, exact: true })
      .click();
    const panel = page.getByRole("region", { name: "轨迹分析" });
    await panel
      .getByRole("group", { name: "图表指标" })
      .getByRole("button", { name: "速度" })
      .click();
    const chart = panel.getByRole("img", { name: /速度变化图/ });
    const spike = chart.locator('path[fill="#b45309"]');
    await expect(spike).toHaveCount(1);
    await panel
      .getByRole("group", { name: "图表横轴" })
      .getByRole("button", { name: "时间" })
      .click();
    await expect(chart).toHaveAttribute("aria-label", /经过时间/);
    const derived = panel.getByRole("button", { name: "坐标计算" });
    await derived.click();
    await expect(derived).toHaveAttribute("aria-pressed", "true");
    await expect(chart).toBeVisible();
    await expect(spike).toHaveCount(0);
    await page.setViewportSize({ width: 350, height: 900 });
    await panel.getByRole("button", { name: "轨迹自带" }).click();
    await expect(spike).toHaveCount(1);
    expect(requests).toEqual([]);
  } finally {
    await request.post("/api/test/edit-cleanup", {
      headers,
      data: { id: fixture.id },
    });
  }
});
