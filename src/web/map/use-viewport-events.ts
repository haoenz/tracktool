import { useCallback, useEffect, useRef } from "react";
import type { MapState } from "../../shared/map-state.js";
import type { SelectedTrack } from "../../shared/map.js";
import type { Viewport } from "./map-viewport.js";
import type { OverviewHit } from "../overview/overview-layer.js";
import { rememberCamera, rememberedCamera } from "../overview/overview.js";
import { message } from "../lib/error-message.js";
import type { RefObject } from "react";
import type { MapDisplay } from "./use-map-display.js";
import type { PanelNavigation } from "./use-panel-navigation.js";
import type { LibraryFilters } from "../library/use-library-filters.js";
import type { MapArchive } from "./use-map-archive.js";
import type { Overview, PrintSession, MapError } from "./map-types.js";
export function useViewportEvents({
  viewport,
  starting,
  overview,
  display,
  nav,
  filters,
  archive,
  print,
  setError,
}: {
  viewport: RefObject<Viewport | null>;
  starting: boolean;
  overview: Overview;
  display: MapDisplay;
  nav: PanelNavigation;
  filters: LibraryFilters;
  archive: MapArchive;
  print: PrintSession;
  setError: MapError;
}) {
  const { initialArchive, busy } = archive;
  const {
    editMap,
    editing,
    uploadDetail,
    navigate,
    setDetailOpen,
    setDetailAction,
    setMenuExpanded,
    setLibraryList,
    setArchiveAction,
    setSheet,
    openPanel,
    setEditing,
    printMode,
    setParams,
  } = nav;
  const { setFilterDraft, setMapScope, dates } = filters;
  const { stateRef, setState } = display;
  const fitted = useRef(!!rememberedCamera(initialArchive));
  useEffect(() => {
    if (
      !starting &&
      !fitted.current &&
      overview.query.data?.bounds &&
      overview.query.data.version &&
      !printMode
    ) {
      fitted.current = true;
      viewport.current?.fitOverview(overview.query.data.bounds);
    }
  }, [starting, overview.query.data, printMode]);
  const fitTracks = (selected: SelectedTrack[]) => {
    try {
      viewport.current?.fit(selected);
    } catch (error) {
      setError(message(error));
    }
  };
  function clearSelection() {
    // Editing owns map clicks and Escape; never discard its draft implicitly.
    if (editing || editMap || busy) return;
    if (uploadDetail) void navigate(-1);
    overview.setId("");
    setDetailOpen(false);
    setDetailAction(undefined);
  }
  // Map events fire after this render. Keep stable wrappers so MapViewport can
  // bail out of panel-driven re-renders while still seeing the latest state.
  const viewportHandlers = useRef<{
    pick: (hits: OverviewHit[]) => void;
    camera: (camera: MapState["camera"]) => void;
    error: (error: string) => void;
  }>({
    pick: () => {},
    camera: () => {},
    error: () => {},
  });
  viewportHandlers.current.pick = (hits) => {
    if (editMap || editing || busy) return;
    if (!hits.length) {
      clearSelection();
      return;
    }
    setFilterDraft(undefined);
    if (hits.length > 1)
      setMapScope({
        search: "",
        kind: [],
        dates: { from: "", to: "", sort: dates.sort },
        candidates: hits.map((hit) => hit.id),
        offset: 0,
      });
    overview.setId(hits.length === 1 ? hits[0]!.id : "");
    setDetailOpen(hits.length === 1);
    setMenuExpanded(true);
    setLibraryList(true);
    setArchiveAction(undefined);
    setSheet("half");
    openPanel("library");
    setEditing(false);
  };
  viewportHandlers.current.camera = (camera) => {
    const previous = stateRef.current.camera;
    if (
      previous.zoom === camera.zoom &&
      previous.center[0] === camera.center[0] &&
      previous.center[1] === camera.center[1]
    )
      return;
    // Initial layout may constrain the camera before overview bounds arrive.
    // Only later camera changes should cancel the first automatic fit.
    if (!starting) fitted.current = true;
    // A reload immediately after moveend must restore the finished gesture.
    rememberCamera(initialArchive, camera);
    setState((prev) => ({ ...prev, camera }));
  };
  viewportHandlers.current.error = (error) => {
    overview.setTileError(error);
    if (error) void overview.query.refetch();
  };
  const handleOverviewPick = useCallback(
    (hits: OverviewHit[]) => viewportHandlers.current.pick(hits),
    [],
  );
  const handleCamera = useCallback(
    (camera: MapState["camera"], moved: boolean) => {
      if (print.inRange) print.onCamera(camera, moved);
      else if (!printMode) viewportHandlers.current.camera(camera);
    },
    [print.inRange, print.onCamera, printMode],
  );
  const handleOverviewError = useCallback(
    (error: string) => viewportHandlers.current.error(error),
    [],
  );
  const handleSample = useCallback(
    (sample?: import("../../shared/track-analysis.js").AnalysisSample) =>
      viewport.current?.setAnalysisSample(sample),
    [],
  );
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (
        event.defaultPrevented ||
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]',
        )
      )
        return;
      if (printMode) setParams({ panel: "none" });
      else clearSelection();
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  });
  return {
    fitTracks,
    handleCamera,
    handleOverviewPick,
    handleOverviewError,
    handleSample,
  };
}
