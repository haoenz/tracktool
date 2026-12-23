import { useEditorRead } from "./use-editor-read.js";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { nearestPoint } from "../../shared/edit-map.js";
import { GAP_DETECTION_THRESHOLDS } from "../../shared/track-edit.js";
import type { GapCandidate, PointRange } from "../../shared/track-edit.js";
import { api } from "../api/api.js";
import { editTracks } from "./track-editor-map.js";
import { useWorkspace } from "../app/workspace.js";
import type { EditorView } from "./editor-types.js";
import { reference } from "./edit-reference.js";
import type { EditDraft } from "./use-edit-draft.js";
import type { EditSession } from "./use-edit-session.js";

export function useEditInteraction(
  draft: EditDraft,
  session: EditSession,
  view: EditorView,
) {
  const {
    mode,
    segmentId,
    setSegment,
    setStart,
    setEnd,
    drawing,
    setDrawing,
    setSnapStart,
    setSnapEnd,
    setLocatedAltitude,
    sensitiveGaps,
    breakpoints,
    updateBreak,
    drawMethod,
    rangeAnchor,
    review,
    setReview,
    clearSelection,
  } = draft;
  const { entryId, busy, preview, showBefore, geometry, d, active } = session;
  const workspace = useWorkspace();
  function locateSegment(id: string) {
    const segment = geometry.data?.segments.find((s) => s.segment_id === id);
    if (segment)
      workspace.fit(editTracks({ segments: [segment], connections: [] }));
  }
  const pendingLocate = useRef(false);
  function locateTrack() {
    if (!geometry.data) {
      pendingLocate.current = true;
      return;
    }
    workspace.fit(editTracks(geometry.data));
  }
  useEffect(() => {
    if (!pendingLocate.current || !geometry.data) return;
    pendingLocate.current = false;
    workspace.fit(editTracks(geometry.data));
  }, [geometry.data, workspace.fit]);
  useEffect(() => {
    setLocatedAltitude(undefined);
  }, [preview?.preview_id]);
  useEffect(() => {
    updateBreak({ type: "locate" });
  }, [entryId, segmentId, mode, preview?.preview_id]);
  function locateAltitudePoint(point: {
    segment_id: string;
    longitude: number;
    latitude: number;
  }) {
    workspace.fit(
      editTracks({
        segments: [
          {
            segment_id: point.segment_id,
            coordinates: [[point.longitude, point.latitude]],
          },
        ],
        connections: [],
      }),
    );
  }
  function chooseSegment(id: string) {
    if (id === segmentId && review) return locateSegment(id);
    setSegment(id);
    clearSelection();
    locateSegment(id);
  }
  function locateRange(start: number, end: number) {
    const coordinates = geometry.data?.segments
      .find((s) => s.segment_id === segmentId)
      ?.coordinates.slice(start, end);
    if (coordinates?.length)
      workspace.fit(
        editTracks({
          segments: [{ segment_id: segmentId, coordinates }],
          connections: [],
        }),
      );
  }
  function pick(p: [number, number]) {
    if (
      (view !== "edit" && !(view === "display" && mode === "draw")) ||
      busy ||
      active ||
      !mode ||
      (mode === "prune" && review) ||
      (preview && !showBefore)
    )
      return;
    if (mode === "draw") {
      if (drawMethod !== "map") return;
      const endpoint = geometry.data?.segments
        .map((s) => ({
          id: s.segment_id,
          point: drawing.length ? s.coordinates[0] : s.coordinates.at(-1),
        }))
        .filter((s) => s.point)
        .map((s) => ({
          ...s,
          distance:
            Math.hypot(
              (s.point![0] - p[0]) * Math.cos((p[1] * Math.PI) / 180),
              s.point![1] - p[1],
            ) * 111320,
        }))
        .sort((a, b) => a.distance - b.distance)[0];
      if (!drawing.length)
        setSnapStart(
          endpoint && endpoint.distance <= 30 ? endpoint.id : undefined,
        );
      else
        setSnapEnd(
          endpoint && endpoint.distance <= 30 ? endpoint.id : undefined,
        );
      setDrawing((v) => [...v, p]);
      return;
    }
    const coords = geometry.data?.segments.find(
      (s) => s.segment_id === segmentId,
    )?.coordinates;
    if (!coords?.length) return;
    const best = nearestPoint(coords, p);
    if (mode === "split_segment" && best < coords.length - 1) {
      updateBreak({ type: "toggle", point: best });
    } else if (mode === "prune") {
      if (rangeAnchor.current === undefined) {
        rangeAnchor.current = best;
        setStart(best);
        setEnd(best);
      } else {
        setStart(Math.min(rangeAnchor.current, best));
        setEnd(Math.max(rangeAnchor.current, best) + 1);
        rangeAnchor.current = undefined;
      }
    }
  }
  const readDetection = useEditorRead(
    JSON.stringify([
      session.visible,
      view,
      entryId,
      d?.entry.generation,
      mode,
      segmentId,
      sensitiveGaps,
    ]),
  );
  async function detect() {
    if (!d) return;
    if (mode === "prune") clearSelection();
    const result = await readDetection((signal) =>
      api<{
        after_point_indices?: number[];
        candidates?: GapCandidate[];
        ranges?: PointRange[];
      }>(
        "/api/tracks/detect",
        {
          archive_id: d.archive_id,
          target: reference(d.entry),
          segment_id: segmentId,
          kind: mode === "prune" ? "drift" : "gaps",
          options:
            mode === "split_segment" && sensitiveGaps
              ? GAP_DETECTION_THRESHOLDS.sensitive
              : {},
        },
        signal,
      ),
    );
    if (!result) return;
    if (mode === "split_segment") {
      const added = [...new Set(result.after_point_indices ?? [])].filter(
        (point) => !breakpoints.has(point),
      );
      if (added.length) {
        updateBreak({
          type: "detect",
          points: added,
          candidates: result.candidates,
        });
      } else {
        toast.info("未发现新的断点，已保留原有选择。", {
          id: "no-new-breakpoints",
        });
      }
    } else if (result.ranges?.length) {
      setReview({
        ranges: result.ranges,
        selected: new Set(result.ranges.map((r) => r.start)),
      });
    } else {
      toast.info("未检测到候选漂移点。", { id: "no-drift-candidates" });
    }
  }

  const segmentOptions =
    d?.segments.map((s) => ({
      value: s.segment_id,
      label: `段 ${s.ordinal + 1} · ${s.point_count} 点`,
    })) ?? [];

  return {
    locateTrack,
    locateSegment,
    locateRange,
    locateAltitudePoint,
    chooseSegment,
    pick,
    detect,
    segmentOptions,
  };
}
export type EditInteraction = ReturnType<typeof useEditInteraction>;
