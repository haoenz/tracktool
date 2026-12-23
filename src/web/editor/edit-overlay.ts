import {
  partitionDrawGaps,
  previewAnnotations,
} from "../../shared/edit-map.js";
import type { PointRange } from "../../shared/track-edit.js";
import { distanceMeters } from "./edit-distance.js";
import type { EditorView } from "./editor-types.js";
import { drawBeforeColor, drawAfterColor } from "./drawing/colors.js";
import type { EditDraft } from "./use-edit-draft.js";
import type { EditSession } from "./use-edit-session.js";
export function editOverlay(
  draft: EditDraft,
  session: EditSession,
  view: EditorView,
  showTunnels: boolean,
) {
  const {
    mode,
    segmentId,

    drawing,
    after,
    snapStart,
    snapEnd,
    locatedAltitude,
    locatedBreak,
    breaks,
    pendingDrawings,
    review,
    pruneRanges,
  } = draft;
  const { preview, showBefore, geometry, resultGeometry, settings } = session;
  const drawSegmentColors =
    mode === "draw" && settings
      ? (() => {
          const at = after === null ? 0 : settings.order.indexOf(after) + 1;
          return Object.fromEntries(
            settings.order.map((id, i) => [
              id,
              i < at ? drawBeforeColor : drawAfterColor,
            ]),
          );
        })()
      : undefined;
  let mapData = preview ? resultGeometry.data : geometry.data;
  if (!preview && view === "display" && geometry.data && settings) {
    const byId = new Map(
      geometry.data.segments.map((segment) => [segment.segment_id, segment]),
    );
    const ignored = new Set(settings.ignored);
    const gaps = pendingDrawings.length
      ? partitionDrawGaps(
          settings,
          new Set(pendingDrawings.map(({ line }) => line.after_segment_id)),
        ).kept
      : settings.gaps;
    mapData = {
      segments: [
        ...settings.order
          .filter((id) => !ignored.has(id))
          .flatMap((id) => (byId.get(id) ? [byId.get(id)!] : [])),
        ...pendingDrawings.map(({ coordinates }) => ({
          segment_id: "ux-add",
          coordinates,
        })),
      ],
      connections: gaps.flatMap(({ from, to, reason }) => {
        const a = byId.get(from)?.coordinates.at(-1),
          b = byId.get(to)?.coordinates[0];
        return reason === "tunnel" &&
          !ignored.has(from) &&
          !ignored.has(to) &&
          a &&
          b
          ? [[a, b]]
          : [];
      }),
    };
  }
  if (mapData && !showTunnels) mapData = { ...mapData, connections: [] };
  const selectedGeometry = geometry.data?.segments.find(
    (s) => s.segment_id === segmentId,
  );
  const coords = selectedGeometry?.coordinates ?? [];
  const segmentTimes = selectedGeometry?.time_us;
  const breakRows = breaks
    .map(([point, { automatic, candidate, reason }]) => {
      const from = coords[point],
        to = coords[point + 1],
        start = segmentTimes?.[point],
        end = segmentTimes?.[point + 1];
      const coordinates: [[number, number], [number, number]] | undefined =
        from && to ? [from, to] : undefined;
      const timeRatio = candidate?.time_ratio ?? null;
      const distanceRatio = candidate?.distance_ratio ?? null;
      return {
        point,
        coordinates,
        automatic,
        reason,
        meters:
          candidate?.meters ??
          (from && to ? distanceMeters(from, to) : undefined),
        seconds:
          candidate?.seconds ??
          (start === undefined || end === undefined
            ? undefined
            : (end - start) / 1e6),
        timeRatio,
        distanceRatio,
        priority:
          timeRatio === null || distanceRatio === null
            ? 0
            : Math.min(timeRatio, distanceRatio),
      };
    })
    .sort(
      (a, b) =>
        Number(b.automatic) - Number(a.automatic) ||
        b.priority - a.priority ||
        a.point - b.point,
    );
  if (mapData && !preview && mode === "split_segment" && breakRows.length) {
    let start = 0;
    const pieces = [...breaks.map(([point]) => point + 1), coords.length].map(
      (end) => {
        const coordinates = coords.slice(start, end);
        start = end;
        return { segment_id: segmentId, coordinates };
      },
    );
    const tunnels =
      showTunnels && !settings?.ignored.includes(segmentId)
        ? breakRows.flatMap(({ reason, coordinates }) => {
            if (reason !== "tunnel" || !coordinates) return [];
            const [from, to] = coordinates;
            return from[0] === to[0] && from[1] === to[1] ? [] : [coordinates];
          })
        : [];
    mapData = {
      ...mapData,
      segments: mapData.segments.flatMap((s) =>
        s.segment_id === segmentId ? pieces : [s],
      ),
      connections: [...mapData.connections, ...tunnels],
    };
  }
  const visualDrawing = [...drawing];
  const snapA = geometry.data?.segments
      .find((s) => s.segment_id === snapStart)
      ?.coordinates.at(-1),
    snapB = geometry.data?.segments.find((s) => s.segment_id === snapEnd)
      ?.coordinates[0];
  if (visualDrawing.length && snapA) visualDrawing[0] = snapA;
  if (visualDrawing.length > 1 && snapB)
    visualDrawing[visualDrawing.length - 1] = snapB;
  const drawn =
    mapData && mode === "draw" && drawing.length && !preview
      ? {
          ...mapData,
          segments: [
            ...mapData.segments,
            { segment_id: "new-drawing", coordinates: visualDrawing },
          ],
        }
      : mapData;
  const locatedBreakLine =
    mode === "split_segment" && !preview && locatedBreak !== undefined
      ? breakRows.find(({ point }) => point === locatedBreak)?.coordinates
      : undefined;
  // Repeated fixes form a zero-length line, so draw them as a single point.
  function driftCoordinates(range: PointRange) {
    const points = coords.slice(range.start, range.end);
    const first = points[0];
    return first && points.every(([x, y]) => x === first[0] && y === first[1])
      ? [first]
      : points;
  }
  const focusedDrift =
    mode === "prune" && !preview && review?.located
      ? driftCoordinates(review.located)
      : [];
  const marked =
    !preview && mode === "prune"
      ? pruneRanges
          .map((r) => ({
            segment_id: "ux-delete",
            coordinates: driftCoordinates(r),
          }))
          .filter((s) => s.coordinates.length)
      : !preview && mode === "split_segment"
        ? breakRows.flatMap(({ coordinates }) =>
            coordinates
              ? [{ segment_id: "ux-break", coordinates: [coordinates[0]] }]
              : [],
          )
        : [];
  const displayed = drawn && {
    ...drawn,
    segments: [
      ...drawn.segments,
      ...marked,
      ...(!preview && ["split_segment", "prune"].includes(mode) && coords.length
        ? [
            { segment_id: "ux-add", coordinates: [coords[0]!] },
            { segment_id: "ux-break", coordinates: [coords.at(-1)!] },
          ]
        : []),
      ...(preview && !showBefore
        ? previewAnnotations(geometry.data, preview, mapData)
        : []),
      ...(focusedDrift.length
        ? [{ segment_id: "ux-drift-focus", coordinates: focusedDrift }]
        : []),
      ...(locatedBreakLine
        ? [
            {
              segment_id: "ux-located",
              coordinates: locatedBreakLine,
            },
          ]
        : []),
      ...(mode === "fill_altitude" && preview && locatedAltitude
        ? [
            {
              segment_id: "ux-located",
              coordinates: [
                [locatedAltitude.longitude, locatedAltitude.latitude] as [
                  number,
                  number,
                ],
              ],
            },
          ]
        : []),
    ],
  };
  return {
    displayed,
    drawSegmentColors,
    breakRows,
    selectedGeometry,
    visualDrawing,
  };
}
export type EditOverlay = ReturnType<typeof editOverlay>;
