import { expect, it } from "vitest";
import {
  displayCoordinate,
  displayGeometry,
} from "../../src/drawing/coordinates.js";
import type { Position, TrackGeoJSON } from "../../src/shared/map.js";
import { overviewFeatures } from "../../src/shared/overview-geometry.js";
import { MAP_CATALOG } from "../../src/shared/map-catalog.js";

const crs = MAP_CATALOG.presets["google-satellite"].crs;
const jeju: Position = [126.5312, 33.4996];
const fukuoka: Position = [130.4017, 33.5902];
const beijing: Position = [116.404, 39.915];
const shifted: Position = [116.41024449916938, 39.91640428150164];

it.each<[string, Position]>([
  ["Jeju", jeju],
  ["Fukuoka", fukuoka],
  ["Seoul", [126.978, 37.5665]],
  ["Hanoi", [105.8342, 21.0278]],
  ["Mongolia", [106.917, 47.92]],
  ["Vladivostok", [131.885, 43.115]],
  ["Hong Kong", [114.1694, 22.3193]],
  ["Macau", [113.5439, 22.1987]],
  ["Taipei", [121.5654, 25.033]],
  ["wrapped Jeju", [jeju[0] - 360, jeju[1]]],
  ["date line", [180.01, 35]],
])("leaves %s unchanged in both directions on Google satellite", (_, point) => {
  expect(displayCoordinate(point, crs)).toEqual(point);
  expect(displayCoordinate(point, crs, true)).toEqual(point);
});

it.each<[string, Position]>([
  ["Beijing", beijing],
  ["Hainan", [109.5119, 18.2528]],
  ["Shenzhen", [114.0579, 22.5431]],
  ["Zhoushan", [122.207, 29.985]],
  ["Kashgar", [75.99, 39.47]],
  ["Harbin", [126.63, 45.75]],
  ["wrapped Beijing", [beijing[0] + 360, beijing[1]]],
])("shifts %s only on GCJ-02 and round-trips the camera", (_, point) => {
  expect(displayCoordinate(point, "wgs84")).toEqual(point);
  const projected = displayCoordinate(point, crs);
  expect(Math.abs(projected[0] - point[0])).toBeGreaterThan(0.0001);
  const restored = displayCoordinate(projected, crs, true);
  expect(restored[0]).toBeCloseTo(point[0], 5);
  expect(restored[1]).toBeCloseTo(point[1], 5);
});

it("projects a mixed route point by point in detail and overview without changing its source", () => {
  const route: Position[] = [[...beijing], [...jeju], [...fukuoka]];
  const collection: TrackGeoJSON = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: {},
        geometry: { type: "MultiLineString", coordinates: [route] },
      },
    ],
  };
  const expected = [shifted, jeju, fukuoka].map(([x, y]) => [
    expect.closeTo(x, 9),
    expect.closeTo(y, 9),
  ]);
  expect(
    displayGeometry(collection, crs).features[0]!.geometry.coordinates,
  ).toEqual([expected]);
  expect(
    overviewFeatures("flight", [route], crs)[0]!.geometry.coordinates,
  ).toEqual(expected);
  expect(route).toEqual([beijing, jeju, fukuoka]);
});
