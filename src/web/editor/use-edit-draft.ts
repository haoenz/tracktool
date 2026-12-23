import { useReducer, useRef, useState } from "react";
import type { DrawLine, Presentation } from "../../shared/track-edit.js";
import type { DriftReview } from "./segments/drift-review.js";
import type { SplitJourney } from "./segments/split-journey-editor.js";
import { updateBreakpoints } from "./segments/breakpoints.js";

export function useEditDraft() {
  const [segmentId, setSegment] = useState(""),
    [mode, setMode] = useState(""),
    [start, setStart] = useState(0),
    [end, setEnd] = useState(0),
    [drawing, setDrawing] = useState<[number, number][]>([]),
    [after, setAfter] = useState<string | null>(null),
    [snapStart, setSnapStart] = useState<string>(),
    [snapEnd, setSnapEnd] = useState<string>(),
    [draftSettings, setSettings] = useState<Presentation>(),
    [settingsRef, setSettingsRef] = useState("");
  const [locatedAltitude, setLocatedAltitude] = useState<{
    segment_id: string;
    longitude: number;
    latitude: number;
  }>();
  const [sensitiveGaps, setSensitiveGaps] = useState(false);
  const [{ breakpoints, locatedBreak }, updateBreak] = useReducer(
    updateBreakpoints,
    { breakpoints: new Map() },
  );
  const [journeys, setJourneys] = useState<SplitJourney[]>([]);
  const [drawMethod, setDrawMethod] = useState("map");
  const [pendingDrawings, setPendingDrawings] = useState<
    { line: DrawLine; coordinates: [number, number][] }[]
  >([]);
  const [importKml, setImportKml] = useState("");
  const [importFile, setImportFile] = useState<{
    name: string;
    size: number;
  }>();
  const [importFailure, setImportFailure] = useState("");
  const [importDragging, setImportDragging] = useState(false);
  const rangeAnchor = useRef<number | undefined>(undefined);
  const importInput = useRef<HTMLInputElement>(null);
  const importDragDepth = useRef(0);
  const [review, setReview] = useState<DriftReview>();
  const pruneRanges = review
    ? review.ranges.filter((r) => review.selected.has(r.start))
    : end > start
      ? [{ start, end }]
      : [];
  const pruneCount = pruneRanges.reduce((n, r) => n + r.end - r.start, 0);
  const [tag, setTag] = useState<string>();
  const breaks = [...breakpoints].sort(([a], [b]) => a - b);
  function clearSelection() {
    updateBreak({ type: "reset" });
    setStart(0);
    setEnd(0);
    setReview(undefined);
    rangeAnchor.current = undefined;
  }
  function resetDrawing() {
    setDrawing([]);
    setImportKml("");
    setImportFile(undefined);
    setImportFailure("");
    setImportDragging(false);
    setSnapStart(undefined);
    setSnapEnd(undefined);
  }

  return {
    mode,
    setMode,
    segmentId,
    setSegment,
    start,
    setStart,
    end,
    setEnd,
    drawing,
    setDrawing,
    after,
    setAfter,
    snapStart,
    setSnapStart,
    snapEnd,
    setSnapEnd,
    draftSettings,
    setSettings,
    settingsRef,
    setSettingsRef,
    locatedAltitude,
    setLocatedAltitude,
    locatedBreak,
    sensitiveGaps,
    setSensitiveGaps,
    breakpoints,
    breaks,
    updateBreak,
    journeys,
    setJourneys,
    drawMethod,
    setDrawMethod,
    pendingDrawings,
    setPendingDrawings,
    importKml,
    setImportKml,
    importFile,
    setImportFile,
    importFailure,
    setImportFailure,
    importDragging,
    setImportDragging,
    rangeAnchor,
    importInput,
    importDragDepth,
    review,
    setReview,
    pruneRanges,
    pruneCount,
    tag,
    setTag,
    clearSelection,
    resetDrawing,
  };
}
export type EditDraft = ReturnType<typeof useEditDraft>;
