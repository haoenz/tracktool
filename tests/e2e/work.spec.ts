import type { Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  COMPRESSION_OPTIONS,
  EXPORT_FORMAT_OPTIONS,
  exportEncoding,
} from "../../src/shared/export-format.js";
import type { WorkTask } from "../../src/shared/work.js";
import { namedKml } from "./import-fixture.js";
import { disableTrackCache, filterTracks, tool } from "./map-tools.js";

async function expectDirectExport(page: Page) {
  const panel = page.locator(".export-panel");
  await expect(
    panel.getByRole("button", { name: "导出", exact: true }),
  ).toBeEnabled({ timeout: 20_000 });
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(
    panel.locator(".export-options ~ *, .export-actions ~ *"),
  ).toHaveCount(0);
}

async function expectExportLabels(page: Page, fields: string[]) {
  const panel = page.locator(".export-panel");
  for (const name of ["导出范围", "导出类型", ...fields]) {
    const label = panel.getByText(name, { exact: true });
    await expect(label).toHaveCSS("font-size", "12px");
    await expect(label).toHaveCSS("font-weight", "600");
  }
}

test("export controls align right and fit their contents on desktop and mobile", async ({
  page,
}) => {
  await page.goto("/map?panel=export&format=zip");
  const fields = page.locator(".export-field");
  await expect(fields).toHaveCount(3);
  await expectExportLabels(page, ["格式", "压缩程度"]);
  await expect(
    page.getByRole("heading", { name: "展示 KML 打包" }),
  ).toHaveCount(0);

  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const panel = (await page.locator(".export-panel").boundingBox())!;
    const scopeRight = await page
      .getByText("轨迹库中的全部轨迹", { exact: true })
      .evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getBoundingClientRect().right;
      });
    expect(scopeRight).toBeCloseTo(panel.x + panel.width, 0);
    for (const field of await fields.all()) {
      const label = (await field.locator("label, span").first().boundingBox())!;
      const control = (await field
        .getByRole("combobox")
        .or(field.getByRole("radiogroup"))
        .boundingBox())!;
      expect(control.x).toBeGreaterThanOrEqual(label.x + label.width);
      expect(control.x + control.width).toBeCloseTo(panel.x + panel.width, 0);
      expect(control.x + control.width).toBeLessThanOrEqual(width);
      expect(
        Math.abs(control.y + control.height / 2 - label.y - label.height / 2),
      ).toBeLessThan(1);
    }
    for (const select of await fields.getByRole("combobox").all()) {
      const value = (await select
        .locator('[data-slot="select-value"]')
        .boundingBox())!;
      const arrow = (await select.locator("svg").boundingBox())!;
      const gap = await select.evaluate((element) =>
        parseFloat(getComputedStyle(element).columnGap),
      );
      expect(arrow.x - (value.x + value.width)).toBeCloseTo(gap, 0);
    }
    const radios = await page
      .getByRole("radiogroup", { name: "压缩程度" })
      .getByRole("radio")
      .all();
    const tops = await Promise.all(
      radios.map(async (radio) => (await radio.boundingBox())!.y),
    );
    expect(new Set(tops).size).toBe(1);
  }
});

test("lightweight label and checkbox align with opposite panel edges", async ({
  page,
}) => {
  await page.goto("/map?panel=export&format=kml");
  await expectExportLabels(page, ["轻量化", "类别"]);
  const category = page.getByText("普通行程", { exact: true });
  await expect(category).toHaveCSS("font-size", "12px");
  await expect(category).toHaveCSS("font-weight", "400");
  const label = page.getByText("轻量化", { exact: true });
  const checkbox = page.getByRole("checkbox", { name: "轻量化", exact: true });
  await expect(checkbox).toBeVisible();
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const panel = (await page.locator(".export-panel").boundingBox())!;
    const text = (await label.boundingBox())!;
    const box = (await checkbox.boundingBox())!;
    expect(text.x).toBeCloseTo(panel.x, 0);
    expect(box.x + box.width).toBeCloseTo(panel.x + panel.width, 0);
    expect(text.y + text.height / 2).toBeCloseTo(box.y + box.height / 2, 0);
  }
  await label.click();
  await expect(checkbox).toBeChecked();
});

test("opening export warms the current selection and changing ZIP settings prepares only that profile", async ({
  page,
}) => {
  await disableTrackCache(page);
  const entry = "Default/2026-10-01 中文.kml";
  const tasks: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/work/preview")) tasks.push(request.url());
  });
  await page.goto("/map?panel=library");
  await page.getByRole("button", { name: "批量操作", exact: true }).click();
  await page
    .getByRole("button", { name: "选择 " + entry, exact: true })
    .click();
  async function prepared(action: () => Promise<void>) {
    const response = page.waitForResponse("**/api/work/prepare-export");
    await action();
    const completed = await response;
    expect(completed.ok()).toBe(true);
    return completed.request().postDataJSON();
  }
  expect(
    await prepared(() =>
      page
        .getByRole("region", { name: "所选轨迹操作" })
        .getByRole("button", { name: "导出", exact: true })
        .click(),
    ),
  ).toEqual({ entries: [entry] });
  await page.getByRole("combobox", { name: "导出类型" }).click();
  expect(
    await prepared(() =>
      page.getByRole("option", { name: "压缩包", exact: true }).click(),
    ),
  ).toEqual({
    entries: [entry],
    encoding: { format: "zip-deflate", compression: "extreme" },
  });
  expect(
    await prepared(() =>
      page.getByRole("radio", { name: "正常", exact: true }).click(),
    ),
  ).toEqual({
    entries: [entry],
    encoding: { format: "zip-deflate", compression: "normal" },
  });
  expect(tasks).toEqual([]);
});

test("prepares both KML sizes on selection and reuses the result across help and checkbox changes", async ({
  page,
}, info) => {
  await disableTrackCache(page);
  await page.setViewportSize({ width: 390, height: 940 });
  const entry = "Default/2026-10-01 中文.kml";
  const requests: unknown[] = [];
  page.on("request", (request) => {
    if (
      request.url().endsWith("/api/work/collection-sizes") ||
      request.url().endsWith("/api/work/preview")
    )
      requests.push(request.postDataJSON());
  });
  await page.goto("/map?panel=library");
  await page.getByRole("button", { name: "批量操作", exact: true }).click();
  await page
    .getByRole("button", { name: `选择 ${entry}`, exact: true })
    .click();
  await page
    .getByRole("region", { name: "所选轨迹操作" })
    .getByRole("button", { name: "导出", exact: true })
    .click();
  await page.getByRole("combobox", { name: "导出类型" }).click();
  await page.getByRole("option", { name: "聚合KML" }).click();
  const checkbox = page.getByRole("checkbox", { name: "轻量化", exact: true });
  await expect(
    page.getByRole("group", { name: "类别", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("group", { name: "聚合 KML 选项" }).getByRole("checkbox"),
  ).toHaveCount(1);
  const initial = {
    categories: ["Default", "Train", "Flight"],
    entries: [entry],
    omitEmptyCategories: true,
  };
  await expect.poll(() => requests).toEqual([initial]);
  const help = page.getByRole("button", { name: "轻量化说明" });
  await help.click();
  const description = page.getByRole("dialog", { name: "轻量化说明" });
  await expect(description).toContainText("保留原始线形");
  await expect(checkbox).not.toBeChecked();
  await page.screenshot({
    path: info.outputPath("lightweight-help.png"),
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  await expect(description).toHaveCount(0);
  await checkbox.check();
  const compare = page.getByRole("button", { name: "查看节省空间" });
  const dialog = page.getByRole("dialog", { name: "查看节省空间" });
  await compare.click();
  await expect(dialog).toContainText(/预计节省 .+（.+%）/);
  await expect(dialog).toContainText("普通导出");
  await expect(checkbox).toBeChecked();
  await page.screenshot({
    path: info.outputPath("lightweight-savings.png"),
    animations: "disabled",
  });
  await page.keyboard.press("Escape");
  expect(requests).toEqual([initial]);
  const pending = page.waitForRequest("**/api/work/preview");
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const { entries, collection } = (await pending).postDataJSON().options;
  expect(entries).toEqual(initial.entries);
  expect(collection).toEqual({
    categories: initial.categories,
    omitEmptyCategories: true,
    lightweight: true,
    singlePlacemark: true,
  });
  expect((await download).suggestedFilename()).toBe("Default.Lightweight.kml");
  await expectDirectExport(page);
});

test("whole-library KML exports still allow a category filter and require a selection", async ({
  page,
}) => {
  await disableTrackCache(page);
  await page.goto("/map?panel=export&format=kml");
  const categories = page.getByRole("group", { name: "类别", exact: true });
  await expect(categories.getByRole("checkbox", { checked: true })).toHaveCount(
    3,
  );
  for (const choice of await categories.getByRole("checkbox").all())
    await choice.uncheck();
  const submit = page.getByRole("button", { name: "导出", exact: true });
  await expect(submit).toBeDisabled();
  await page.getByRole("checkbox", { name: "轻量化", exact: true }).check();
  await page.getByRole("button", { name: "查看节省空间" }).click();
  await expect(
    page.getByRole("dialog", { name: "查看节省空间" }),
  ).toContainText("请至少选择一个行程类别");
  await page.keyboard.press("Escape");
  const pending = page.waitForRequest("**/api/work/collection-sizes");
  await categories.getByRole("checkbox", { name: "火车行程" }).check();
  await expect(submit).toBeEnabled();
  expect((await pending).postDataJSON()).toEqual({ categories: ["Train"] });
});

test("a pending comparison yields to the chosen download and stops on a format change", async ({
  page,
}) => {
  await disableTrackCache(page);
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = (input, init) => {
      if (input !== "/api/work/collection-sizes") return original(input, init);
      const signal = init!.signal!;
      const root = document.documentElement;
      root.dataset.preparing = "true";
      return new Promise<Response>((_, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            root.dataset.preparing = "false";
            root.dataset.stops = String(Number(root.dataset.stops ?? 0) + 1);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    };
  });
  await page.goto("/map?panel=export&format=kml");
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-preparing", "true");
  await page.getByRole("combobox", { name: "导出类型" }).click();
  await page.getByRole("option", { name: "压缩包", exact: true }).click();
  await expect(root).toHaveAttribute("data-stops", "1");
  await page.getByRole("combobox", { name: "导出类型" }).click();
  await page.getByRole("option", { name: "聚合KML", exact: true }).click();
  const categories = page.getByRole("group", { name: "类别", exact: true });
  await categories.getByRole("checkbox", { name: "飞机行程" }).uncheck();
  await categories.getByRole("checkbox", { name: "火车行程" }).uncheck();
  await page.getByRole("checkbox", { name: "轻量化", exact: true }).check();
  await expect(root).toHaveAttribute("data-preparing", "true");
  const stops = Number(await root.getAttribute("data-stops"));
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await expect(root).toHaveAttribute("data-stops", String(stops + 1));
  expect((await download).suggestedFilename()).toBe("Default.Lightweight.kml");
});

test("size preview handles a retry and different sets of exported tracks", async ({
  page,
}) => {
  let failed = false;
  await page.route("**/api/work/collection-sizes", (route) => {
    const { categories } = route.request().postDataJSON();
    if (!failed && categories.length === 1 && categories[0] === "Train") {
      failed = true;
      return route.fulfill({ status: 503, json: {} });
    }
    return route.continue();
  });
  await page.goto("/map?panel=export&format=kml");
  const categories = page.getByRole("group", { name: "类别", exact: true });
  await categories.getByRole("checkbox", { name: "普通行程" }).uncheck();
  await categories.getByRole("checkbox", { name: "飞机行程" }).uncheck();
  await page.getByRole("checkbox", { name: "轻量化", exact: true }).check();
  await page.getByRole("button", { name: "查看节省空间" }).click();
  const dialog = page.getByRole("dialog", { name: "查看节省空间" });
  await dialog.getByRole("button", { name: "重试" }).click();
  await expect(dialog).toContainText("两种导出包含的轨迹不同");
  await expect(dialog).not.toContainText("预计节省");
});

for (const format of EXPORT_FORMAT_OPTIONS) {
  test(`exports all compression profiles for ${format.label}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/map?panel=export");
    await page.getByRole("combobox", { name: "导出类型", exact: true }).click();
    await page.getByRole("option", { name: "压缩包", exact: true }).click();
    await expect(
      page.getByRole("radio", { name: "极致压缩", exact: true }),
    ).toBeChecked();
    await page
      .getByRole("combobox", { name: "压缩包格式", exact: true })
      .click();
    await page.getByRole("option", { name: format.label, exact: true }).click();
    for (const compression of COMPRESSION_OPTIONS) {
      await page
        .getByRole("radio", { name: compression.label, exact: true })
        .click();
      const options = { format: format.value, compression: compression.value };
      const encoding = exportEncoding(options);
      await expect(
        page.getByText(`输出文件：${encoding.filename}`, { exact: true }),
      ).toHaveCount(0);
      const request = page.waitForRequest("**/api/work/preview");
      const downloading = page.waitForEvent("download");
      await page.getByRole("button", { name: "导出", exact: true }).click();
      expect((await request).postDataJSON().options).toMatchObject(options);
      const download = await downloading;
      expect(download.suggestedFilename()).toBe(encoding.filename);
      const bytes = await readFile((await download.path())!);
      expect(bytes.length).toBeGreaterThan(0);
      await expectDirectExport(page);
    }
  });
}
async function upload(page: Page, name: string, buffer: Buffer) {
  const source = page.getByText("从当前设备上传", { exact: true });
  if (await source.isVisible()) await source.click();
  await page
    .getByLabel("上传输入文件")
    .setInputFiles({ name, mimeType: "application/octet-stream", buffer });
  await expect(
    page.getByRole("article", { name, exact: true }).last(),
  ).toBeVisible();
}
async function confirmImport(page: Page, count = 1) {
  const button = page.getByRole("button", {
    name: "导入",
    exact: true,
  });
  await expect(button).toBeEnabled({ timeout: 20000 });
  await expect(page.locator('.import-file[data-stage="ready"]')).toHaveCount(
    count,
  );
  await button.click();
}
test("archive upload, backup, read-only download and real deletion use separate controls", async ({
  page,
}, info) => {
  await page.goto("/map?panel=library");
  await expect(page.getByText("轨迹分类图例")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "管理轨迹库" })).toHaveCount(0);
  await page.getByRole("button", { name: "上传轨迹", exact: true }).click();
  await expect(page.getByLabel("操作", { exact: true })).toHaveCount(0);
  await upload(
    page,
    "2026-10-01 网页归档.kml",
    await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml"),
  );
  await confirmImport(page);
  await expect(
    page.getByText("共1个文件，已导入1个。", { exact: true }),
  ).toBeVisible({
    timeout: 20000,
  });
  await page.getByRole("button", { name: "导出轨迹", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "导出", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("combobox", { name: "导出类型", exact: true }).click();
  await page.getByRole("option", { name: "压缩包", exact: true }).click();
  await expect(page.getByRole("heading", { name: "导出轨迹" })).toBeVisible();
  await expect(page.getByText("轨迹库中的全部轨迹")).toBeVisible();
  await expect(page.getByLabel("服务端输出文件（可选）")).toHaveCount(0);
  await expect(page.getByText("高级选项", { exact: true })).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("export-zip-desktop.png") });
  const automaticDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).click();
  expect((await automaticDownload).suggestedFilename()).toBe("Archive.zip");
  await expectDirectExport(page);
  const event = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).click();
  expect((await event).suggestedFilename()).toBe("Archive.zip");
  await expectDirectExport(page);
  await tool(page, "轨迹库");
  if (!(await page.getByLabel("筛选轨迹", { exact: true }).isVisible()))
    await tool(page, "轨迹库");
  await filterTracks(page, "网页归档");
  await page
    .getByRole("button", {
      name: "查看 Train/2026-10/2026-10-01 网页归档.kml",
      exact: true,
    })
    .click();
  const downloading = page.waitForEvent("download");
  const taskRequests: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/api/work/"))
      taskRequests.push(request.url());
  });
  await page.getByRole("button", { name: "下载轨迹", exact: true }).click();
  await expect(page.getByLabel("历史版本 ID（留空下载当前版本）")).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("region", { name: "轨迹详情" }).locator(".task-detail"),
  ).toHaveCount(0);
  const downloaded = await downloading;
  expect(taskRequests).toEqual([]);
  expect(downloaded.suggestedFilename()).toBe("2026-10-01 网页归档.kml");
  const original = await readFile((await downloaded.path())!);
  expect(original).toEqual(
    await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml"),
  );
  await tool(page, "上传轨迹");
  await upload(page, "2026-10-01 网页归档副本.kml", original);
  await page.getByRole("button", { name: "查看轨迹", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "返回上传列表" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "更多轨迹操作", exact: true }).click();
  await page.getByRole("button", { name: "删除轨迹", exact: true }).click();

  await expect(page.getByRole("dialog")).toContainText(
    "将永久删除这条轨迹及其 1 个历史版本。",
  );
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "删除", exact: true })
    .click();
  await expect(page.getByText("轨迹已删除", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "筛选", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".import-panel")).toHaveCount(0);
  await expect(
    page.getByRole("button", {
      name: "查看 Train/2026-10/2026-10-01 网页归档.kml",
      exact: true,
    }),
  ).toHaveCount(0);
});
test("library offers no standalone editor or independent file tools", async ({
  page,
}) => {
  await page.goto("/map?panel=library");
  await expect(
    page.getByRole("button", { name: "筛选", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "库内行程编辑", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByText("当前行程与刷新", { exact: true })).toHaveCount(
    0,
  );
  await expect(page.getByRole("tab", { name: "独立文件工具" })).toHaveCount(0);
  await expect(page.getByLabel("上传输入文件")).toHaveCount(0);
  await expect(page.getByLabel("操作", { exact: true })).toHaveCount(0);
});

test("export errors appear above the same button and retry downloads without a result panel", async ({
  page,
}) => {
  await page.goto("/map?panel=export");
  await page.getByRole("combobox", { name: "导出类型", exact: true }).click();
  await page.getByRole("option", { name: "压缩包", exact: true }).click();
  await page.route("**/api/work/tasks/*/apply", (route) =>
    route.fulfill({ status: 503, body: "Unavailable" }),
  );
  await page.getByRole("button", { name: "导出", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("请求失败（503）");
  await expect(
    page.locator(".export-options [role=alert] ~ .export-actions"),
  ).toBeVisible();
  await expect(page.getByRole("region", { name: "导出结果" })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "导出", exact: true }),
  ).toBeEnabled();
  await page.unroute("**/api/work/tasks/*/apply");
  const receipt = Promise.withResolvers<void>();
  await page.route("**/api/work/tasks/*/download-complete", async (route) => {
    await receipt.promise;
    await route.continue();
  });
  const download = page.waitForEvent("download");
  try {
    await page.getByRole("button", { name: "导出", exact: true }).click();
    expect((await download).suggestedFilename()).toBe("Archive.zip");
    const button = page.getByRole("button", { name: "导出", exact: true });
    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute("aria-busy", "true");
    await expect(
      page.locator(".export-options ~ *, .export-actions ~ *"),
    ).toHaveCount(0);
  } finally {
    receipt.resolve();
  }
  await expectDirectExport(page);
});

test("interrupted export downloads remain retryable and are removed after receipt", async ({
  page,
}) => {
  await page.goto("/map?panel=export");
  await page.getByRole("combobox", { name: "导出类型", exact: true }).click();
  await page.getByRole("option", { name: "压缩包", exact: true }).click();
  const acknowledgements: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/download-complete"))
      acknowledgements.push(request.url());
  });
  await page.route("**/api/work/tasks/*/download?*", (route) =>
    route.fulfill({ status: 503, body: "Unavailable" }),
  );
  const applied = page.waitForResponse(
    (response) =>
      response.url().endsWith("/apply") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const task = (await (await applied).json()) as WorkTask;
  await expect(page.getByRole("alert")).toContainText("请求失败（503）");
  expect(acknowledgements).toEqual([]);
  const readTask = async () =>
    (
      await page.request.get(`/api/work/tasks/${task.id}`, {
        headers: { "X-Tracktool-Token": "e2e" },
      })
    ).json() as Promise<WorkTask>;
  const result = await readTask();
  const file = result.output!.paths[0]!;
  expect(existsSync(file)).toBe(true);
  const bytes = await readFile(file);
  await page.unroute("**/api/work/tasks/*/download?*");
  const downloaded = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).click();
  expect(await readFile((await (await downloaded).path())!)).toEqual(bytes);
  await expectDirectExport(page);
  await expect.poll(() => existsSync(file)).toBe(false);
  await expect.poll(async () => (await readTask()).exportsCleaned).toBe(true);
  expect(acknowledgements).toHaveLength(1);
});

test("retrying a KML download skips categories already received", async ({
  page,
}) => {
  await disableTrackCache(page);
  await page.goto("/map?panel=export&format=kml");
  await page.getByRole("checkbox", { name: "飞机行程" }).uncheck();
  await page.getByRole("checkbox", { name: "轻量化", exact: true }).check();
  const downloads: string[] = [];
  page.on("download", (file) => downloads.push(file.suggestedFilename()));
  await page.route(
    "**/api/work/tasks/*/download?index=1",
    (route) => route.fulfill({ status: 503, body: "Unavailable" }),
    { times: 1 },
  );
  const button = page.getByRole("button", { name: "导出", exact: true });
  await button.click();
  await expect(page.getByRole("alert")).toContainText("请求失败（503）");
  await expect.poll(() => downloads).toEqual(["Default.Lightweight.kml"]);
  await button.click();
  await expectDirectExport(page);
  await expect
    .poll(() => downloads)
    .toEqual(["Default.Lightweight.kml", "Train.Lightweight.kml"]);
});

test("library entry points and favicon work on mobile", async ({
  page,
}, info) => {
  await disableTrackCache(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/map");
  const icon = await page.locator('link[rel="icon"]').getAttribute("href");
  expect(icon).toBeTruthy();
  const response = await page.request.get(icon!);
  expect(response.ok()).toBe(true);
  expect(await response.text()).toContain("<svg");
  await tool(page, "轨迹库");
  await expect(
    page.getByRole("button", { name: "归档状态", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "升级数据库", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "查看 Train/same.kml", exact: true })
    .click();
  await page.getByRole("button", { name: "下载轨迹", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "下载轨迹", exact: true }).last(),
  ).toBeVisible();
  expect(
    await page
      .getByRole("region", { name: "轨迹详情" })
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
  await page.screenshot({ path: info.outputPath("track-detail-mobile.png") });
  await page.getByRole("button", { name: "返回列表", exact: true }).click();
  await page.getByRole("button", { name: "导出轨迹", exact: true }).click();
  await page.getByRole("combobox", { name: "导出类型", exact: true }).click();
  await page.getByRole("option", { name: "聚合KML", exact: true }).click();
  const options = page.getByRole("group", { name: "聚合 KML 选项" });
  const categories = options.getByRole("group", { name: "类别", exact: true });
  const lightweight = options.getByRole("checkbox", {
    name: "轻量化",
    exact: true,
  });
  await expect(lightweight).not.toBeChecked();
  await expect(options.getByRole("checkbox")).toHaveCount(4);
  await expect(categories.getByRole("checkbox", { checked: true })).toHaveCount(
    3,
  );
  await expect(page.getByLabel("轨迹简化容差（米）")).toHaveCount(0);
  for (const choice of await categories.getByRole("checkbox").all())
    await choice.uncheck();
  await expect(
    page.getByRole("button", { name: "导出", exact: true }),
  ).toBeDisabled();
  await categories.getByRole("checkbox", { name: "普通行程" }).check();
  await expect(page.getByLabel("服务端输出目录（可选）")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "导出", exact: true }),
  ).toBeInViewport({ ratio: 1 });
  await lightweight.check();
  const altitude = options.getByRole("checkbox", {
    name: "保留海拔",
    exact: true,
  });
  await expect(options.getByRole("checkbox")).toHaveCount(5);
  await expect(altitude).toBeVisible();
  await expect(altitude).not.toBeChecked();
  await expect(page.getByLabel("轨迹简化容差（米）")).toHaveValue("0");
  await expect(options.getByRole("status")).toContainText("服务端导出");
  await expect(
    page.getByRole("button", { name: "导出", exact: true }),
  ).toBeInViewport({ ratio: 1 });
  await page.screenshot({
    path: info.outputPath("export-lightweight-mobile.png"),
  });
  const lightRequest = page.waitForRequest("**/api/work/preview");
  const lightDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).click();
  expect((await lightRequest).postDataJSON().options.collection).toEqual({
    lightweight: true,
    singlePlacemark: true,
    categories: ["Default"],
  });
  const lightFile = await lightDownload;
  expect(lightFile.suggestedFilename()).toBe("Default.Lightweight.kml");
  const lightXml = await readFile((await lightFile.path())!, "utf8");
  expect(lightXml).toContain(
    "<LineString><coordinates>100,26 101,27 102,28</coordinates></LineString>",
  );
  expect(lightXml).not.toMatch(/ExtendedData|gx:|<when>|tt:display/);
  await expectDirectExport(page);
  await lightweight.uncheck();
  await expect(altitude).toHaveCount(0);
  await expect(options.locator(".export-hint")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("export-kml-mobile.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveClass("dark");
  await page.screenshot({
    path: info.outputPath("export-kml-mobile-dark.png"),
  });
  const request = page.waitForRequest("**/api/work/preview");
  const kmlDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "导出", exact: true }).click();
  expect((await request).postDataJSON().options.collection).toEqual({
    singlePlacemark: false,
    lightweight: false,
    categories: ["Default"],
  });
  const download = await kmlDownload;
  expect(download.suggestedFilename()).toBe("Default.kml");
  const xml = await readFile((await download.path())!, "utf8");
  expect(xml).toContain("<Document><name>202610</name>");
  expect(xml).toContain("100,26 101,27,0 102,28,8.25");
  expect(xml).toContain("2026-10-01T00:00:00.123456789Z");
  expect(xml).toContain("TrackTags");
  await expect(
    page.getByRole("button", { name: "导出", exact: true }),
  ).toBeEnabled();
  await expectDirectExport(page);
  await page.screenshot({
    path: info.outputPath("export-downloaded-mobile-dark.png"),
  });
  await page.getByRole("combobox", { name: "导出类型", exact: true }).click();
  await page.getByRole("option", { name: "PNG图像", exact: true }).click();
  await expect(page.getByRole("region", { name: "出图设置" })).toBeVisible();
  await expectExportLabels(page, ["画框比例", "输出宽度（像素）", "标题"]);
  await expect(
    page.getByRole("combobox", { name: "导出类型", exact: true }),
  ).toContainText("PNG图像");
  await expect(
    page.getByRole("heading", { name: "导出轨迹", exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("操作", { exact: true })).toHaveCount(0);
});

for (const width of [1280, 390]) {
  test(`upload imports valid files, skips duplicates and repairs conflicts at ${width}px`, async ({
    page,
  }, info) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/map?panel=library");
    await page.getByRole("button", { name: "上传轨迹", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "选择文件", exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("支持格式：.kml", { exact: true }),
    ).toBeVisible();
    const name = `2026-10-01 上传交互-${width}-${Date.now()}.kml`;
    const buffer = namedKml(name);
    const uploads: string[] = [];
    page.on("request", (request) => {
      if (request.url().includes("/api/work/uploads?"))
        uploads.push(new URL(request.url()).searchParams.get("name")!);
    });
    await page.getByLabel("上传输入文件").setInputFiles([
      { name, mimeType: "application/octet-stream", buffer },
      {
        name: "2026-10-02 损坏.kml",
        mimeType: "application/octet-stream",
        buffer: Buffer.from("<kml>".padEnd(123 * 1024)),
      },
    ]);
    const list = page.getByRole("region", { name: "上传文件列表" });
    await expect(list.getByRole("article")).toHaveCount(2);
    await expect(
      page.getByText("共2个文件，待导入1个，待处理1个。", {
        exact: true,
      }),
    ).toBeVisible({ timeout: 20000 });
    const summary = page.locator(".import-actions > .import-summary");
    await expect(summary).toHaveCount(1);
    await expect(summary.getByRole("status")).toHaveText(
      "共2个文件，待导入1个，待处理1个。",
    );
    await expect(
      page.getByRole("button", {
        name: "全部重试",
        exact: true,
      }),
    ).toHaveCount(0);
    const summaryBox = (await summary.boundingBox())!;
    const listBox = (await list.boundingBox())!;
    expect(summaryBox.y).toBeGreaterThanOrEqual(listBox.y + listBox.height);
    const invalid = list.getByRole("article", { name: "2026-10-02 损坏.kml" });
    const sizeRight = (size: string) =>
      list.getByText(size, { exact: true }).evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return range.getBoundingClientRect().right;
      });
    expect(await sizeRight("1 KB")).toBeCloseTo(await sizeRight("123 KB"), 0);
    await expect(invalid.locator(".import-file-meta")).toContainText(
      "KML 格式或编码无效",
    );
    await expect(invalid.locator(".import-file-error")).toHaveCount(0);
    await expect(page.locator(".task-detail")).toHaveCount(0);
    await page
      .getByRole("button", {
        name: "2026-10-02 损坏.kml 更多操作",
        exact: true,
      })
      .click();
    await expect(
      page.getByRole("button", { name: "保存", exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByRole("group", { name: "活动标签", exact: true }),
    ).toContainText("活动标签 缺失");
    await expect(
      page.locator(".import-options-actions").getByRole("button"),
    ).toHaveCount(1);
    await expect(
      page
        .locator(".import-options-dialog")
        .getByRole("button", { name: /^移除 |^重试 / }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    const remove = invalid.getByRole("button", {
      name: "移除 2026-10-02 损坏.kml",
      exact: true,
    });
    await expect(remove).toHaveText("");
    await expect(
      invalid.getByRole("button", {
        name: "重试 2026-10-02 损坏.kml",
        exact: true,
      }),
    ).toHaveText("");
    await expect(
      page.getByRole("button", { name: "导入", exact: true }),
    ).toBeDisabled();
    await remove.click();
    await expect(list.getByRole("article")).toHaveCount(1);
    await confirmImport(page);
    expect(uploads.filter((value) => value === name)).toHaveLength(1);
    await expect(
      page.getByText("共1个文件，已导入1个。", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("轨迹库已刷新；当前地图选择和构图已保留。", {
        exact: true,
      }),
    ).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`upload-${width}.png`) });
    const viewTrack = list.getByRole("button", {
      name: "查看轨迹",
      exact: true,
    });
    const backToUpload = page.getByRole("button", {
      name: "返回上传列表",
      exact: true,
    });
    await viewTrack.click();
    await expect(backToUpload).toBeVisible();
    await expect(list).toBeHidden();
    await page.goBack();
    await expect(
      list.getByRole("article", { name, exact: true }),
    ).toContainText("已导入");
    await upload(page, name.replace("上传交互", "副本"), buffer);
    await expect(list).toContainText("重复轨迹");
    await expect(list).not.toContainText(name);
    const infoButton = list.getByRole("button", { name: "查看重复详情" });
    const duplicateInfo = page.getByRole("dialog", { name: "重复详情" });
    await expect(duplicateInfo).toBeHidden();
    await infoButton.click();
    await expect(duplicateInfo).toHaveText(name);
    const infoBox = (await duplicateInfo.boundingBox())!;
    expect(infoBox.x).toBeGreaterThanOrEqual(0);
    expect(infoBox.x + infoBox.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    await expect(duplicateInfo).toBeHidden();
    await expect(infoButton).toBeFocused();
    await expect(
      page.getByText("共1个文件，跳过重复1个。", {
        exact: true,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /^导入 \d+ 条轨迹$/ }),
    ).toHaveCount(0);
    expect(
      await page
        .locator(".import-panel")
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
    ).toBe(true);
    const beforeView = uploads.length;
    await viewTrack.click();
    await expect(list).toBeHidden();
    await expect(page.getByRole("region", { name: "轨迹详情" })).toBeVisible();
    await backToUpload.click();
    await expect(viewTrack).toBeFocused();
    await expect(infoButton).toBeVisible();
    await expect(duplicateInfo).toBeHidden();
    await expect(
      page.getByText("共1个文件，跳过重复1个。", { exact: true }),
    ).toBeVisible();
    expect(uploads).toHaveLength(beforeView);
    const changed = Buffer.from(
      buffer.toString().replace("100 26 0", "100 26 1"),
    );
    await upload(page, name, changed);
    await expect(list).toContainText("名称冲突");
    await expect(list.locator(".import-file-error")).toHaveCount(0);
    await page
      .getByRole("button", { name: `${name} 更多操作`, exact: true })
      .click();
    const picker = page.getByRole("group", { name: "活动标签", exact: true });
    await expect(picker.getByRole("tab", { name: "轨道" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(
      picker.getByRole("button", { name: "火车", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByRole("button", { name: "保存", exact: true }),
    ).toBeEnabled();
    await expect(
      picker.getByRole("button", { name: "保留原标签" }),
    ).toHaveCount(0);
    await picker.getByRole("tab", { name: "轨道" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(picker.getByRole("tab", { name: "飞行" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(picker.locator('button[aria-pressed="true"]')).toHaveCount(0);
    await expect(
      picker.getByRole("button", { name: "火车", exact: true }),
    ).toHaveCount(0);
    await picker.getByRole("button", { name: "飞机", exact: true }).click();
    await expect(
      picker.getByRole("button", { name: "飞机", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    await page
      .getByRole("button", { name: `${name} 更多操作`, exact: true })
      .click();
    await expect(picker.getByRole("tab", { name: "轨道" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await picker.getByRole("tab", { name: "飞行" }).click();
    await picker.getByRole("button", { name: "飞机", exact: true }).click();
    await page.getByRole("button", { name: "保存", exact: true }).click();
    const pending = list.getByRole("article", { name, exact: true }).last();
    await expect(pending).toHaveAttribute("data-stage", "ready");
    await expect(pending.locator(".import-category")).toHaveText("飞机");
    await page
      .getByRole("button", { name: `${name} 更多操作`, exact: true })
      .click();
    await expect(picker.getByRole("tab", { name: "飞行" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await picker.getByRole("tab", { name: "轨道" }).click();
    await expect(
      picker.getByRole("button", { name: "火车", exact: true }),
    ).toHaveAttribute("aria-pressed", "false");
    await picker.getByRole("button", { name: "火车", exact: true }).click();
    await expect(
      picker.getByRole("button", { name: "火车", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await picker.getByRole("tab", { name: "普通", exact: true }).click();
    const hiking = picker.getByRole("button", { name: "徒步", exact: true });
    await hiking.focus();
    await page.keyboard.press("Enter");
    await expect(hiking).toHaveAttribute("aria-pressed", "true");
    const bounds = await page.locator(".import-options-dialog").boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
    const dialog = page.getByRole("dialog", { name: "编辑轨迹信息" });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "关闭", exact: true }),
    ).toBeVisible();
    if (width >= 640) {
      expect(Math.abs(bounds!.x + bounds!.width / 2 - width / 2)).toBeLessThan(
        2,
      );
      expect(Math.abs(bounds!.y + bounds!.height / 2 - 450)).toBeLessThan(2);
    } else {
      expect(Math.abs(bounds!.y + bounds!.height - 900)).toBeLessThan(2);
      expect(bounds!.width).toBe(width);
    }

    const actionsBox = (await page
      .locator(".import-options-actions")
      .boundingBox())!;
    const saveBox = (await page
      .getByRole("button", { name: "保存", exact: true })
      .boundingBox())!;
    expect(
      Math.abs(
        actionsBox.x +
          actionsBox.width -
          saveBox.x -
          saveBox.width -
          (width >= 640 ? 24 : 20),
      ),
    ).toBeLessThan(2);
    await page.screenshot({
      path: info.outputPath(`upload-tags-${width}.png`),
    });
    await page
      .getByLabel(`${name} 导入名称`, { exact: true })
      .fill(name.replace(".kml", "-修正.kml"));
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.locator(".import-options-dialog")).toHaveCount(0);
    await expect(pending).toHaveAttribute("data-stage", "ready");
    await expect(pending.locator("strong")).toHaveText(
      name.replace(".kml", "-修正.kml"),
    );
    await confirmImport(page);
    await expect(
      page.getByText("共1个文件，已导入1个。", {
        exact: true,
      }),
    ).toBeVisible({ timeout: 20000 });
    await page
      .getByRole("button", { name: "查看已导入轨迹", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: /^查看 .*上传交互.*-修正.kml$/ }),
    ).toHaveCount(1);
    await expect(page.locator(".track-row-name")).toHaveCount(1);
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    await expect(
      page.getByRole("group", { name: "导入范围", exact: true }),
    ).toContainText("本次导入：1条");
    await page
      .getByRole("button", { name: "清除导入筛选", exact: true })
      .click();
    await page.getByRole("button", { name: "应用", exact: true }).click();
    await expect
      .poll(() => page.locator(".track-row-name").count())
      .toBeGreaterThan(2);
  });
}

test("upload summarizes input errors and shows unexpected error details in the file menu", async ({
  page,
}) => {
  await page.goto("/map?panel=library");
  await page.getByRole("button", { name: "上传轨迹", exact: true }).click();
  const detail = "临时存储空间不足，无法写入上传文件";
  await page.route("**/api/work/uploads?**", async (route) => {
    if (
      new URL(route.request().url()).searchParams.get("name") === "存储失败.kml"
    )
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: { message: detail } }),
      });
    else await route.continue();
  });
  const buffer = await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml");
  const files = [
    { name: "格式错误.txt", buffer },
    { name: "缺少日期.kml", buffer },
    {
      name: "2026-10-01 空轨迹.kml",
      buffer: Buffer.from(
        '<kml xmlns="http://www.opengis.net/kml/2.2"><Document/></kml>',
      ),
    },
    {
      name: "2026-10-01 扩展错位.kml",
      buffer: Buffer.from(
        '<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Placemark><gx:Track><gx:coord>1 2</gx:coord><gx:coord>2 3</gx:coord><ExtendedData><Data name="GxTrackExtendedData"><value>0,1;</value></Data></ExtendedData></gx:Track></Placemark></kml>',
      ),
    },
    { name: "存储失败.kml", buffer },
  ];
  await page
    .getByLabel("上传输入文件")
    .setInputFiles(
      files.map((file) => ({ ...file, mimeType: "application/octet-stream" })),
    );
  await expect(page.getByText("共5个文件，待处理5个。")).toBeVisible({
    timeout: 20000,
  });
  for (const [name, label] of [
    ["格式错误.txt", "不支持的文件格式（仅支持 KML）"],
    ["缺少日期.kml", "文件名缺少日期（YYYY-MM-DD）"],
    ["2026-10-01 空轨迹.kml", "没有有效轨迹点"],
  ] as const) {
    const row = page.getByRole("article", { name, exact: true });
    await expect(row.locator(".import-file-meta")).toContainText(label);
    await expect(row.locator(".import-file-error")).toHaveCount(0);
  }
  const invalid = page.getByRole("article", {
    name: "2026-10-01 扩展错位.kml",
    exact: true,
  });
  await expect(invalid.locator(".import-file-meta")).toContainText(
    "逐点数据异常",
  );
  await invalid
    .getByRole("button", { name: "2026-10-01 扩展错位.kml 更多操作" })
    .click();
  await expect(page.getByRole("note", { name: "错误说明" })).toContainText(
    "第 1 段的两步路扩展记录有 1 条，轨迹点有 2 个",
  );
  await page.keyboard.press("Escape");
  const failed = page.getByRole("article", {
    name: "存储失败.kml",
    exact: true,
  });
  await expect(failed.locator(".import-file-meta")).toContainText("导入失败");
  await expect(failed.locator("details")).toHaveCount(0);
  await expect(page.getByText("查看错误详情", { exact: true })).toHaveCount(0);
  await expect(page.getByText(detail, { exact: true })).not.toBeVisible();
  await failed.getByRole("button", { name: "存储失败.kml 更多操作" }).click();
  const explanation = page
    .locator(".import-options-dialog")
    .getByRole("note", { name: "错误说明" });
  await expect(explanation).toContainText(detail);
  await expect(explanation).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText(detail, { exact: true })).not.toBeVisible();
});

test("upload requires a registered tag when the source tag is unregistered", async ({
  page,
}) => {
  await page.goto("/map?panel=library");
  await page.getByRole("button", { name: "上传轨迹", exact: true }).click();
  const name = `2026-10-01 未登记标签-${Date.now()}.kml`;
  const buffer = Buffer.from(
    (
      await readFile("tests/ts/fixtures/m4/2026-10-01 轨迹.kml", "utf8")
    ).replace("<value>火车</value>", "<value>未登记活动</value>"),
  );
  await upload(page, name, buffer);
  const row = page.getByRole("article", { name, exact: true });
  await expect(row.locator(".import-file-meta")).toContainText(
    "未登记的活动标签",
    { timeout: 20000 },
  );
  await expect(row).not.toContainText("需要处理");
  await expect(row).not.toContainText("无法识别活动标签");
  await expect(row.locator(".import-file-error")).toHaveCount(0);
  await expect(page.locator(".import-actions").getByRole("status")).toHaveText(
    "共1个文件，待处理1个。",
  );
  await page
    .getByRole("button", { name: `${name} 更多操作`, exact: true })
    .click();
  const picker = page.getByRole("group", { name: "活动标签", exact: true });
  const save = page.getByRole("button", { name: "保存", exact: true });
  await expect(picker).toContainText("活动标签 未登记活动（未登记）");
  await expect(picker.getByRole("button", { name: "保留原标签" })).toHaveCount(
    0,
  );
  await expect(picker.locator('button[aria-pressed="true"]')).toHaveCount(0);
  await expect(save).toBeDisabled();
  await picker.getByRole("tab", { name: "轨道" }).click();
  await expect(save).toBeDisabled();
  await picker.getByRole("button", { name: "火车", exact: true }).click();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(row).toHaveAttribute("data-stage", "ready");
  await confirmImport(page);
  await expect(row).toContainText("已导入", { timeout: 20000 });
  await expect(row.locator(".import-category")).toHaveText("火车");
});

test("failed upload blocks the batch and retry rechecks before confirmation", async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.goto("/map?panel=library");
  await page.getByRole("button", { name: "上传轨迹", exact: true }).click();
  const names = [
    `2026-10-01 上传成功-${Date.now()}.kml`,
    `2026-10-01 上传失败-${Date.now()}.kml`,
  ];
  const uploads: string[] = [];
  await page.route("**/api/work/uploads?**", async (route) => {
    const name = new URL(route.request().url()).searchParams.get("name")!;
    uploads.push(name);
    if (
      name === names[1] &&
      uploads.filter((value) => value === name).length === 1
    )
      await route.abort();
    else await route.continue();
  });
  await page.getByLabel("上传输入文件").setInputFiles(
    names.map((name) => ({
      name,
      mimeType: "application/octet-stream",
      buffer: namedKml(name),
    })),
  );
  await expect(
    page.getByText("共2个文件，待导入1个，待处理1个。", {
      exact: true,
    }),
  ).toBeVisible({ timeout: 20000 });
  const failed = page.getByRole("article", { name: names[1]!, exact: true });
  await expect(failed.locator(".import-file-meta")).toContainText(
    "上传连接中断",
  );
  await expect(failed.locator(".import-file-error")).toHaveCount(0);
  await failed
    .getByRole("button", { name: `重试 ${names[1]!}`, exact: true })
    .click();
  await confirmImport(page, 2);
  await expect(
    page.getByText("共2个文件，已导入2个。", { exact: true }),
  ).toBeVisible({ timeout: 20000 });
  expect(uploads.filter((name) => name === names[0])).toHaveLength(1);
  expect(uploads.filter((name) => name === names[1])).toHaveLength(2);
  const added = `2026-10-01 新增-${Date.now()}.kml`;
  await upload(page, added, namedKml(added));
  await confirmImport(page);
  await expect(
    page.getByText("共1个文件，已导入1个。", { exact: true }),
  ).toBeVisible({ timeout: 20000 });
  expect(uploads).toHaveLength(4);
});

for (const width of [1280, 390]) {
  test(`panel back arrows stay beside titles and return through detail at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/map");
    await tool(page, "轨迹库");
    await page
      .getByRole("button", { name: "查看 Train/same.kml", exact: true })
      .click();
    const header = page
      .getByRole("complementary", { name: "地图控制面板" })
      .locator(":scope > .panel-header");
    const back = header.getByRole("button", { name: "返回列表", exact: true });
    await expect(back).toBeVisible();
    await expect(back).toHaveText("");
    await expect(back.locator("svg")).toHaveCount(1);
    const buttonBox = (await back.boundingBox())!;
    const titleBox = (await header.getByRole("heading").boundingBox())!;
    expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(titleBox.x);
    expect(
      Math.abs(
        buttonBox.y + buttonBox.height / 2 - titleBox.y - titleBox.height / 2,
      ),
    ).toBeLessThan(2);
    await page.getByRole("button", { name: "编辑轨迹", exact: true }).click();
    await header.getByRole("button", { name: "返回详情", exact: true }).click();
    await expect(
      header.getByRole("button", { name: "返回列表", exact: true }),
    ).toBeVisible();
    await header.getByRole("button", { name: "返回列表", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "筛选", exact: true }),
    ).toBeVisible();
    for (const name of ["上传轨迹", "导出轨迹", "设置"]) {
      await page.getByRole("button", { name, exact: true }).click();
      await expect(header).toHaveCount(0);
    }
    await tool(page, "轨迹库");
    await expect(
      page.getByRole("button", { name: "筛选", exact: true }),
    ).toBeVisible();
  });
}

test("lost import response can recover the same committed result", async ({
  page,
}) => {
  await page.goto("/map?panel=library");
  await page.getByRole("button", { name: "上传轨迹", exact: true }).click();
  let committedTask = "";
  let recoveredTask = "";
  await page.route("**/api/work/tasks/*/apply", async (route) => {
    const response = await route.fetch();
    const task = (await response.json()) as { id: string };
    if (!committedTask) {
      committedTask = task.id;
      await route.abort();
    } else {
      recoveredTask = task.id;
      await route.fulfill({ response });
    }
  });
  const name = `2026-10-01 断网响应-${Date.now()}.kml`;
  await upload(page, name, namedKml(name));
  await confirmImport(page);
  await expect(
    page.getByRole("button", { name: "查询导入结果", exact: true }),
  ).toBeVisible();
  const uncertain = page.locator('.import-file[data-stage="uncertain"]');
  await expect(uncertain.locator(".import-file-meta")).toContainText(
    "导入结果待确认",
  );
  await expect(uncertain.locator(".import-file-error")).toHaveCount(0);
  await expect(page.locator(".import-actions").getByRole("status")).toHaveText(
    "共1个文件，待确认1个。",
  );
  await expect(
    page.getByRole("button", { name: "全部重试", exact: true }),
  ).toHaveCount(0);
  await page.getByRole("button", { name: "查询导入结果", exact: true }).click();
  await expect(
    page.getByText("共1个文件，已导入1个。", { exact: true }),
  ).toBeVisible();
  expect(recoveredTask).toBe(committedTask);
});

test("upload works without secure-context randomUUID and explains name conflicts", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      value: undefined,
      configurable: true,
    });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/map?panel=library");
  await page.getByRole("button", { name: "上传轨迹", exact: true }).click();
  const name = `2026-10-01 HTTP上传-${Date.now()}.kml`;
  const buffer = namedKml(name);
  await upload(page, name, buffer);
  await confirmImport(page);
  await expect(
    page.getByText("共1个文件，已导入1个。", { exact: true }),
  ).toBeVisible();
  await upload(
    page,
    name,
    Buffer.from(buffer.toString().replace("100 26 0", "100 26 1")),
  );
  await expect(
    page.getByRole("region", { name: "上传文件列表" }),
  ).toContainText("名称冲突");
  await expect(
    page.getByRole("button", { name: "全部重试", exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: `重试 ${name}`, exact: true }),
  ).toBeEnabled();
  expect(errors).toEqual([]);
});

test("import editor presents missing and empty tags inline without repeating the filename", async ({
  page,
}) => {
  await page.goto("/map?panel=library");
  await page.getByRole("button", { name: "上传轨迹", exact: true }).click();
  const xml = await readFile(
    "tests/ts/fixtures/m4/2026-10-01 轨迹.kml",
    "utf8",
  );
  const contents = [
    xml.replace('<Data name="TrackTags"><value>火车</value></Data>', ""),
    xml.replace("<value>火车</value>", "<value></value>"),
    xml.replace("<value>火车</value>", "<value>  </value>"),
  ];
  const names = contents.map((_, index) => `2026-10-01 缺失标签${index}.kml`);
  await page.getByLabel("上传输入文件").setInputFiles(
    contents.map((content, index) => ({
      name: names[index]!,
      mimeType: "application/octet-stream",
      buffer: Buffer.from(content),
    })),
  );
  await expect(
    page.getByText("共3个文件，待处理3个。", { exact: true }),
  ).toBeVisible();
  for (const name of names) {
    await page
      .getByRole("button", { name: `${name} 更多操作`, exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "编辑轨迹信息",
      exact: true,
    });
    await expect(dialog.getByText(name, { exact: true })).toHaveCount(0);
    await expect(
      dialog.getByLabel(`${name} 导入名称`, { exact: true }),
    ).toHaveValue(name);
    const legend = dialog.locator("legend");
    await expect(legend).toHaveText("活动标签 缺失");
    const missing = legend.getByText("缺失", { exact: true });
    await expect(missing).toHaveCSS("color", "oklch(0.577 0.245 27.325)");
    await expect(
      dialog.getByText("请选择已登记的活动标签后保存。", { exact: true }),
    ).toHaveCount(0);
    await expect(
      dialog.getByRole("button", { name: "保存", exact: true }),
    ).toBeDisabled();
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  }
});

test("desktop import footer aligns right, fits content and scrolls with the panel", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/map?panel=library");
  await page.getByRole("button", { name: "上传轨迹", exact: true }).click();
  const files = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      name: `不支持的文件${index}.txt`,
      mimeType: "text/plain",
      buffer: Buffer.from("fixture"),
    }));
  await page.getByLabel("上传输入文件").setInputFiles(files(2));
  await expect(
    page.getByText("共2个文件，待处理2个。", { exact: true }),
  ).toBeVisible();
  const panel = page.locator(".map-controls");
  const footer = page.locator(".import-actions");
  const button = footer.getByRole("button", { name: "导入", exact: true });
  await expect(button).toBeDisabled();
  await expect(page.locator(".import-summary")).toHaveCSS(
    "text-align",
    "right",
  );
  await expect(footer).toHaveCSS("position", "static");
  const panelBox = (await panel.boundingBox())!;
  const footerBox = (await footer.boundingBox())!;
  const buttonBox = (await button.boundingBox())!;
  expect(
    panelBox.y + panelBox.height - footerBox.y - footerBox.height,
  ).toBeLessThanOrEqual(16);
  expect(
    Math.abs(buttonBox.x + buttonBox.width - footerBox.x - footerBox.width),
  ).toBeLessThan(2);
  await page.getByLabel("上传输入文件").setInputFiles(files(16));
  await expect(
    page.getByText("共18个文件，待处理18个。", { exact: true }),
  ).toBeAttached();
  await panel.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });
  await expect(button).toBeInViewport();
  const bottom = (await footer.boundingBox())!;
  await panel.evaluate((element) => {
    element.scrollTop -= 80;
  });
  await expect
    .poll(async () => (await footer.boundingBox())!.y - bottom.y)
    .toBeCloseTo(80, 0);
});
