import { test, expect, type Page } from "@playwright/test";
import sharp from "sharp";
import { pickBasemap, tool } from "./map-tools.js";
import { resetDisplay } from "./display-reset.js";

test.beforeEach(async ({ request }) => resetDisplay(request));
async function settings(page: Page) {
  await tool(page, "设置");
  await page.getByRole("button", { name: "本机缓存" }).click();
}
async function keys(page: Page, store: string) {
  return page.evaluate(
    (store) =>
      new Promise<string[]>((resolve, reject) => {
        const open = indexedDB.open("tracktool-resources");
        open.onsuccess = () => {
          const db = open.result;
          const read = db.transaction(store).objectStore(store).getAllKeys();
          read.onsuccess = () => {
            db.close();
            resolve(read.result as string[]);
          };
          read.onerror = () => reject(read.error);
        };
      }),
    store,
  );
}

test("synchronizes full samples once and serves details and tiles locally", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const requests: string[] = [];
  page.on("request", (r) => requests.push(r.url()));
  await page.goto("/map?panel=library");
  await settings(page);
  await expect(page.getByText(/已缓存 [1-9]\d* \/ \d+ 份轨迹采样/)).toBeVisible(
    { timeout: 15000 },
  );
  await expect(page.getByRole("switch", { name: /本机生成/ })).toBeChecked();
  await expect
    .poll(() => page.workers().some((w) => w.url().includes("overview.worker")))
    .toBe(true);
  await page.evaluate(() =>
    window.renderer!.map.jumpTo({ center: [116, 40], zoom: 10 }),
  );
  await expect(page.getByText(/概览瓦片本机 [1-9]/)).toBeVisible({
    timeout: 10000,
  });
  expect(requests.some((url) => url.endsWith("/samples"))).toBe(true);
  // Compare a populated world tile byte-for-byte, including the properties
  // used by picking and tunnel visibility, rather than just counting hits.
  const script = page
    .workers()
    .find((w) => w.url().includes("overview.worker"))!
    .url();
  const same = await page.evaluate(async (script) => {
    const headers = {
      "X-Tracktool-Token": document.querySelector<HTMLMetaElement>(
        'meta[name="tracktool-token"]',
      )!.content,
    };
    const { version } = await (
      await fetch("/api/overview", { headers })
    ).json();
    const catalog = await (
      await fetch("/api/overview/catalog?version=" + version, { headers })
    ).json();
    const worker = new Worker(script, { type: "module" });
    const output = new Promise<ArrayBuffer>((resolve, reject) => {
      worker.onerror = () => reject(new Error("概览生成失败"));
      worker.onmessage = ({ data }) => resolve(data.bytes);
    });
    worker.postMessage(catalog);
    worker.postMessage({ id: 1, z: 0, x: 0, y: 0 });
    const server = new Uint8Array(
      await (
        await fetch("/api/overview/tiles/" + version + "/0/0/0.pbf", {
          headers,
        })
      ).arrayBuffer(),
    );
    const client = new Uint8Array(await output);
    worker.terminate();
    return (
      client.length > 10 &&
      client.length === server.length &&
      client.every((b, i) => b === server[i])
    );
  }, script);
  expect(same).toBe(true);
  requests.length = 0;
  await page.goto("/map?panel=library");
  await expect
    .poll(() => page.workers().some((w) => w.url().includes("overview.worker")))
    .toBe(true);
  await tool(page, "轨迹库");
  await page
    .getByRole("button", {
      name: "查看 Default/2026-10-01 中文.kml",
      exact: true,
    })
    .click();
  await expect(page.getByRole("button", { name: "定位轨迹" })).toBeEnabled();
  expect(
    requests.filter((url) => /\/geometry\?|\/samples$|\/catalog\?/.test(url)),
  ).toEqual([]);
  await settings(page);
  await expect(page.getByText(/轨迹详情命中 1 \/ 1/)).toBeVisible();
  const originalKeys = async () =>
    (await keys(page, "tracks")).filter((key) => !key.startsWith("analysis/"));
  const originals = await originalKeys();
  const missing = originals.find((key) => key.includes("/objects/"))!;
  // Simulate an outdated object while keeping the byte total unchanged.
  await page.evaluate(
    (key) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("tracktool-resources");
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("tracks", "readwrite");
          const table = tx.objectStore("tracks");
          const get = table.get(key);
          get.onsuccess = () => {
            table.delete(key);
            table.put({ ...get.result, key: "samples-1/obsolete" });
          };
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => reject(tx.error);
        };
      }),
    missing,
  );
  // Multiple XML objects may refer to the same sample payload.
  const repair = page.waitForRequest(
    (r) => r.url().endsWith("/api/overview/samples") && !r.postDataJSON().index,
  );
  await page.getByRole("button", { name: "重新同步轨迹" }).click();
  expect((await repair).postDataJSON().ids).toHaveLength(1);
  await expect.poll(originalKeys).toEqual(originals);
  // Keep the key and size intact but break the payload. A partial world
  // tile would silently hide tracks, so the entire tile has to fall back.
  const replace = page.waitForRequest(
    (r) => r.url().endsWith("/api/overview/samples") && !r.postDataJSON().index,
  );
  const failed = await page.evaluate(
    async ({ script, key }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("tracktool-resources");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const tx = db.transaction("tracks", "readwrite");
      const table = tx.objectStore("tracks");
      const get = table.get(key);
      get.onsuccess = () => {
        new Uint8Array(get.result.data)[0] = 0;
        table.put(get.result);
      };
      const catalog = table.getAll(
        IDBKeyRange.bound("catalog-", "catalog-\uffff"),
      );
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      db.close();
      const worker = new Worker(script, { type: "module" });
      try {
        const result = new Promise<boolean>((resolve, reject) => {
          worker.onmessage = ({ data }) => resolve(data.bytes === undefined);
          worker.onerror = () => reject(new Error("损坏瓦片处理失败"));
        });
        worker.postMessage(
          JSON.parse(new TextDecoder().decode(catalog.result[0].data)),
        );
        worker.postMessage({ id: 2, z: 0, x: 0, y: 0 });
        return await result;
      } finally {
        worker.terminate();
      }
    },
    { script, key: missing },
  );
  expect(failed).toBe(true);

  expect((await replace).postDataJSON().ids).toHaveLength(1);
  await expect.poll(originalKeys).toEqual(originals);
  await page.getByRole("button", { name: "清空轨迹缓存" }).click();
  await expect.poll(() => keys(page, "tracks")).toEqual([]);
});

test("switching projection reuses samples and only fetches new bounds", async ({
  page,
}) => {
  test.setTimeout(60000);
  const original = page.waitForResponse("**/api/overview/catalog?*");
  await page.goto("/map?panel=library");
  const first = await (await original).json();
  expect(first.crs).toBe("wgs84");
  const worker = () =>
    page.workers().some((w) => w.url().includes("overview.worker"));
  await expect.poll(worker, { timeout: 15000 }).toBe(true);
  const before = await keys(page, "tracks");
  expect(before.some((k) => k.includes("/objects/"))).toBe(true);
  const requests: string[] = [];
  page.on("request", (r) => {
    if (/\/(samples|packed)$/.test(r.url())) requests.push(r.url());
  });
  const updated = page.waitForResponse("**/api/overview/catalog?*");
  await tool(page, "地图样式");
  await pickBasemap(page, "amap-road");
  const second = await (await updated).json();
  expect(second.crs).toBe("gcj02");
  expect(second.base).toBe(first.version);
  expect(second).not.toHaveProperty("entries");
  expect(Object.keys(second.fragments)).toEqual(Object.keys(first.fragments));
  await expect.poll(worker, { timeout: 15000 }).toBe(true);
  expect(await keys(page, "tracks")).toEqual(before);
  expect(requests).toEqual([]);
});

test("direct raster requests omit session headers, reuse IDB and fall back on failure", async ({
  page,
}) => {
  const png = await sharp({
    create: { width: 256, height: 256, channels: 3, background: "#336699" },
  })
    .png()
    .toBuffer();
  let direct = 0,
    server = 0,
    fail = false;
  const leaks: string[] = [];
  await page.route("**/api/bootstrap", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.state.style.basemap = "osm-standard";
    body.config.basemaps.find(
      (p: { id: string }) => p.id === "osm-standard",
    ).direct = { url: "https://tile.openstreetmap.org/{z}/{x}/{y}.png" };
    await route.fulfill({ response, json: body });
  });
  await page.route("https://tile.openstreetmap.org/**", async (route) => {
    direct++;
    if (route.request().headers()["x-tracktool-token"]) leaks.push("token");
    if (fail) return route.abort();
    await route.fulfill({
      body: png,
      contentType: "image/png",
      headers: {
        "access-control-allow-origin": "*",
        "cache-control": "max-age=3600",
      },
    });
  });
  await page.route("**/tiles/osm-standard/**", (route) => {
    server++;
    return route.continue();
  });
  await page.goto("/map");
  await page.waitForFunction(() => window.renderer?.map.loaded());
  expect(direct).toBeGreaterThan(0);
  expect(server).toBe(0);
  await expect
    .poll(async () =>
      (await keys(page, "maps")).some((k) => k.includes("osm-standard")),
    )
    .toBe(true);
  const initial = direct;
  await page.reload();
  await page.waitForFunction(() => window.renderer?.map.loaded());
  await settings(page);
  await expect(page.getByText(/地图命中 [1-9]/)).toBeVisible();
  expect(direct).toBe(initial);
  fail = true;
  await page.evaluate(() =>
    window.renderer!.map.jumpTo({ center: [10, 20], zoom: 12 }),
  );
  await expect.poll(() => server).toBeGreaterThan(0);
  expect(direct).toBeGreaterThan(initial);
  expect(leaks).toEqual([]);
  await page.waitForFunction(() => window.renderer?.map.loaded());
  await page.getByRole("button", { name: "清空地图缓存" }).click();
  await expect.poll(() => keys(page, "maps")).toEqual([]);
});

test("denied IndexedDB leaves server detail and map reads available", async ({
  page,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(window, "indexedDB", {
      get() {
        throw new DOMException("存储不可用", "SecurityError");
      },
    }),
  );
  await page.goto("/map?panel=library");
  await page.waitForFunction(() => window.renderer?.map.loaded());
  await tool(page, "轨迹库");
  const response = page.waitForResponse((r) => r.url().includes("/geometry?"));
  await page
    .getByRole("button", {
      name: "查看 Default/2026-10-01 中文.kml",
      exact: true,
    })
    .click();
  expect((await response).status()).toBe(200);
  await expect(page.getByRole("button", { name: "定位轨迹" })).toBeEnabled();
});

test("respects no-store and keeps GCJ02 overlays on the WGS84 server path", async ({
  page,
}) => {
  const png = await sharp({
    create: { width: 256, height: 256, channels: 3, background: "#228833" },
  })
    .png()
    .toBuffer();
  let direct = 0,
    warped = 0,
    raw = 0;
  await page.route("**/api/bootstrap", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.state.style.basemap = "esri-satellite";
    body.state.style.overlays = [
      { id: "amap-labels", enabled: true, opacity: 1 },
    ];
    for (const row of [...body.config.basemaps, ...body.config.overlays]) {
      if (["esri-satellite", "amap-labels"].includes(row.id))
        row.direct = {
          url: "https://tile.openstreetmap.org/" + row.id + "/{z}/{x}/{y}.png",
        };
    }
    await route.fulfill({ response, json: body });
  });
  await page.route("https://tile.openstreetmap.org/**", async (route) => {
    if (route.request().url().includes("amap-labels")) raw++;
    else direct++;
    await route.fulfill({
      body: png,
      contentType: "image/png",
      headers: {
        "access-control-allow-origin": "*",
        "cache-control": "no-store",
      },
    });
  });
  await page.route("**/tiles/amap-labels/**", (route) => {
    warped++;
    return route.continue();
  });
  await page.goto("/map");
  await page.waitForFunction(() => window.renderer?.map.loaded());
  expect(direct).toBeGreaterThan(0);
  expect(warped).toBeGreaterThan(0);
  expect(raw).toBe(0);
  const saved = await keys(page, "maps");
  expect(saved.some((key) => key.includes("amap-labels"))).toBe(true);
  expect(saved.some((key) => key.includes("esri-satellite"))).toBe(false);
});

test("sync reports progress and requests persistent storage only on demand", async ({
  page,
}) => {
  await page.addInitScript(() => {
    let requests = 0;
    Object.defineProperty(navigator.storage, "persisted", {
      value: async () => false,
    });
    Object.defineProperty(navigator.storage, "persist", {
      value: async () => ++requests > 1,
    });
  });
  await page.goto("/map");
  await settings(page);
  await expect(
    page.getByRole("progressbar", { name: "轨迹采样同步进度" }),
  ).toHaveAttribute("aria-valuenow", "100", { timeout: 15000 });
  const button = page.getByRole("button", { name: "申请持久存储" });
  await button.click();
  await expect(page.getByText(/浏览器未批准持久存储/)).toBeVisible();
  await button.click();
  await expect(page.getByText(/已启用持久存储/)).toBeVisible();
  await page.getByRole("button", { name: "清空轨迹缓存" }).click();
  await expect(
    page.getByRole("progressbar", { name: "轨迹采样同步进度" }),
  ).toHaveCount(0);
});

test("analysis survives reload and recomputes a corrupt result from the same samples", async ({
  page,
}) => {
  test.setTimeout(60000);
  const network: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/analysis?")) network.push(r.url());
  });
  const open = async () => {
    await page.goto("/map?panel=library");
    await settings(page);
    await expect(
      page.getByText(/已缓存 ([1-9]\d*) \/ \1 份轨迹采样/),
    ).toBeVisible({ timeout: 15000 });
    await tool(page, "轨迹库");
    await page
      .getByRole("button", {
        name: "查看 Default/2026-10-01 中文.kml",
        exact: true,
      })
      .click();
    await expect(page.locator(".track-stats dd").first()).toBeVisible();
    const distance = await page.locator(".track-stats dd").first().innerText();
    await settings(page);
    return distance;
  };
  const initial = await open();
  await expect(
    page.getByText("分析缓存命中 0 / 1", { exact: true }),
  ).toBeVisible();
  const entry = (await keys(page, "tracks")).find(
    (k) => k.startsWith("analysis/") && k.endsWith("/auto/full"),
  );
  expect(entry).toBeTruthy();
  expect(await open()).toEqual(initial);
  await expect(
    page.getByText("分析缓存命中 1 / 1", { exact: true }),
  ).toBeVisible();
  await page.evaluate(
    (key) =>
      new Promise<void>((resolve, reject) => {
        const req = indexedDB.open("tracktool-resources");
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction("tracks", "readwrite"),
            store = tx.objectStore("tracks");
          const get = store.get(key);
          get.onsuccess = () => {
            new Uint8Array(get.result.data)[0] = 0;
            store.put(get.result);
          };
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => reject(tx.error);
        };
      }),
    entry!,
  );
  expect(await open()).toEqual(initial);
  await expect(
    page.getByText("分析缓存命中 0 / 1", { exact: true }),
  ).toBeVisible();
  expect(await open()).toEqual(initial);
  await expect(
    page.getByText("分析缓存命中 1 / 1", { exact: true }),
  ).toBeVisible();
  expect(network).toEqual([]);
  await page.getByRole("button", { name: "清空轨迹缓存" }).click();
  await expect.poll(() => keys(page, "tracks")).toEqual([]);
});

test("merges catalog additions and removals without refetching unchanged samples", async ({
  page,
  request,
}) => {
  test.setTimeout(60000);
  const headers = { "X-Tracktool-Token": "e2e" };
  const catalogs: string[] = [];
  const downloads: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/overview/catalog?")) catalogs.push(r.url());
    if (r.url().endsWith("/overview/samples") && !r.postDataJSON().index)
      downloads.push(...r.postDataJSON().ids);
  });
  async function synchronize() {
    await page.goto("/map?panel=library");
    await settings(page);
    await expect(
      page.getByText(/已缓存 ([1-9]\d*) \/ \1 份轨迹采样/),
    ).toBeVisible({ timeout: 15000 });
    return page.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("tracktool-resources");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      const read = db
        .transaction("tracks")
        .objectStore("tracks")
        .getAll(IDBKeyRange.bound("catalog-", "catalog-\uffff"));
      const rows = await new Promise<{ data: ArrayBuffer }[]>(
        (resolve, reject) => {
          read.onsuccess = () => resolve(read.result);
          read.onerror = () => reject(read.error);
        },
      );
      db.close();
      return JSON.parse(new TextDecoder().decode(rows[0]!.data)) as {
        version: string;
        snapshot: string;
        entries: { id: string }[];
      };
    });
  }
  async function waitForVersion(old: string) {
    await expect
      .poll(
        async () => {
          const status = await (
            await request.get("/api/overview", { headers })
          ).json();
          return (
            status.state === "ready" &&
            !status.updating &&
            status.version !== old
          );
        },
        { timeout: 15000 },
      )
      .toBeTruthy();
  }
  await waitForVersion("");
  const original = await synchronize();
  await page.goto("about:blank");
  catalogs.length = downloads.length = 0;
  const fixture = await (
    await request.post("/api/test/edit-fixture", {
      headers,
      data: { segmentCount: 1 },
    })
  ).json();
  let next = original;
  try {
    await waitForVersion(original.version);
    next = await synchronize();
    expect(next.entries.map((e) => e.id)).toContain(fixture.id);
    expect(catalogs).toHaveLength(1);
    expect(new URL(catalogs[0]!).searchParams.get("since")).toBe(
      original.snapshot,
    );
    expect(downloads.every((id) => id === fixture.id)).toBe(true);
  } finally {
    await page.goto("about:blank");
    await request.post("/api/test/edit-cleanup", {
      headers,
      data: { id: fixture.id },
    });
  }
  catalogs.length = downloads.length = 0;
  await waitForVersion(next.version);
  const final = await synchronize();
  expect(final.entries).toEqual(original.entries);
  expect(final.snapshot).toBe(original.snapshot);
  expect(catalogs).toHaveLength(1);
  expect(new URL(catalogs[0]!).searchParams.get("since")).toBe(next.snapshot);
  expect(downloads).toEqual([]);
});
