import type { Map as LibreMap } from "maplibre-gl";
import { afterEach, expect, it, vi } from "vitest";
import { defaultTrackAppearance } from "../../src/shared/track-style.js";
import type { OverviewStatus } from "../../src/shared/overview.js";
import { OverviewLayer } from "../../src/web/overview/overview-layer.js";

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  vi.stubGlobal("location", new URL("http://localhost/map"));
  const listeners = new Map<string, (event: unknown) => void>();
  const layers = new Set<string>();
  const sources = new Set<string>();
  const filter = vi.fn(),
    paint = vi.fn();
  const map = {
    on: (name: string, fn: (event: unknown) => void) => listeners.set(name, fn),
    off: (name: string) => listeners.delete(name),
    setTransformRequest: vi.fn(),
    isStyleLoaded: () => true,
    addSource: (id: string) => sources.add(id),
    removeSource: (id: string) => sources.delete(id),
    getSource: (id: string) => sources.has(id),
    addLayer: ({ id }: { id: string }) => layers.add(id),
    removeLayer: (id: string) => layers.delete(id),
    getLayer: (id: string) => layers.has(id),
    setFilter: filter,
    setPaintProperty: paint,
  };
  const status: OverviewStatus = {
    version: "a".repeat(32),
    state: "ready",
    updating: false,
    crs: "wgs84",
    tiles: "/tiles/{z}/{x}/{y}",
    maxZoom: 18,
  };
  const layer = new OverviewLayer(
    map as unknown as LibreMap,
    "wgs84",
    vi.fn(),
    vi.fn(),
    vi.fn(),
  );
  const load = () =>
    listeners.get("sourcedata")!({
      sourceId: [...sources].at(-1),
      isSourceLoaded: true,
    });
  const reset = () => {
    filter.mockClear();
    paint.mockClear();
  };
  return { layer, status, load, layers, filter, paint, reset };
}

it("updates only changed paint values without walking large visibility lists again", () => {
  const { layer, status, load, paint, filter, reset } = fixture();
  const ownKeys = vi.fn(Reflect.ownKeys);
  const exceptions = new Proxy<Record<string, string>>(
    Object.fromEntries(
      Array.from({ length: 10000 }, (_, i) => [String(i), "hidden"]),
    ),
    { ownKeys },
  );
  const visibility = { all: true, exceptions };
  layer.update(status, "", false, visibility);
  load();
  expect(filter).toHaveBeenCalledTimes(2);
  expect(paint).toHaveBeenCalledTimes(6);
  expect(ownKeys).toHaveBeenCalledTimes(1);
  reset();
  layer.update(
    { ...status },
    "",
    false,
    visibility,
    false,
    defaultTrackAppearance(),
  );
  expect(paint).not.toHaveBeenCalled();
  layer.update(status, "selected", false, visibility);
  expect(paint).toHaveBeenCalledTimes(6);
  expect(filter).not.toHaveBeenCalled();
  expect(ownKeys).toHaveBeenCalledTimes(1);
  reset();
  const style = defaultTrackAppearance();
  style.current.color = "#ff0088";
  layer.update(status, "selected", false, visibility, false, style);
  expect(paint.mock.calls.map((call) => call[1])).toEqual([
    "line-color",
    "circle-color",
  ]);
  reset();
  layer.setScale(2, 3);
  expect(paint.mock.calls.map((call) => call[1])).toEqual([
    "line-width",
    "circle-radius",
  ]);
  expect(filter).not.toHaveBeenCalled();
  reset();
  layer.update(status, "selected", true, visibility);
  expect(paint.mock.calls.map((call) => call[1])).toEqual([
    "line-opacity",
    "circle-opacity",
  ]);
  expect(ownKeys).toHaveBeenCalledTimes(1);
});

it("updates tunnel, replacement and visibility filters and reapplies all properties on source replacement", () => {
  const { layer, status, load, layers, paint, filter, reset } = fixture();
  const visible = { all: false, exceptions: { a: "A" } };
  layer.update(status, "", false, visible);
  load();
  reset();
  const style = { ...defaultTrackAppearance(), showTunnels: false };
  layer.update(status, "", false, visible, false, style);
  expect(filter).toHaveBeenCalledTimes(2);
  layer.update(status, "", false, visible, false, style, "a");
  expect(filter).toHaveBeenCalledTimes(4);
  expect(JSON.stringify(filter.mock.calls.at(-1))).toContain(
    '"!=",["get","trackId"],"a"',
  );
  layer.update(
    status,
    "",
    false,
    { all: true, exceptions: {} },
    false,
    style,
    "a",
  );
  expect(filter).toHaveBeenCalledTimes(6);
  expect(paint).not.toHaveBeenCalled();
  const next = { ...status, version: "b".repeat(32) };
  layer.update(next, "", false, undefined, false, style);
  reset();
  load();
  expect(filter).toHaveBeenCalledTimes(2);
  expect(paint).toHaveBeenCalledTimes(6);
  reset();
  layers.clear();
  layer.update(next, "", false);
  load();
  expect(filter).toHaveBeenCalledTimes(2);
  expect(paint).toHaveBeenCalledTimes(6);
  layer.destroy();
});
