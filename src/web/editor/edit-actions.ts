import type { PublicConfig } from "../../shared/contracts.js";
import { samePresentation } from "../../shared/presentation-equality.js";
import type { DrawLine } from "../../shared/track-edit.js";
import { journeyName } from "./segments/split-journey-editor.js";
import type { EditDraft } from "./use-edit-draft.js";
import type { EditSession } from "./use-edit-session.js";

export function createEditActions(draft: EditDraft, session: EditSession) {
  const {
    mode,
    segmentId,
    start,
    end,
    drawing,
    after,
    snapStart,
    snapEnd,
    setSettings,
    breakpoints,
    breaks,
    journeys,
    setJourneys,
    drawMethod,
    pendingDrawings,
    importKml,
    importFile,
    rangeAnchor,
    review,
    pruneRanges,
    tag,
    setTag,
    clearSelection,
    resetDrawing,
  } = draft;
  const {
    error,
    setError,
    busy,
    preview,
    setPreview,
    taskLink,
    config,
    tagData,
    geometry,
    task,
    d,
    active,
    settings,
    currentTag,
    make,
  } = session;
  const currentDirty =
    (!!tag && tag !== tagData.data?.tag) ||
    (mode === "split_journey" &&
      !!d &&
      !!journeys[0] &&
      (journeys.length > 1 ||
        !!journeys[0].tag ||
        journeyName(journeys[0]) !==
          d.entry.path
            .split("/")
            .at(-1)!
            .replace(/\.kml$/i, "-行程1"))) ||
    !!preview ||
    !!drawing.length ||
    breakpoints.size > 0 ||
    end > start ||
    !!review ||
    (!!settings && !!d && !samePresentation(settings, d.settings));
  const draftDirty = currentDirty || pendingDrawings.length > 0;
  const journeySegments = journeys.map(
    (journey, index) =>
      settings?.order.slice(
        settings.order.indexOf(journey.startSegmentId),
        journeys[index + 1]
          ? settings.order.indexOf(journeys[index + 1]!.startSegmentId)
          : undefined,
      ) ?? [],
  );
  const assign = Object.fromEntries(
    journeySegments.flatMap((ids, index) => ids.map((id) => [id, index])),
  );
  const splitError =
    (settings?.order.length ?? 0) < 2
      ? "请先断开轨迹，再拆分行程。"
      : journeys.length < 2
        ? "请在相邻片段之间设置至少一处分界。"
        : journeys.some(
              (j) =>
                !j.path
                  .split("/")
                  .at(-1)
                  ?.replace(/\.kml$/i, "")
                  .trim(),
            )
          ? "请为每条行程填写名称。"
          : new Set(journeys.map((j) => j.path)).size !== journeys.length
            ? "行程名称不能重复。"
            : journeys.some((_, i) => !Object.values(assign).includes(i))
              ? "请给每条行程分配至少一个片段。"
              : journeys.some((j) => !j.tag)
                ? "请为每条行程选择活动标签。"
                : settings?.order.some(
                      (id) =>
                        assign[id] === undefined ||
                        assign[id]! >= journeys.length,
                    )
                  ? "还有片段未分配。"
                  : "";
  const missingAltitude =
    mode === "fill_altitude"
      ? geometry.data?.missing_altitude_points
      : undefined;
  const hasMissingAltitude =
    missingAltitude === undefined || missingAltitude > 0;
  const fillAltitudeFailure =
    mode === "fill_altitude" && !preview && (!!error || !!task.data?.error);
  const canSave =
    !!d &&
    d.entry.state === "active" &&
    d.manifest_status === "ready" &&
    (mode === "split_segment"
      ? breaks.length > 0
      : mode === "prune"
        ? pruneRanges.length > 0 && rangeAnchor.current === undefined
        : mode === "draw"
          ? drawing.length >= 2 && (drawMethod === "map" || !!importKml)
          : mode === "set_tag"
            ? !!tagData.data && !!tag && tag !== currentTag
            : mode === "split_journey"
              ? !splitError
              : mode === "fill_altitude"
                ? hasMissingAltitude
                : true);
  const checkingImport = busy && !!importFile && !importKml;
  const importLocked = busy || active || !!preview;
  function tagCategory(value: string): "Default" | "Train" | "Flight" {
    return (
      (["Default", "Train", "Flight"] as const).find((category) =>
        (
          config.data?.config[
            ("track_tag." + category) as keyof PublicConfig
          ] as string[] | undefined
        )?.includes(value),
      ) ?? "Default"
    );
  }
  function journeyPath(
    name: string,
    category: "Default" | "Train" | "Flight" | null,
  ) {
    const folders = d?.entry.path.split("/").slice(1, -1) ?? [];
    return `${[category ?? "Default", ...folders].join("/")}/${name.replace(/[\\/]/g, "-").replace(/\.kml$/i, "")}.kml`;
  }
  function resetDraft() {
    clearSelection();
    resetDrawing();
    setTag(undefined);
    setPreview(undefined);
    taskLink(null);
    setError("");
    if (d) {
      setSettings(structuredClone(d.settings));
      setJourneys([
        {
          startSegmentId: d.settings.order[0] ?? "",
          path: journeyPath(
            `${d.entry.path
              .split("/")
              .at(-1)!
              .replace(/\.kml$/i, "")}-行程1`,
            d.entry.category,
          ),
          category: d.entry.category,
        },
      ]);
    }
  }
  function currentDrawing(): DrawLine {
    return {
      after_segment_id: after,
      coordinates: drawing,
      ...(drawMethod === "import" ? { import_kml: importKml } : {}),
      ...(snapStart
        ? { snap_start: { segment_id: snapStart, endpoint: "end" } }
        : {}),
      ...(snapEnd
        ? { snap_end: { segment_id: snapEnd, endpoint: "start" } }
        : {}),
    };
  }
  function saveDrawings(current?: DrawLine) {
    const lines = pendingDrawings.map(({ line }) => line);
    if (current) lines.push(current);
    const [first, ...rest] = lines;
    return make({
      kind: "draw",
      ...first!,
      ...(rest.length ? { additional_lines: rest } : {}),
    });
  }
  async function prepare() {
    if (!d || !settings) return;
    if (mode === "presentation")
      return make({ kind: "presentation", settings });
    if (mode === "split_segment") {
      const gap_annotations = breaks.flatMap(([point, { reason }]) =>
        reason ? [{ after_point_index: point, reason }] : [],
      );
      return make({
        kind: "split_segment",
        segment_id: segmentId,
        after_point_indices: breaks.map(([point]) => point),
        ...(gap_annotations.length ? { gap_annotations } : {}),
      });
    }
    if (mode === "prune")
      return make({
        kind: "prune",
        segment_id: segmentId,
        ranges: pruneRanges,
      });
    if (mode === "draw") return saveDrawings(currentDrawing());
    if (mode === "fill_altitude") return make({ kind: "fill_altitude" });
    if (mode === "set_tag") {
      if (!tag) throw new Error("请选择活动标签");
      return make({ kind: "set_tag", tag });
    }
    if (mode === "split_journey" && journeys.length > 1)
      return make({
        kind: "split_journey",
        outputs: journeys.map((j, i) => ({
          category: j.category,
          tag: j.tag,
          path: journeyPath(
            `${j.path
              .split("/")
              .at(-1)!
              .replace(/\.kml$/i, "")} ${j.tag ?? ""}`.trim(),
            j.category,
          ),
          segment_ids: settings.order.filter((id) => assign[id] === i),
        })),
      });
  }

  return {
    assign,
    splitError,
    missingAltitude,
    fillAltitudeFailure,
    canSave,
    currentDirty,
    draftDirty,
    checkingImport,
    importLocked,
    tagCategory,
    journeyPath,
    resetDraft,
    currentDrawing,
    saveDrawings,
    prepare,
  };
}
export type EditActions = ReturnType<typeof createEditActions>;
