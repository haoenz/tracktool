import { filterTracks, tool, pickEditorPoint } from "./map-tools.js";
import { test, expect, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { resetDisplay } from "./display-reset.js";
test.use({ actionTimeout: 10000 });
async function call<T>(page: Page, url: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ url, body }) => {
      const r = await fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "x-tracktool-token": document.querySelector<HTMLMetaElement>(
            'meta[name="tracktool-token"]',
          )!.content,
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    { url, body },
  ) as Promise<T>;
}
async function save(page: Page, label = "保存") {
  const saved = page
    .locator('[data-sonner-toast][data-type="success"]')
    .getByText("编辑已保存，旧版本保留在历史中。", { exact: true });
  await expect(saved).toHaveCount(0, { timeout: 10000 });
  await page.getByRole("button", { name: label, exact: true }).click();
  await expect(saved).toBeVisible({ timeout: 20000 });
}

test("saved geometry and display changes reach detail and map before the manifest and tiles", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.goto("/map?panel=library");
  const other = await call<{ id: string }>(page, "/api/test/edit-fixture", {
    segmentCount: 1,
  });
  const fixture = await call<{ id: string; path: string }>(
    page,
    "/api/test/edit-fixture",
    {},
  );
  let unblockStatus!: () => void, unblockTiles!: () => void;
  const statusGate = new Promise<void>((resolve) => (unblockStatus = resolve));
  const tileGate = new Promise<void>((resolve) => (unblockTiles = resolve));
  const layers = () =>
    page.evaluate(
      ({ id, otherId }) => {
        const { map, data } = window.renderer!;
        const line = map
          .getStyle()
          .layers.find(
            (l) =>
              l.id.startsWith("overview-") &&
              l.id.endsWith("-line") &&
              Array.isArray(map.getPaintProperty(l.id, "line-color")),
          );
        const rendered = (layer: string) =>
          map
            .queryRenderedFeatures({ layers: [layer] })
            .map((f) => f.properties.trackId);
        const tiles = line ? rendered(line.id) : [];
        return {
          version: line?.id.slice(9, 41),
          inTiles: tiles.includes(id),
          otherVisible: tiles.includes(otherId),
          overlay: rendered("track-lines").includes(id),
          segments: data.features.filter((f) => f.properties.trackId === id)
            .length,
        };
      },
      { id: fixture.id, otherId: other.id },
    );
  try {
    await filterTracks(page, fixture.path.split("/").at(-1)!);
    await page
      .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
      .click();
    const distance = page.locator(".track-stats dd").first();
    await expect(distance).toHaveText("4.8 km");
    await page.evaluate(() => {
      window.renderer!.map.jumpTo({ center: [120.025, 30], zoom: 11 });
    });
    const status = await call<{ version: string }>(
      page,
      "/api/overview?crs=wgs84",
    );
    await expect.poll(layers).toMatchObject({
      version: status.version,
      inTiles: true,
      otherVisible: true,
      overlay: false,
      segments: 0,
    });
    await page.getByRole("button", { name: "分段管理", exact: true }).click();
    await page
      .getByRole("button", { name: /之间补绘轨迹/ })
      .first()
      .click();
    await page.getByRole("combobox", { name: "补绘方式" }).click();
    await page.getByRole("option", { name: "上传轨迹", exact: true }).click();
    await page.getByLabel("导入 KML 轨迹").setInputFiles({
      name: "gap.kml",
      mimeType: "application/vnd.google-earth.kml+xml",
      buffer: Buffer.from(
        '<kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><LineString><coordinates>120.03,30 120.035,30.01 120.04,30</coordinates></LineString></Placemark></kml>',
      ),
    });
    await expect(page.getByText("检查通过 · 3 点")).toBeVisible();
    let requested = false,
      pending = false;
    await page.route(/\/api\/overview\?crs=/, async (route) => {
      requested = true;
      await statusGate;
      await route.continue();
    });
    await page.route("**/api/overview/tiles/**", async (route) => {
      if (!route.request().url().includes(status.version)) {
        pending = true;
        await tileGate;
      }
      await route.continue();
    });
    await save(page);
    await expect(page.getByText(/· 手绘/)).toBeVisible();
    await page.getByRole("button", { name: "返回详情", exact: true }).click();
    await expect(distance).toHaveText("9.2 km");
    await expect.poll(layers).toEqual({
      version: status.version,
      inTiles: false,
      otherVisible: true,
      overlay: true,
      segments: 3,
    });
    expect(requested).toBe(true);

    // Same KML and statistics, but a different presentation.
    await page.getByRole("button", { name: "分段管理", exact: true }).click();
    await page.getByRole("button", { name: "隐藏片段 2", exact: true }).click();
    await save(page);
    await expect(
      page.getByRole("button", { name: "显示片段 2", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "返回详情", exact: true }).click();
    const live = {
      version: status.version,
      inTiles: false,
      otherVisible: true,
      overlay: true,
      segments: 2,
    };
    await expect.poll(layers).toEqual(live);
    unblockStatus();
    await expect.poll(() => pending).toBe(true);
    expect(await layers()).toEqual(live);
    await expect(distance).toHaveText("9.2 km");
    unblockTiles();
    await expect.poll(layers).toEqual({
      version: expect.stringMatching(/^[a-f0-9]{32}$/),
      inTiles: true,
      otherVisible: true,
      overlay: false,
      segments: 0,
    });
    expect((await layers()).version).not.toBe(status.version);
  } finally {
    unblockStatus();
    unblockTiles();
    await call(page, "/api/test/edit-cleanup", { id: fixture.id });
    await call(page, "/api/test/edit-cleanup", { id: other.id });
  }
});

test("history rollback downloads a backup and removes the newer timeline without adding a record", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/map?panel=library");
  const fixture = await call<{ id: string; path: string }>(
    page,
    "/api/test/edit-fixture",
    {},
  );
  try {
    const initial = await call<{
      entry: { version_id: string; presentation_id: string };
    }>(page, `/api/tracks/${fixture.id}`);
    await tool(page, "轨迹库");
    await filterTracks(page, fixture.path.split("/").at(-1)!);
    await page
      .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
      .click();
    await page.getByRole("button", { name: "编辑轨迹", exact: true }).click();
    await page.getByRole("button", { name: "断开轨迹", exact: true }).click();
    await pickEditorPoint(page, 1);
    await save(page);
    await page
      .getByRole("button", { name: "返回编辑操作", exact: true })
      .click();
    await page.getByRole("button", { name: "返回详情", exact: true }).click();
    await page.getByRole("button", { name: "历史记录", exact: true }).click();
    const timeline = page.getByRole("list", { name: "操作时间线" });
    const records = timeline.getByRole("listitem");
    await expect(records).toHaveCount(2);
    await expect(
      page.getByRole("button", { name: "更多历史操作" }),
    ).toHaveCount(0);
    await timeline.getByRole("button", { name: /^导入轨迹/ }).click();
    await records.last().getByRole("button", { name: "更多历史操作" }).click();
    await page
      .getByRole("button", { name: "回退到此状态并删除后续历史", exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "回退到此状态并删除后续历史",
    });
    await expect(dialog).toContainText(
      "将永久删除 1 个轨迹版本和 1 个展示快照",
    );
    await expect(
      dialog.getByRole("list", { name: "将删除的历史记录" }),
    ).toContainText("断开轨迹");
    const download = page.waitForEvent("download");
    await dialog.getByRole("button", { name: "下载完整 SQLite 备份" }).click();
    const backup = await download;
    expect(
      (await readFile((await backup.path())!)).subarray(0, 16).toString(),
    ).toBe("SQLite format 3\0");
    const beforeRollback = await call<{ events: unknown[] }>(
      page,
      `/api/tracks/${fixture.id}/history`,
    );
    expect(beforeRollback.events).toHaveLength(2);
    await dialog.getByRole("button", { name: "确认回退并永久删除" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(records).toHaveCount(1);
    await expect(records.first()).toContainText("导入轨迹 · 当前状态");
    const result = await call<{ entry: unknown }>(
      page,
      `/api/tracks/${fixture.id}`,
    );
    expect(result.entry).toMatchObject({
      version_id: initial.entry.version_id,
      presentation_id: initial.entry.presentation_id,
    });
  } finally {
    await call(page, "/api/test/edit-cleanup", { id: fixture.id });
  }
});

for (const width of [1280, 390])
  test(`version editing, drawing, visibility and history preview at ${width}px`, async ({
    page,
    request,
  }) => {
    test.setTimeout(90000);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    await resetDisplay(request);
    await page.goto("/map?panel=library");
    const fixture = await call<{ id: string; path: string }>(
      page,
      "/api/test/edit-fixture",
      {},
    );
    try {
      const openEditor = async (view = "编辑轨迹") => {
        await tool(page, "轨迹库");
        await filterTracks(page, fixture.path.split("/").at(-1)!);
        await page
          .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
          .click();
        await page.getByRole("button", { name: view, exact: true }).click();
      };
      await openEditor();
      await page.getByRole("button", { name: "断开轨迹", exact: true }).click();
      await pickEditorPoint(page, 1);
      await save(page);
      await page.reload();
      await openEditor("分段管理");
      const insert = page.getByRole("button", {
        name: "在片段 1与片段 2之间补绘轨迹",
        exact: true,
      });
      const connection = page.getByRole("combobox", {
        name: "片段 1与片段 2的中断原因",
      });
      await expect(insert).toHaveText("补绘");
      await expect(connection).toHaveText("未知");
      await expect(connection).toHaveCSS("border-top-width", "0px");
      const list = page.getByRole("list", { name: "显示片段列表" });
      expect((await connection.boundingBox())!.width).toBeLessThan(
        (await list.boundingBox())!.width / 2,
      );
      if (width <= 700) {
        for (const control of [connection, insert])
          expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(
            44,
          );
      }
      const classify = async (label: string) => {
        await connection.click();
        await page.getByRole("option", { name: label, exact: true }).click();
        await expect(connection).toHaveText(label);
      };
      await classify("隧道");
      await expect(insert).toBeDisabled();
      await classify("未知");
      await expect(insert).toBeEnabled();
      await classify("其它");
      const closeEditor = () =>
        width <= 700
          ? page.getByRole("button", { name: /调整面板高度/ }).press("Home")
          : page.getByRole("button", { name: "收起菜单", exact: true }).click();
      for (const discard of [false, true]) {
        const prompt = page.waitForEvent("dialog");
        const closing = closeEditor();
        const dialog = await prompt;
        expect(dialog.message()).toContain("放弃并结束编辑");
        if (discard) await dialog.accept();
        else await dialog.dismiss();
        await closing;
        if (!discard) {
          await expect(connection).toContainText("其它");
          await expect(
            page.getByRole("button", { name: "保存", exact: true }),
          ).toBeEnabled();
        }
      }
      await expect(page.locator("#map-panel")).toBeHidden();
      await tool(page, "轨迹库");
      await page.getByRole("button", { name: "分段管理", exact: true }).click();
      await expect(connection).toContainText("未知");
      await expect(insert).toBeEnabled();
      await page
        .getByRole("button", {
          name: "在片段 1与片段 2之间补绘轨迹",
          exact: true,
        })
        .click();
      await expect(
        page.getByRole("heading", { name: "补绘轨迹", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "返回分段管理", exact: true }),
      ).toHaveCount(1);
      const map = page.getByRole("region", { name: "段编辑地图" });
      await expect(map).toHaveAttribute("data-status", "ready", {
        timeout: 20000,
      });
      await map.scrollIntoViewIfNeeded();
      const canvas = page.locator(".maplibregl-canvas");
      // Click the visible viewport; the shared map canvas extends beyond it
      // to support the print frame without recreating the map.
      const viewport = page.locator(".map-stage");
      await viewport.click({
        position: { x: width > 700 ? 700 : 120, y: 220 },
      });
      await viewport.click({
        position: { x: width > 700 ? 750 : 160, y: 240 },
      });
      await expect(page.getByText(/已画 2 点/)).toBeVisible();
      await canvas.screenshot({ path: test.info().outputPath("drawing.png") });
      await save(page);
      await page.getByRole("button", { name: "返回详情", exact: true }).click();
      await page.getByRole("button", { name: "分段管理", exact: true }).click();
      const display = page.getByRole("region", {
        name: "分段管理",
        exact: true,
      });
      const displaySave = display.getByRole("button", {
        name: "保存",
        exact: true,
      });
      await expect(displaySave).toBeDisabled();
      const annotation = display.getByRole("combobox", {
        name: "片段 1与片段 4的中断原因",
      });
      await expect(annotation).toContainText("未知");
      await annotation.click();
      await page.getByRole("option", { name: "隧道", exact: true }).click();
      await expect(
        display.getByRole("button", { name: /之间补绘轨迹/ }).first(),
      ).toBeDisabled();
      await display.getByRole("button", { name: "取消", exact: true }).click();
      await expect(displaySave).toBeDisabled();
      await expect(annotation).toContainText("未知");
      await annotation.click();
      await page.getByRole("option", { name: "隧道", exact: true }).click();
      await save(page);
      await expect(displaySave).toBeDisabled();
      await expect(display.getByText(/显示.*隧道连接线/)).toHaveCount(0);
      await expect
        .poll(async () => (await draftConnections(page))?.length)
        .toBe(1);

      await page
        .getByRole("button", { name: "隐藏片段 4", exact: true })
        .click();
      await save(page, "保存");
      await expect(
        page.getByRole("button", { name: "显示片段 4", exact: true }),
      ).toBeVisible();
      for (const ordinal of [1, 2, 3])
        await page
          .getByRole("button", { name: `隐藏片段 ${ordinal}`, exact: true })
          .click();
      await save(page, "保存");
      await expect(
        page.getByRole("button", { name: "定位轨迹", exact: true }),
      ).toHaveCount(0);
      await page.getByRole("button", { name: "返回详情", exact: true }).click();
      await page.getByRole("button", { name: "历史记录", exact: true }).click();
      const timeline = page.getByRole("list", { name: "操作时间线" });
      await expect(timeline.getByRole("button").first()).toContainText(
        "当前状态",
      );
      await expect(
        timeline.getByRole("button", { name: /调整显示/ }),
      ).toHaveCount(3);
      const oldest = timeline
        .getByRole("listitem")
        .last()
        .getByRole("button")
        .first();
      await oldest.click();
      await expect(oldest).toHaveAttribute("aria-pressed", "true");
      await expect(
        page.getByRole("button", { name: "恢复到此状态", exact: true }),
      ).toHaveCount(0);
      const download = page.waitForEvent("download");
      await page
        .getByRole("button", { name: "下载此时的 KML", exact: true })
        .click();
      const file = await download;
      expect(await readFile((await file.path())!, "utf8")).toContain(
        "120,30 120.01,30 120.02,30 120.03,30",
      );
      await page.getByRole("button", { name: "返回详情", exact: true }).click();
      await page.getByRole("button", { name: "历史记录", exact: true }).click();
      await expect(timeline.getByRole("button").first()).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(timeline.getByRole("button").first()).toContainText(
        "当前状态",
      );
      await expect(timeline.getByRole("button").first()).toContainText(
        "调整显示",
      );
      await expect(page.getByText("编辑任务", { exact: true })).toHaveCount(0);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await call(page, "/api/test/edit-cleanup", { id: fixture.id });
    }
  });

for (const width of [1280, 390])
  test(`drawing shows the actual snapped segments and clears each end independently at ${width}px`, async ({
    page,
    request,
  }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width, height: 900 });
    await resetDisplay(request);
    await page.goto("/map?panel=library");
    const fixture = await call<{ id: string; path: string }>(
      page,
      "/api/test/edit-fixture",
      { segmentCount: 3 },
    );
    try {
      await filterTracks(page, fixture.path.split("/").at(-1)!);
      await page
        .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
        .click();
      await page.getByRole("button", { name: "分段管理", exact: true }).click();
      await page
        .getByRole("button", { name: "在片段 1与片段 2之间补绘轨迹" })
        .click();
      const start = page.getByRole("button", { name: "取消起点吸附" });
      const end = page.getByRole("button", { name: "取消终点吸附" });
      const undo = page.getByRole("button", { name: "撤回", exact: true });
      await expect(page.getByText("已画 0 点")).toBeVisible();
      await pickEditorPoint(page, 3);
      await expect(page.getByText("起点 · 片段 1 末尾")).toBeVisible();
      await expect(end).toHaveCount(0);
      // Snap past the next segment to distinguish the target from the insertion position.
      await pickEditorPoint(page, 0, false, 2);
      await expect(page.getByText("终点 · 片段 3 开头")).toBeVisible();
      await start.press("Enter");
      await expect(start).toHaveCount(0);
      await end.click();
      await expect(end).toHaveCount(0);
      await expect(page.getByText("已画 2 点")).toBeVisible();
      await undo.click();
      await undo.click();
      await pickEditorPoint(page, 3, false);
      await pickEditorPoint(page, 0, false, 1);
      await expect(page.getByText("终点 · 片段 2 开头")).toBeVisible();
      await undo.click();
      await expect(end).toHaveCount(0);
      await expect(start).toBeVisible();
      await pickEditorPoint(page, 0, false, 1);
      await save(page);
      await expect(page.getByText(/· 手绘/)).toBeVisible();
      await page
        .getByRole("button", { name: /之间补绘轨迹/ })
        .first()
        .click();
      await expect(page.getByText("已画 0 点")).toBeVisible();
      await expect(start).toHaveCount(0);
      await expect(end).toHaveCount(0);
    } finally {
      await call(page, "/api/test/edit-cleanup", { id: fixture.id });
    }
  });

for (const width of [1280, 390])
  test(`stages drawings across gaps and saves one version at ${width}px`, async ({
    page,
    request,
  }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width, height: 900 });
    await resetDisplay(request);
    await page.goto("/map?panel=library");
    const fixture = await call<{ id: string; path: string }>(
      page,
      "/api/test/edit-fixture",
      { segmentCount: 3 },
    );
    const history = () =>
      call<{ events: unknown[] }>(page, `/api/tracks/${fixture.id}/history`);
    const ready = Promise.withResolvers<void>();
    let submissions = 0;
    await page.route("**/api/tracks/edit-previews", async (route) => {
      submissions++;
      await ready.promise;
      await route.continue();
    });
    try {
      const insert = (i: number) =>
        page.getByRole("button", {
          name: `在片段 ${i}与片段 ${i + 1}之间补绘轨迹`,
        });
      const stage = page.getByRole("button", { name: "暂存", exact: true });
      const saveAll = page.getByRole("button", {
        name: "保存全部",
        exact: true,
      });
      await filterTracks(page, fixture.path.split("/").at(-1)!);
      await page
        .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
        .click();
      await page.getByRole("button", { name: "分段管理", exact: true }).click();
      await insert(1).click();
      await expect(stage).toBeDisabled();
      await pickEditorPoint(page, 3);
      await pickEditorPoint(page, 0, false, 1);
      await stage.click();
      const staged = page.getByRole("button", { name: "定位暂存补绘 1" });
      await expect(staged).toContainText("2 点");
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              window.renderer?.data?.features.filter(
                (f) => f.properties?.segment_id === "ux-add",
              ).length,
          ),
        )
        .toBe(1);
      await insert(2).click();
      await page.getByRole("button", { name: "返回分段管理" }).click();
      await expect(staged).toBeVisible();
      await insert(2).click();
      await page.getByRole("combobox", { name: "补绘方式" }).click();
      await page.getByRole("option", { name: "上传轨迹", exact: true }).click();
      const upload = async () => {
        await page.getByLabel("导入 KML 轨迹").setInputFiles({
          name: "second.kml",
          mimeType: "application/vnd.google-earth.kml+xml",
          buffer: Buffer.from(
            '<kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><LineString><coordinates>120.05,30,11 120.055,30,12 120.06,30,13</coordinates></LineString></Placemark></kml>',
          ),
        });
        await expect(stage).toBeEnabled();
      };
      await upload();
      await stage.click();
      await page.getByRole("button", { name: "移除暂存补绘 2" }).click();
      await expect(staged).toBeVisible();
      await insert(2).click();
      await upload();
      if (width > 700) await stage.click();
      expect(submissions).toBe(0);
      expect((await history()).events).toHaveLength(1);
      await saveAll.click();
      await expect(saveAll).toHaveAttribute("aria-busy", "true");
      await expect(saveAll.locator(".animate-spin")).toBeVisible();
      await expect(page.getByText(/正在处理|正在检查轨迹/)).toHaveCount(0);
      ready.resolve();
      await expect(page.getByText(/· 手绘/)).toHaveCount(2, { timeout: 20000 });
      await expect(staged).toHaveCount(0);
      expect(submissions).toBe(1);
      expect((await history()).events).toHaveLength(2);
      const result = await call<{
        settings: { order: string[] };
        segments: { segment_id: string; point_count: number }[];
      }>(page, `/api/tracks/${fixture.id}`);
      expect(
        result.settings.order.map(
          (id) => result.segments.find((s) => s.segment_id === id)!.point_count,
        ),
      ).toEqual([4, 2, 2, 3, 2]);
    } finally {
      ready.resolve();
      await call(page, "/api/test/edit-cleanup", { id: fixture.id });
    }
  });

for (const width of [1280, 390])
  test(`split into named, tagged journeys with a concise confirmation at ${width}px`, async ({
    page,
  }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/map?panel=library");
    const fixture = await call<{ id: string; path: string }>(
      page,
      "/api/test/edit-fixture",
      { segmentCount: 3 },
    );
    const splitEntries = new Set<string>();
    try {
      await tool(page, "轨迹库");
      await filterTracks(page, fixture.path.split("/").at(-1)!);
      await page
        .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
        .click();
      await page.getByRole("button", { name: "编辑轨迹", exact: true }).click();
      await page.getByRole("button", { name: "拆分行程", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "确认", exact: true }),
      ).toBeDisabled();
      const cancel = page.getByRole("button", { name: "取消", exact: true });
      await expect(cancel).toBeDisabled();
      await page
        .getByRole("button", { name: "定位片段 2", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: "定位片段 2", exact: true }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(cancel).toBeDisabled();
      await page
        .getByRole("button", { name: "行程 1 活动标签", exact: true })
        .click();
      await page.keyboard.press("Escape");
      await expect(cancel).toBeDisabled();
      await expect(
        page.getByRole("region", { name: "行程 2", exact: true }),
      ).toHaveCount(0);
      const boundary = page.getByRole("button", {
        name: "在片段 2 与片段 3 之间拆分",
        exact: true,
      });
      await boundary.focus();
      await page.keyboard.press("Enter");
      await expect(
        page.getByRole("textbox", { name: "行程 2 名称", exact: true }),
      ).toBeFocused();
      await expect(
        page
          .getByRole("region", { name: "行程 1", exact: true })
          .getByRole("button", { name: /^定位片段/ }),
      ).toHaveCount(2);
      await expect(
        page
          .getByRole("region", { name: "行程 2", exact: true })
          .getByRole("button", { name: /^定位片段/ }),
      ).toHaveCount(1);
      for (const [i, tag] of [
        [1, "徒步"],
        [2, "火车"],
      ] as const) {
        await page
          .getByRole("button", { name: `行程 ${i} 活动标签`, exact: true })
          .click();
        const picker = page.getByRole("group", {
          name: `行程 ${i} 活动标签`,
          exact: true,
        });
        if (i === 2)
          await picker.getByRole("tab", { name: "轨道", exact: true }).click();
        await picker.getByRole("button", { name: tag, exact: true }).click();
      }
      const firstName = page.getByRole("textbox", {
        name: "行程 1 名称",
        exact: true,
      });
      const secondName = page.getByRole("textbox", {
        name: "行程 2 名称",
        exact: true,
      });
      const originalName = await firstName.inputValue();
      await firstName.fill("");
      await expect(
        page.getByText("请为每条行程填写名称。", { exact: true }),
      ).toBeVisible();
      await firstName.fill(originalName);
      await secondName.fill(`${originalName}-返程`);
      await page
        .getByRole("region", { name: "行程分组", exact: true })
        .screenshot({
          path: test.info().outputPath(`split-journey-${width}.png`),
        });
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
      ).toBe(true);
      await page.getByRole("button", { name: "确认", exact: true }).click();
      const confirmation = page.getByRole("dialog", { name: "确认拆分行程" });
      await expect(confirmation).toContainText("将生成以下 2 条行程");
      await expect(confirmation).not.toContainText("有效期");
      await expect(
        confirmation.getByRole("list", { name: "拆分结果" }),
      ).toContainText("徒步 · 2 个片段 · 6 点");
      await expect(
        confirmation.getByRole("list", { name: "拆分结果" }),
      ).toContainText("火车 · 1 个片段 · 2 点");
      await confirmation
        .getByRole("button", { name: "返回修改", exact: true })
        .click();
      await expect(secondName).toHaveValue(`${originalName}-返程`);
      await page.getByRole("button", { name: "确认", exact: true }).click();
      await expect(confirmation).toBeVisible();
      await confirmation
        .getByRole("button", { name: "确认", exact: true })
        .click();
      await expect(confirmation).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "编辑轨迹", exact: true }),
      ).toBeVisible({ timeout: 20000 });
      const list = await call<{ entries: { id: string; path: string }[] }>(
        page,
        `/api/tracks?search=${encodeURIComponent(
          fixture.path
            .split("/")
            .at(-1)!
            .replace(/\.kml$/, ""),
        )}`,
      );
      expect(list.entries).toHaveLength(2);
      for (const entry of list.entries) {
        splitEntries.add(entry.id);
        const d = await call<{
          entry: { version_id: string };
          segments: { point_count: number }[];
        }>(page, `/api/tracks/${entry.id}`);
        const t = await call<{ tag: string }>(
          page,
          `/api/tracks/${entry.id}/tag?version_id=${d.entry.version_id}`,
        );
        expect(["徒步", "火车"]).toContain(t.tag);
        expect(d.segments.map((segment) => segment.point_count)).toEqual(
          t.tag === "徒步" ? [4, 2] : [2],
        );
      }
      if (width === 1280) {
        await page
          .getByRole("button", { name: "历史记录", exact: true })
          .click();
        await page
          .getByRole("button", { name: "撤销拆分", exact: true })
          .click();
        await page
          .getByRole("button", { name: "确认撤销拆分", exact: true })
          .click();
        await expect(
          page
            .locator('[data-sonner-toast][data-type="success"]')
            .getByText("已恢复，恢复前的状态仍保留在历史中。", { exact: true }),
        ).toBeVisible({ timeout: 20000 });
      }
    } finally {
      const remaining = await call<{ entries: { id: string }[] }>(
        page,
        `/api/tracks?search=${encodeURIComponent(
          fixture.path
            .split("/")
            .at(-1)!
            .replace(/\.kml$/, ""),
        )}`,
      );
      for (const entry of remaining.entries) splitEntries.add(entry.id);
      splitEntries.delete(fixture.id);
      for (const id of splitEntries)
        await call(page, "/api/test/edit-cleanup", { id });
      await call(page, "/api/test/edit-cleanup", { id: fixture.id });
    }
  });

for (const segmentCount of [1, 3] as const)
  test(`prune and split journey handle ${segmentCount} source segments`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await page.goto("/map?panel=library");
    const fixture = await call<{ id: string; path: string }>(
      page,
      "/api/test/edit-fixture",
      { segmentCount },
    );
    try {
      await tool(page, "轨迹库");
      await filterTracks(page, fixture.path.split("/").at(-1)!);
      await page
        .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
        .click();
      await page.getByRole("button", { name: "编辑轨迹", exact: true }).click();
      await page
        .getByRole("button", { name: "删除轨迹点", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: "查找漂移点" }),
      ).toBeVisible();
      const segments = page.getByLabel("选择编辑片段", { exact: true });
      if (segmentCount === 1) await expect(segments).toHaveCount(0);
      else await expect(segments.getByRole("button")).toHaveCount(segmentCount);
      await page
        .getByRole("button", { name: "返回编辑操作", exact: true })
        .click();
      await page.getByRole("button", { name: "拆分行程", exact: true }).click();
      if (segmentCount === 1) {
        await expect(
          page.getByRole("button", { name: "确认", exact: true }),
        ).toBeDisabled();
        await expect(
          page.getByText("当前只有一个片段，需先断开轨迹才能拆分行程。", {
            exact: true,
          }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "去断开轨迹", exact: true }),
        ).toHaveCount(0);
        return;
      }
      const splitFirst = page.getByRole("button", {
        name: "在片段 1 与片段 2 之间拆分",
        exact: true,
      });
      const splitSecond = page.getByRole("button", {
        name: "在片段 2 与片段 3 之间拆分",
        exact: true,
      });
      await splitSecond.click();
      const secondName = page.getByRole("textbox", {
        name: "行程 2 名称",
        exact: true,
      });
      await secondName.fill("返程");
      await page
        .getByRole("button", { name: "行程 2 活动标签", exact: true })
        .click();
      await page
        .getByRole("group", { name: "行程 2 活动标签", exact: true })
        .getByRole("button", { name: "徒步", exact: true })
        .click();
      await splitFirst.click();
      await expect(
        page.getByRole("textbox", { name: "行程 3 名称", exact: true }),
      ).toHaveValue("返程");
      await expect(
        page.getByRole("button", { name: "行程 3 活动标签", exact: true }),
      ).toContainText("徒步");
      await expect(
        page
          .getByRole("region", { name: "行程分组", exact: true })
          .getByRole("button", { name: /之间拆分$/ }),
      ).toHaveCount(0);
      for (const i of [1, 2, 3]) {
        const group = page.getByRole("region", {
          name: `行程 ${i}`,
          exact: true,
        });
        await expect(
          group.getByRole("button", { name: /^定位片段/ }),
        ).toHaveCount(1);
        await expect(
          group.getByRole("button", { name: `定位片段 ${i}`, exact: true }),
        ).toBeVisible();
      }
      await page
        .getByRole("button", { name: "将行程 2 并入上一行程", exact: true })
        .click();
      await expect(
        page.getByRole("textbox", { name: "行程 1 名称", exact: true }),
      ).toBeFocused();
      await expect(secondName).toHaveValue("返程");
      await expect(
        page.getByRole("button", { name: "行程 2 活动标签", exact: true }),
      ).toContainText("徒步");
      await expect(
        page
          .getByRole("region", { name: "行程 1", exact: true })
          .getByRole("button", { name: /^定位片段/ }),
      ).toHaveCount(2);
      await page
        .getByRole("button", { name: "将行程 2 并入上一行程", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: "确认", exact: true }),
      ).toBeDisabled();
      await expect(
        page
          .getByRole("region", { name: "行程 1", exact: true })
          .getByRole("button", { name: /^定位片段/ }),
      ).toHaveCount(3);
      await splitFirst.click();
      await page.getByRole("button", { name: "取消", exact: true }).click();
      await expect(
        page.getByRole("region", { name: "行程 2", exact: true }),
      ).toHaveCount(0);
      await expect(
        page
          .getByRole("region", { name: "行程 1", exact: true })
          .getByRole("button", { name: /^定位片段/ }),
      ).toHaveCount(3);
      await expect(
        page.getByRole("button", { name: "取消", exact: true }),
      ).toBeDisabled();
    } finally {
      await call(page, "/api/test/edit-cleanup", { id: fixture.id });
    }
  });

for (const width of [1280, 390])
  test(`imports only one untimed local LineString at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/map?panel=library");
    const fixture = await call<{ id: string; path: string }>(
      page,
      "/api/test/edit-fixture",
      {},
    );
    try {
      await filterTracks(page, fixture.path.split("/").at(-1)!);
      await page
        .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
        .click();
      await page.getByRole("button", { name: "分段管理", exact: true }).click();
      await page
        .getByRole("button", { name: /之间补绘轨迹/ })
        .first()
        .click();
      await page.getByRole("combobox", { name: "补绘方式" }).click();
      await page.getByRole("option", { name: "上传轨迹", exact: true }).click();
      const upload = page.getByLabel("导入 KML 轨迹");
      const line =
        "<LineString><coordinates>120,30,12 120.001,30.001,25</coordinates></LineString>";
      const kml = (body: string) =>
        `<kml xmlns="http://www.opengis.net/kml/2.2"><Placemark>${body}</Placemark></kml>`;
      for (const [body, label, detail] of [
        [
          line + line,
          "包含多条 LineString",
          "只能上传一条 LineString，当前有 2 条",
        ],
        [
          `<TimeStamp><when>2026-01-01</when></TimeStamp>${line}`,
          "包含时间信息",
          "",
        ],
      ] as const) {
        await upload.setInputFiles({
          name: "invalid.kml",
          mimeType: "application/vnd.google-earth.kml+xml",
          buffer: Buffer.from(kml(body)),
        });
        const row = page.getByRole("article", { name: "invalid.kml" });
        await expect(row.getByText(label)).toBeVisible();
        if (detail) await expect(page.getByText(detail)).toBeVisible();
        await expect(
          page.getByRole("button", { name: "保存", exact: true }),
        ).toBeDisabled();
      }
      await upload.setInputFiles({
        name: "line.kml",
        mimeType: "application/vnd.google-earth.kml+xml",
        buffer: Buffer.from(kml(line)),
      });
      await expect(
        page
          .getByRole("article", { name: "line.kml" })
          .getByText("检查通过 · 2 点"),
      ).toBeVisible();
      await save(page);
      const detail = await call<{
        entry: { version_id: string };
        settings: { order: string[] };
        segments: {
          segment_id: string;
          geometry_kind: string;
          time_status: string;
        }[];
      }>(page, `/api/tracks/${fixture.id}`);
      const added = detail.segments.at(-1)!;
      expect(added).toMatchObject({
        geometry_kind: "LineString",
        time_status: "absent",
      });
      expect(detail.settings.order[1]).toBe(added.segment_id);
      const raw = await page.evaluate(async (url) => {
        const response = await fetch(url, {
          headers: {
            "x-tracktool-token": document.querySelector<HTMLMetaElement>(
              'meta[name="tracktool-token"]',
            )!.content,
          },
        });
        if (!response.ok) throw new Error(await response.text());
        return response.text();
      }, `/api/tracks/${fixture.id}/versions/${detail.entry.version_id}/raw`);
      expect(raw).toContain("120,30,12 120.001,30.001,25");
    } finally {
      await call(page, "/api/test/edit-cleanup", { id: fixture.id });
    }
  });

test("breakpoint detection preserves selections and annotations with tunnel display off", async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 1280, height: 900 });
  await resetDisplay(request);
  await page.goto("/map?panel=library");
  const fixture = await call<{ id: string; path: string }>(
    page,
    "/api/test/edit-fixture",
    {},
  );
  const search = Promise.withResolvers<void>();
  let detected: number[] | null = [1, 2, 2];
  await page.route("**/api/tracks/detect", async (route) => {
    await search.promise;
    return route.fulfill({
      status: detected === null ? 503 : 200,
      contentType: "application/json",
      body: JSON.stringify(
        detected === null
          ? { error: { code: "TOOL", message: "查找失败测试", exitCode: 2 } }
          : { after_point_indices: detected },
      ),
    });
  });
  try {
    const snapshot = await call(page, `/api/tracks/${fixture.id}`);
    await tool(page, "设置");
    await page.getByRole("button", { name: "轨迹样式", exact: true }).click();
    const saved = page.waitForResponse(
      (response) => response.url().endsWith("/api/display") && response.ok(),
    );
    await page.getByRole("switch", { name: "显示隧道连接线" }).uncheck();
    await saved;
    expect(await call(page, `/api/tracks/${fixture.id}`)).toEqual(snapshot);
    await tool(page, "轨迹库");
    await filterTracks(page, fixture.path.split("/").at(-1)!);
    await page
      .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
      .click();
    await page.getByRole("button", { name: "编辑轨迹", exact: true }).click();
    await page.getByRole("button", { name: "断开轨迹", exact: true }).click();
    await pickEditorPoint(page, 2);
    const table = page.getByRole("table", { name: "已选断点" });
    await expect(table.getByRole("columnheader")).toHaveText([
      "定位",
      "断开距离",
      "断开时间",
      "来源",
      "中断原因",
      "取消",
    ]);
    const sources = table.locator("tbody tr > td:nth-child(4)");
    const reasons = table.getByRole("combobox", { name: /的中断原因$/ });
    const detect = page.getByRole("button", { name: "查找断点", exact: true });
    const noNewBreakpoints = page.locator("[data-sonner-toast]").filter({
      hasText: "未发现新的断点，已保留原有选择。",
    });
    await expect(sources).toHaveText(["手选"]);
    await expect(
      table.getByRole("columnheader", { name: "断开距离", exact: true }),
    ).toBeVisible();
    await expect(
      table.getByRole("columnheader", { name: "断开时间", exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/已选 \d+ 处断点/)).toHaveCount(0);
    const saveButton = page.getByRole("button", { name: "保存", exact: true });
    const initialBox = await saveButton.boundingBox();
    await detect.click();
    try {
      await expect(saveButton.locator(".animate-spin")).toBeVisible();
      expect(await saveButton.boundingBox()).toEqual(initialBox);
    } finally {
      search.resolve();
    }
    await expect(sources).toHaveText(["自动", "手选"]);
    await expect(reasons).toHaveText(["未知", "未知"]);
    await reasons.first().click();
    await page.getByRole("option", { name: "隧道", exact: true }).click();
    await expect.poll(() => draftConnections(page)).toEqual([]);
    await expect(page.getByText(/新增 \d+ 处自动断点/)).toHaveCount(0);

    await detect.click();
    await expect(noNewBreakpoints).toBeVisible();
    await expect(noNewBreakpoints).toHaveAttribute("data-type", "info");
    await expect(sources).toHaveText(["自动", "手选"]);
    await expect(reasons).toHaveText(["隧道", "未知"]);
    detected = [];
    await detect.click();
    await expect(detect).toBeEnabled();
    await expect(sources).toHaveText(["自动", "手选"]);
    detected = null;
    await detect.click();
    await expect(page.getByText("查找失败测试", { exact: true })).toBeVisible();
    await expect(sources).toHaveText(["自动", "手选"]);

    // Removing an automatic point and selecting it on the map changes its origin.
    await page.getByRole("button", { name: "取消断点 1", exact: true }).click();
    await page.evaluate(() => {
      const renderer = window.renderer!;
      const line = renderer.displayData!.features.find(
        (feature) =>
          feature.geometry.type === "MultiLineString" &&
          feature.properties?.segment_id &&
          !String(feature.properties.segment_id).startsWith("ux-"),
      )!;
      if (line.geometry.type !== "MultiLineString")
        throw new Error("Expected line");
      const point = line.geometry.coordinates[0]![1]!;
      renderer.map.jumpTo({ center: [point[0]!, point[1]!] });
    });
    await pickEditorPoint(page, 1, false);
    await expect(sources).toHaveText(["手选", "手选"]);
    await expect(reasons).toHaveText(["未知", "未知"]);
    await expect(noNewBreakpoints).toHaveCount(0, { timeout: 10000 });
    detected = [1, 2];
    await detect.click();
    await expect(noNewBreakpoints).toBeVisible();
    await expect(sources).toHaveText(["手选", "手选"]);

    await page.getByRole("button", { name: "取消", exact: true }).click();
    await expect(sources).toHaveCount(0);
    await detect.click();
    await expect(sources).toHaveText(["自动", "自动"]);
    const prompt = page.waitForEvent("dialog", { timeout: 5000 });
    const back = page.goBack();
    const dialog = await prompt;
    await dialog.dismiss();
    expect(dialog.message()).toContain("放弃并结束编辑");
    await back;
    await expect(page).toHaveURL(/panel=library/);
    await expect(sources).toHaveText(["自动", "自动"]);
    page.once("dialog", (dialog) => dialog.accept());
    await page.getByRole("button", { name: "上传轨迹", exact: true }).click();
    await tool(page, "轨迹库");
    await page
      .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
      .click();
    await page.getByRole("button", { name: "编辑轨迹", exact: true }).click();
    await page.getByRole("button", { name: "断开轨迹", exact: true }).click();
    await expect(detect).toBeVisible();
    await expect(table).toHaveCount(0);
    expect(await call(page, `/api/tracks/${fixture.id}`)).toEqual(snapshot);
  } finally {
    await call(page, "/api/test/edit-cleanup", { id: fixture.id });
    await resetDisplay(request);
  }
});

function draftConnections(page: Page) {
  return page.evaluate(() =>
    window.renderer?.displayData.features.flatMap((feature) =>
      !feature.properties?.segment_id &&
      feature.geometry.type === "MultiLineString"
        ? feature.geometry.coordinates
        : [],
    ),
  );
}

test("drift review uses recorded speed and shows distance to the retained connection", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/map?panel=library");
  const fixture = await call<{ id: string; path: string }>(
    page,
    "/api/test/drift-fixture",
    { recorded: true },
  );
  try {
    await tool(page, "轨迹库");
    await filterTracks(page, fixture.path.split("/").at(-1)!);
    await page
      .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
      .click();
    await page.getByRole("button", { name: "编辑轨迹", exact: true }).click();
    await page.getByRole("button", { name: "删除轨迹点", exact: true }).click();
    await page.getByRole("button", { name: "查找漂移点" }).click();
    const review = page.getByRole("region", { name: "可能的漂移" });
    await expect(
      review.getByRole("button", {
        name: /定位漂移范围 1，.*最大偏离 67 m，4 个点/,
      }),
    ).toBeVisible();
    await expect(
      page.getByText("发现1段可能的漂移，将删除4个轨迹点", { exact: true }),
    ).toBeVisible();
  } finally {
    await call(page, "/api/test/edit-cleanup", { id: fixture.id });
  }
});

test("drift review locates candidates and deletes only checked points", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto("/map?panel=library");
  const fixture = await call<{ id: string; path: string }>(
    page,
    "/api/test/drift-fixture",
    {},
  );
  try {
    await tool(page, "轨迹库");
    await filterTracks(page, fixture.path.split("/").at(-1)!);
    await page
      .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
      .click();
    await page.getByRole("button", { name: "编辑轨迹", exact: true }).click();
    await page.getByRole("button", { name: "删除轨迹点", exact: true }).click();
    await page.getByRole("button", { name: "查找漂移点" }).click();
    const review = page.getByRole("region", { name: "可能的漂移" });
    const all = review.getByRole("checkbox", { name: "全选漂移范围" });
    const first = review.getByRole("checkbox", { name: "删除漂移范围 1" });
    const second = review.getByRole("checkbox", { name: "删除漂移范围 2" });
    const locate = review.getByRole("button", { name: /定位漂移范围 1/ });
    const remove = page.getByRole("button", { name: "删除", exact: true });
    const markers = (id: string) =>
      page.evaluate(
        (id) =>
          window.renderer?.displayData.features
            .filter((f) => f.properties?.segment_id === id)
            .map((f) =>
              f.geometry.type === "MultiLineString"
                ? f.geometry.coordinates[0]?.length
                : 1,
            ),
        id,
      );
    await expect(
      page.getByText("发现2段可能的漂移，将删除11个轨迹点", { exact: true }),
    ).toBeVisible();
    await expect(all).toBeChecked();
    await expect(locate).toHaveAccessibleName(
      /\d\d:02:10–\d\d:02:50，最大偏离 125 m，5 个点/,
    );
    await expect.poll(() => markers("ux-delete")).toEqual([5, 1]);
    const selectAllLabel = review.getByText("全选", { exact: true });
    await expect(selectAllLabel).toBeVisible();
    expect(
      await selectAllLabel.evaluate((el) => el.clientWidth >= el.clientHeight),
    ).toBe(true);
    expect(
      await review.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await locate.click();
    await expect(locate).toHaveAttribute("aria-pressed", "true");
    await expect.poll(() => markers("ux-drift-focus")).toEqual([5]);
    await pickEditorPoint(page, 4, false);
    await expect(all).toBeChecked();
    await first.press("Space");
    await expect(all).toHaveAttribute("aria-checked", "mixed");
    await expect(
      page.getByText("发现2段可能的漂移，已选1段，将删除6个轨迹点", {
        exact: true,
      }),
    ).toBeVisible();
    await expect.poll(() => markers("ux-delete")).toEqual([1]);
    await expect.poll(() => markers("ux-drift-focus")).toEqual([]);
    await second.click();
    await expect(
      page.getByText("发现2段可能的漂移，未选择删除范围", { exact: true }),
    ).toBeVisible();
    await expect(remove).toBeDisabled();
    await expect.poll(() => markers("ux-delete")).toEqual([]);
    await selectAllLabel.click();
    await expect(first).toBeChecked();
    await expect(second).toBeChecked();
    await all.click();
    await second.click();
    await page.setViewportSize({ width: 1280, height: 900 });
    await review.getByRole("button", { name: /定位漂移范围 2/ }).click();
    await expect.poll(() => markers("ux-drift-focus")).toEqual([1]);
    await expect(review.getByText("最大偏离", { exact: true })).toBeVisible();
    const submitted = page.waitForRequest(
      (req) =>
        req.url().endsWith("/api/tracks/edit-previews") &&
        req.method() === "POST",
    );
    await save(page, "删除");
    expect((await submitted).postDataJSON().operation.ranges).toEqual([
      { start: 12, end: 18 },
    ]);
    await expect(review).toHaveCount(0);
  } finally {
    await call(page, "/api/test/edit-cleanup", { id: fixture.id });
  }
});

test("breakpoint search locates unusual gaps and saves their annotations with the split", async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  await page.setViewportSize({ width: 390, height: 900 });
  await resetDisplay(request);
  await page.goto("/map?panel=library");
  const fixture = await call<{ id: string; path: string }>(
    page,
    "/api/test/breakpoint-fixture",
    {},
  );
  try {
    await tool(page, "轨迹库");
    await filterTracks(page, fixture.path.split("/").at(-1)!);
    await page
      .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
      .click();
    await page.getByRole("button", { name: "编辑轨迹", exact: true }).click();
    await page.getByRole("button", { name: "断开轨迹", exact: true }).click();

    const sensitivity = page.getByRole("combobox", { name: "查找灵敏度" });
    const standard = page.getByRole("option", { name: /^标准/ });
    const sensitive = page.getByRole("option", { name: /^灵敏/ });
    const detect = page.getByRole("button", { name: "查找断点", exact: true });
    const rows = page
      .getByRole("table", { name: "已选断点" })
      .locator("tbody tr");
    await expect(sensitivity).toHaveText("标准");
    await sensitivity.press("Space");
    await expect(standard).toContainText("时间 ≥ 2 分钟 · 直线距离 ≥ 500 m");
    await expect(sensitive).toContainText("时间 ≥ 30 秒 · 直线距离 ≥ 250 m");
    await standard.press("Escape");
    await expect(sensitivity).toBeFocused();
    await detect.click();
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("2 分 54 秒");
    await expect(rows.nth(0)).toContainText("附近的 87 倍");
    await expect(rows.nth(0)).toContainText("附近的 84 倍");
    await expect(rows.nth(1)).toContainText("2 分 4 秒");

    await sensitivity.press("Space");
    await expect(standard).toBeFocused();
    await standard.press("ArrowDown");
    await expect(sensitive).toBeFocused();
    await sensitive.press("Enter");
    await expect(sensitivity).toHaveText("灵敏");
    await detect.click();
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(2)).toContainText("40 秒");
    await expect(rows.nth(2)).toContainText("附近的 20 倍");

    const table = page.getByRole("table", { name: "已选断点" });
    const reasons = table.getByRole("combobox", { name: /的中断原因$/ });
    await expect(reasons).toHaveText(["未知", "未知", "未知"]);
    const trackLines = () =>
      page.evaluate(() =>
        window.renderer!.displayData.features.flatMap((feature) =>
          feature.properties?.segment_id &&
          !String(feature.properties.segment_id).startsWith("ux-") &&
          feature.geometry.type === "MultiLineString"
            ? feature.geometry.coordinates
            : [],
        ),
      );
    await expect
      .poll(async () => (await trackLines()).map((part) => part.length))
      .toEqual([6, 9, 9, 11]);
    const line = (await trackLines()).flat();
    await expect.poll(() => draftConnections(page)).toEqual([]);
    await reasons.first().press("Space");
    await page
      .getByRole("option", { name: "未知", exact: true })
      .press("ArrowDown");
    await page
      .getByRole("option", { name: "隧道", exact: true })
      .press("Enter");
    await expect(reasons.first()).toBeFocused();
    await expect
      .poll(() => draftConnections(page))
      .toEqual([line.slice(14, 16)]);

    const highlighted = () =>
      page.evaluate(() =>
        window.renderer?.displayData.features
          .filter((feature) => feature.properties?.segment_id === "ux-located")
          .map((feature) => feature.geometry),
      );
    for (const [row, point] of [14, 5].entries()) {
      const coordinates = line.slice(point, point + 2);
      await rows
        .nth(row)
        .getByRole("button", { name: `定位断点 ${row + 1}` })
        .click();
      await expect
        .poll(highlighted)
        .toEqual([{ type: "MultiLineString", coordinates: [coordinates] }]);
      await expect
        .poll(() =>
          page.evaluate((coordinates) => {
            const { map } = window.renderer!;
            const canvas = map.getCanvas();
            const rect = canvas.getBoundingClientRect();
            const scale = rect.width / canvas.clientWidth;
            const panelTop = document
              .getElementById("map-panel")!
              .getBoundingClientRect().top;
            const points = coordinates.map((coordinate) =>
              map.project(coordinate),
            );
            const visible = points.every(({ x, y }) => {
              const left = rect.left + x * scale;
              const top = rect.top + y * scale;
              return left > 0 && left < innerWidth && top > 0 && top < panelTop;
            });
            if (!visible) return false;
            const [a, b] = points;
            const [line] = map.queryRenderedFeatures(
              [(a!.x + b!.x) / 2, (a!.y + b!.y) / 2],
              { layers: ["track-lines"] },
            );
            return line?.properties.segment_id === "ux-located";
          }, coordinates),
        )
        .toBe(true);
    }
    await rows.nth(1).getByRole("button", { name: "取消断点 2" }).click();
    await expect.poll(highlighted).toEqual([]);
    await detect.click();
    await expect(reasons).toHaveText(["隧道", "未知", "未知"]);
    await reasons.nth(1).click();
    await page.getByRole("option", { name: "其它", exact: true }).click();
    await expect
      .poll(() => draftConnections(page))
      .toEqual([line.slice(14, 16)]);
    await save(page);
    const detail = await call<{
      settings: { order: string[]; gaps: unknown[] };
    }>(page, `/api/tracks/${fixture.id}`);
    const [first, second, third] = detail.settings.order;
    expect(detail.settings.order).toHaveLength(4);
    expect(detail.settings.gaps).toHaveLength(2);
    expect(detail.settings.gaps).toEqual(
      expect.arrayContaining([
        { from: first, to: second, reason: "other" },
        { from: second, to: third, reason: "tunnel" },
      ]),
    );
    const history = await call<{ events: { kind: string }[] }>(
      page,
      `/api/tracks/${fixture.id}/history`,
    );
    expect(history.events.map(({ kind }) => kind)).toEqual([
      "split_segment",
      "import",
    ]);
    await page
      .getByRole("button", { name: "返回编辑操作", exact: true })
      .click();
    await page.getByRole("button", { name: "返回详情", exact: true }).click();
    await page.getByRole("button", { name: "分段管理", exact: true }).click();
    await expect(
      page.getByRole("combobox", { name: /片段.*的中断原因$/ }),
    ).toHaveText(["其它", "隧道", "未知"]);
  } finally {
    await call(page, "/api/test/edit-cleanup", { id: fixture.id });
  }
});
