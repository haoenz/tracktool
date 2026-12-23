import { test, expect } from "@playwright/test";
import { filterTracks, tool, pickEditorPoint } from "./map-tools.js";
import type {} from "../../src/drawing/globals.js";

test("visibility has no processing or export side effects", async ({
  page,
  request,
}) => {
  const processingRequests: string[] = [];
  page.on("request", (r) => {
    if (
      r.url().includes("/api/work/preview") ||
      (r.method() === "POST" && new URL(r.url()).pathname === "/api/print")
    )
      processingRequests.push(r.url());
  });
  // Earlier edits can leave the shared archive rebuilding its overview.
  await expect
    .poll(async () => {
      const response = await request.get("/api/overview?crs=wgs84", {
        headers: { "X-Tracktool-Token": "e2e" },
      });
      return response.json();
    })
    .toMatchObject({ state: "ready", updating: false });
  await page.goto("/map");
  await tool(page, "轨迹库");
  await expect(
    page.getByRole("tab", { name: "轨迹处理", exact: true }),
  ).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "批量操作", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "切换当前列表可见性", exact: true })
    .click();
  await page
    .getByRole("button", { name: "显示 索引未命中", exact: true })
    .click();
  await page
    .getByRole("button", { name: "切换当前列表可见性", exact: true })
    .click();
  expect(processingRequests).toEqual([]);
  await expect(page.getByRole("button", { name: /处理已选轨迹/ })).toHaveCount(
    0,
  );
  await tool(page, "出图");
  await expect(page.getByRole("region", { name: "出图设置" })).toBeVisible();
  await tool(page, "轨迹库");
  await page
    .getByRole("button", { name: "切换当前列表可见性", exact: true })
    .click();
  await tool(page, "出图");
  expect(processingRequests).toEqual([]);
});

test("single-track panel previews and saves tag, split and cleanup with history", async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  // Other suites export the shared tracks and verify their original coordinates.
  const headers = { "X-Tracktool-Token": "e2e" };
  const created = await request.post("/api/test/edit-fixture", {
    headers,
    data: { withAltitude: true },
  });
  expect(created.ok()).toBe(true);
  const fixture: { id: string; path: string } = await created.json();
  try {
    await page.goto("/map");
    await tool(page, "轨迹库");
    await filterTracks(page, fixture.path);
    await page
      .getByRole("button", { name: `查看 ${fixture.path}`, exact: true })
      .click();
    const dialog = page.getByRole("region", { name: "轨迹详情", exact: true });
    const saved = page
      .locator('[data-sonner-toast][data-type="success"]')
      .getByText("编辑已保存，旧版本保留在历史中。", { exact: true });
    const apply = async (name: string) => {
      await expect(saved).toHaveCount(0, { timeout: 10000 });
      await dialog.getByRole("button", { name, exact: true }).click();
      await expect(saved).toBeVisible({ timeout: 20000 });
    };
    await expect(
      dialog.getByRole("button", { name: "编辑轨迹", exact: true }),
    ).toBeEnabled();
    await expect(
      dialog.getByRole("button", { name: "历史记录", exact: true }),
    ).toBeHidden();
    await dialog.getByRole("button", { name: "编辑轨迹", exact: true }).click();
    const choose = async (name: string) => {
      const back = page.getByRole("button", {
        name: "返回编辑操作",
        exact: true,
      });
      if (await back.isVisible()) await back.click();
      await page.getByRole("button", { name, exact: true }).click();
      await expect(
        page
          .locator("#map-panel > .panel-header")
          .getByRole("heading", { name, exact: true }),
      ).toBeVisible();
      await expect(back).toHaveCount(1);
    };
    await choose("填充高程");
    await expect(dialog).toContainText("涉及片段");
    await choose("修改标签");
    await dialog.getByRole("tab", { name: "普通", exact: true }).click();
    await dialog.getByRole("button", { name: "徒步", exact: true }).click();
    await apply("保存");
    await page
      .getByRole("button", { name: "返回编辑操作", exact: true })
      .click();
    await page.getByRole("button", { name: "返回详情", exact: true }).click();
    await page.getByRole("button", { name: "返回列表", exact: true }).click();
    await page
      .getByRole("button", {
        name: `查看 ${fixture.path}`,
        exact: true,
      })
      .click();
    await dialog.getByRole("button", { name: "编辑轨迹", exact: true }).click();
    await choose("断开轨迹");
    await pickEditorPoint(page, 1);
    await apply("保存");
    await choose("删除轨迹点");
    await page.route(
      "**/api/tracks/detect",
      (route) => route.fulfill({ json: { ranges: [] } }),
      { times: 1 },
    );
    await dialog
      .getByRole("button", { name: "查找漂移点", exact: true })
      .click();
    await expect(
      page
        .locator('[data-sonner-toast][data-type="info"]')
        .getByText("未检测到候选漂移点。", { exact: true }),
    ).toBeVisible();
    await pickEditorPoint(page, 0);
    await pickEditorPoint(page, 0, false);
    await apply("删除");
    await page
      .getByRole("button", { name: "返回编辑操作", exact: true })
      .click();
    await page.getByRole("button", { name: "返回详情", exact: true }).click();
    await page.getByRole("button", { name: "返回列表", exact: true }).click();
    await page
      .getByRole("button", {
        name: `查看 ${fixture.path}`,
        exact: true,
      })
      .click();
    await dialog.getByRole("button", { name: "历史记录", exact: true }).click();
    await dialog
      .getByRole("list", { name: "操作时间线" })
      .getByRole("button")
      .last()
      .click();
    await expect(
      dialog.getByRole("button", { name: "下载此时的 KML", exact: true }),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
  } finally {
    const cleaned = await request.post("/api/test/edit-cleanup", {
      headers,
      data: { id: fixture.id },
    });
    expect(cleaned.ok()).toBe(true);
  }
});
