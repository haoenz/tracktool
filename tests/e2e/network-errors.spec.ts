import { test, expect } from "@playwright/test";
import { resetDisplay } from "./display-reset.js";
import type {} from "../../src/drawing/globals.js";
import { disableTrackCache, tool } from "./map-tools.js";

test.beforeEach(async ({ request }) => {
  await resetDisplay(request);
});

test("an archive connection failure can be retried without reloading the map", async ({
  page,
}) => {
  await page.route("**/api/archive", (route) => route.abort("failed"));
  await page.goto("/map");
  const error = page.locator(".map-errors");
  await expect(error).toContainText("轨迹库读取失败：无法连接服务器");
  await expect(error).not.toContainText("Failed to fetch");
  await page.unroute("**/api/archive");
  await error.getByRole("button", { name: "重试读取轨迹库" }).click();
  await expect(error).toBeHidden();
  await tool(page, "轨迹库");
  await expect(page.getByLabel("筛选轨迹", { exact: true })).toBeVisible();
});

test("dismissing an archive error keeps its panel retry and reconnect recovers the catalog", async ({
  page,
}) => {
  await page.route("**/api/archive", (route) => route.abort("failed"));
  await page.goto("/map");
  const error = page.locator(".map-errors");
  await error.getByRole("button", { name: "关闭错误提示" }).click();
  await expect(error).toBeHidden();
  await tool(page, "轨迹库");
  const status = page.locator(".track-list-status");
  await expect(status).toContainText("轨迹库读取失败");
  await expect(
    status.getByRole("button", { name: "重试读取轨迹库" }),
  ).toBeVisible();
  await page.unroute("**/api/archive");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByLabel("筛选轨迹", { exact: true })).toBeVisible();
  await expect(error).toBeHidden();
  await expect(status).toHaveCount(0);
});

test("a transient tile failure is logged, retried and does not prevent readiness", async ({
  page,
}) => {
  const warnings: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "warning") warnings.push(m.text());
  });
  let failed = false;
  await page.route("**/tiles/vector/**", async (route) => {
    if (!failed) {
      failed = true;
      await route.abort("failed");
    } else await route.continue();
  });
  await page.goto("/map");
  await page.waitForFunction(() => window.renderer?.map.loaded());
  await expect.poll(() => failed).toBe(true);
  await page.evaluate(() => window.renderer!.ready());
  expect(warnings.some((w) => w.includes("[地图资源]"))).toBe(true);
  await expect(page.locator(".map-errors")).toBeHidden();
  await expect(page.locator(".map-resource-error")).toHaveCount(0);
  expect(await page.evaluate(() => window.renderer!.errors)).toEqual([]);
});

test("persistent tile failure blocks export; reconnect reloads and clears only the resource alert", async ({
  page,
}) => {
  test.setTimeout(45000);
  await page.route("**/tiles/vector/**", (route) =>
    route.fulfill({ status: 503, body: "synthetic offline" }),
  );
  await page.goto("/map");
  await expect(page.locator(".map-resource-error")).toContainText(
    "底图加载失败",
    { timeout: 15000 },
  );
  await expect(page.locator(".map-errors")).toBeHidden();
  const error = await page.evaluate(async () => {
    try {
      await window.renderer!.ready();
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  });
  expect(error).toContain("地图资源不完整");
  await page.unroute("**/tiles/vector/**");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.evaluate(() => window.renderer!.ready());
  await expect(page.locator(".map-resource-error")).toHaveCount(0);
  expect(await page.evaluate(() => window.renderer!.errors)).toEqual([]);
});

test("overview failures recover without leaving a sticky overview error", async ({
  page,
}) => {
  await disableTrackCache(page);
  await page.route("**/api/overview/tiles/**", (route) =>
    route.fulfill({ status: 503, body: "synthetic overview failure" }),
  );
  await page.goto("/map");
  await expect(page.locator(".overview-resource-error")).toBeVisible({
    timeout: 15000,
  });
  await expect(page.locator(".map-errors")).toBeHidden();
  await page.unroute("**/api/overview/tiles/**");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.locator(".overview-resource-error")).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        window
          .renderer!.map.getStyle()
          .layers.some(
            (l) =>
              l.id.startsWith("overview-") &&
              l.type === "line" &&
              Array.isArray(
                window.renderer!.map.getPaintProperty(l.id, "line-color"),
              ),
          ),
      ),
    )
    .toBe(true);
});
