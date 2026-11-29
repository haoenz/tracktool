import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { DisplayStore } from "../../src/infrastructure/display-store.js";
import { defaultMapState } from "../../src/shared/map-state.js";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});
async function store() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tracktool-display-"));
  temporary.push(dir);
  return new DisplayStore(path.join(dir, "display.json"));
}

test("display style round-trips and serializes queued writes", async () => {
  const display = await store();
  const first = defaultMapState().style;
  first.tracks.width = 7;
  first.tracks.categories.Train = { color: "#123456", opacity: 0.65 };
  const second = {
    ...first,
    features: { ...first.features, places: "all" },
  };
  await Promise.all([display.save(first), display.save(second)]);
  expect(await display.load()).toEqual(second);
  expect(JSON.parse(await readFile(display.path, "utf8"))).toMatchObject({
    schema: 2,
    style: second,
  });
});

test("legacy display settings adopt the new train color and preserve other choices", async () => {
  const display = await store();
  const style = defaultMapState().style;
  style.tracks.width = 5;
  style.tracks.categories.Train = { color: "#383041", opacity: 0.65 };
  await writeFile(display.path, JSON.stringify({ schema: 1, style }));
  const expected = structuredClone(style);
  expected.tracks.categories.Train.color = "#8564ff";
  expect(await display.load()).toEqual(expected);

  await display.save(style);
  expect(await display.load()).toEqual(style);

  style.tracks.categories.Train.color = "#123456";
  await writeFile(display.path, JSON.stringify({ schema: 1, style }));
  expect(await display.load()).toEqual(style);
});

test("corrupt, unknown-schema and invalid style files fall back to defaults", async () => {
  const display = await store();
  await writeFile(display.path, "{");
  expect(await display.load()).toBeUndefined();
  await writeFile(display.path, JSON.stringify({ schema: 99, style: {} }));
  expect(await display.load()).toBeUndefined();
  await writeFile(
    display.path,
    JSON.stringify({ schema: 1, style: { basemap: "not-a-map" } }),
  );
  expect(await display.load()).toBeUndefined();
});

test("clear removes the persisted style", async () => {
  const display = await store();
  await display.save(defaultMapState().style);
  await display.clear();
  expect(await display.load()).toBeUndefined();
});

test("unsupported track settings disappear on both load and save", async () => {
  const display = await store();
  const style = defaultMapState().style;
  const unsupported = {
    ...style,
    color_mode: "track",
    color: "#ffffff",
    width: 12,
    outline: false,
    tracks: {
      ...style.tracks,
      current: { ...style.tracks.current, outline: true },
    },
    endpoints: true,
  };
  await writeFile(
    display.path,
    JSON.stringify({ schema: 1, style: unsupported }),
  );
  expect(await display.load()).toEqual(style);
  await display.save(unsupported);
  expect(JSON.parse(await readFile(display.path, "utf8")).style).toEqual(style);
});
