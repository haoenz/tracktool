import { useViewportEvents } from "./use-viewport-events.js";
import { TrackStyleSettings } from "../settings/track-style-settings.js";
import { useQuery } from "@tanstack/react-query";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import type { SelectedTrack } from "../../shared/map.js";
import { api } from "../api/api.js";
import { BasemapPicker } from "../settings/basemap-picker.js";
import { Alert } from "../components/controls/alert.js";
import { Button } from "../components/controls/button.js";
import { PanelLoading } from "../components/panel-loading.js";
import { SheetPanel } from "../components/sheet-handle.js";
import { StartupScreen } from "../components/startup-screen.js";
import { MapContentSettings } from "../settings/map-content-settings.js";
import { MapViewport, type Viewport } from "./map-viewport.js";
import "./map.css";
import { useOverview } from "../overview/overview.js";
import { usePrintSession } from "../print/print-session.js";
import Settings from "../settings/settings.js";
import type { AnalysisOverlay } from "../analysis/track-insights.js";
import { WorkspaceContext } from "../app/workspace.js";
import type { Bootstrap } from "./map-types.js";

import { useLibraryFilters } from "../library/use-library-filters.js";
import { usePanelNavigation } from "./use-panel-navigation.js";
import { useMapDisplay } from "./use-map-display.js";
import { useMapArchive } from "./use-map-archive.js";
import { useLibrarySelection } from "../library/use-library-selection.js";
import { usePanelScroll } from "./use-panel-scroll.js";
import { ArchiveAction } from "./archive-action.js";
import { MapHeader } from "./map-header.js";
import { WorkspaceHeading } from "./workspace-heading.js";
import { ExportWorkspace } from "./export-workspace.js";
import { LibraryWorkspace } from "./library-workspace.js";
import { DetailWorkspace } from "./detail-workspace.js";
import { FilterDialog } from "../library/filter-dialog.js";
import { MapFeedback } from "./map-feedback.js";
const emptyTracks: SelectedTrack[] = [];
export default function MapPage() {
  const [params] = useSearchParams();
  const bootstrap = useQuery({
    queryKey: ["map-bootstrap"],
    // Bootstrap resources own the renderer lifetime; refresh them on page reload.
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) =>
      api<Bootstrap>("/api/bootstrap", undefined, signal),
  });
  if (bootstrap.isError)
    return (
      <div role="alert">
        <Alert
          type="error"
          title="地图资源加载失败"
          description={bootstrap.error?.message}
        />
        <Button
          onClick={() => {
            void bootstrap.refetch();
          }}
        >
          重试
        </Button>
        <Link to="/map?panel=settings">设置</Link>
        {params.get("panel") === "settings" && (
          <Suspense fallback={<PanelLoading />}>
            <Settings />
          </Suspense>
        )}
      </div>
    );
  if (!bootstrap.data) return <StartupScreen />;
  return <Editor initial={bootstrap.data} />;
}
function Editor({ initial }: { initial: Bootstrap }) {
  const [starting, setStarting] = useState(true);
  const finishStartup = useCallback(() => setStarting(false), []);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [exportPreview, setExportPreview] = useState<SelectedTrack[]>();
  const [analysisOverlay, setAnalysisOverlay] = useState<AnalysisOverlay>();
  const viewport = useRef<Viewport>(null);
  const { initialArchive } = initial;
  const filters = useLibraryFilters(initialArchive);
  const nav = usePanelNavigation(initialArchive, filters.resetFilters);
  const display = useMapDisplay(
    initial,
    nav.panel,
    viewport,
    setError,
    setNotice,
  );
  const archive = useMapArchive(initialArchive, setError, setNotice);
  const {
    panel,
    setParams,

    mountedAction,
    archiveAction,

    uploadTrigger,
    detailOpen,
    setDetailOpen,
    sheet,
    setSheet,
    editing,
    setEditing,
    setEditorStatus,
    editMap,
    setEditMap,
    finishEditing,
    setLibraryList,

    exportSelection,
    adjustingPrintSelection,
    printMode,
    printVisibility,
    openPanel,
  } = nav;
  const { setImportedScope } = filters;
  const { catalog, busy } = archive;
  const {
    state,

    config,
    crs,
    change,
    displaySaveState,
    setDisplayRetry,
    switchBase,
  } = display;
  const overview = useOverview(
    display.crs,
    filters.browseFilter,
    filters.browseKind,
    true,
    filters.browseDates,
    filters.mapScope,
    archive.catalog,
  );
  const print = usePrintSession({
    active: printMode,
    adjustingSelection: adjustingPrintSelection,
    state,
    catalog,
    overview: overview.query.data,
    viewport,
    selection: exportSelection,
  });
  const scroll = usePanelScroll(nav, filters, overview, print);
  const selection = useLibrarySelection(
    initialArchive,
    overview,
    filters,
    scroll.listVisible,
    setError,
    setNotice,
  );
  const { controls, scrollPositions, scrollKey, listScrollKey, listVisible } =
    scroll;
  const { browseVisibility, selectedVisible } = selection;
  const liveTracks = useMemo(
    () =>
      !printMode && !editMap && selectedVisible && overview.replacement
        ? [overview.replacement]
        : emptyTracks,
    [printMode, editMap, selectedVisible, overview.replacement],
  );
  useEffect(() => {
    if (!notice) return;
    toast.success(notice, { id: "workspace-notice", duration: 4000 });
    setNotice("");
  }, [notice]);
  const overviewError =
    overview.tileError ||
    overview.query.error?.message ||
    overview.query.data?.error ||
    "";
  const listLoading = overview.list.isPending && !overviewError;
  const {
    fitTracks,
    handleCamera,
    handleOverviewPick,
    handleOverviewError,
    handleSample,
  } = useViewportEvents({
    viewport,
    starting,
    overview,
    display,
    nav,
    filters,
    archive,
    print,
    setError,
  });
  return (
    <WorkspaceContext.Provider
      value={{
        showTunnels: state.style.tracks.showTunnels,
        archive: catalog?.archive ?? initial.initialArchive,
        editorStatus: setEditorStatus,
        editMap: setEditMap,
        fit: fitTracks,
        open: openPanel,
        showTracks: (ids) => {
          openPanel("library", "imported");
          setImportedScope(ids);
          overview.setCandidates(ids);
          overview.setId("");
          setLibraryList(true);
        },
        showTrack: (id) => {
          if (archiveAction === "archive:push") {
            uploadTrigger.current =
              document.activeElement instanceof HTMLElement
                ? document.activeElement
                : null;
            setParams({ panel: "library", return: "upload" });
          } else {
            openPanel("library", "imported");
            overview.setCandidates([]);
          }
          overview.setId(id);
          setDetailOpen(true);
          setEditing(false);
        },
        refresh: (path, options) =>
          archive.refreshCatalog(overview.changed, path, options),
      }}
    >
      <div
        className="map-app"
        data-sheet={sheet}
        inert={starting}
        aria-hidden={starting || undefined}
      >
        <MapHeader nav={nav} filters={filters} overview={overview} />
        <div className="map-content">
          <SheetPanel
            id="map-panel"
            panel={controls}
            activePanel={panel ? `${panel}:${archiveAction ?? ""}` : undefined}
            value={sheet}
            onChange={setSheet}
            beforeClose={finishEditing}
            onClose={() => {
              const trigger = document.querySelector<HTMLElement>(
                '#map-tools button[aria-expanded="true"]',
              );
              const menu = document.querySelector<HTMLElement>(".app-icon");
              (trigger?.offsetParent ? trigger : menu)?.focus({
                preventScroll: true,
              });
              setParams({ panel: "none" });
            }}
            onScroll={(e) => {
              if (
                e.currentTarget.offsetParent &&
                (!listVisible || !listLoading)
              )
                scrollPositions.current.set(
                  scrollKey,
                  e.currentTarget.scrollTop,
                );
            }}
            className={`map-controls${panel === "library" && overview.id && detailOpen && !editing && !archiveAction ? " track-detail-panel" : ""}${listVisible ? " track-list-panel" : ""}`}
            hidden={!panel}
            aria-label="地图控制面板"
          >
            <WorkspaceHeading
              nav={nav}
              overview={overview}
              listVisible={listVisible}
            />
            {panel === "export" && (
              <ExportWorkspace
                nav={nav}
                filters={filters}
                selection={selection}
                archive={archive}
                overview={overview}
                print={print}
                overviewError={overviewError}
                setExportPreview={setExportPreview}
              />
            )}
            <LibraryWorkspace
              nav={nav}
              filters={filters}
              selection={selection}
              archive={archive}
              overview={overview}
              listScrollKey={listScrollKey}
              listLoading={listLoading}
            />
            {panel === "settings" && (
              <section>
                <Settings
                  tracks={<TrackStyleSettings state={state} change={change} />}
                  status={
                    displaySaveState === "error" && (
                      <p className="settings-error" role="alert">
                        显示样式保存失败
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setDisplayRetry((n) => n + 1)}
                        >
                          重试保存
                        </Button>
                      </p>
                    )
                  }
                >
                  <BasemapPicker
                    config={config}
                    crs={crs}
                    value={state.style.basemap}
                    onPick={(id) => void switchBase(id)}
                  />
                  <MapContentSettings
                    state={state}
                    config={config}
                    change={change}
                    notify={setNotice}
                  />
                </Settings>
              </section>
            )}
            {overview.id && (
              <DetailWorkspace
                nav={nav}
                selection={selection}
                overview={overview}
                initialArchive={initialArchive}
                setAnalysisOverlay={setAnalysisOverlay}
                handleSample={handleSample}
                fitTracks={fitTracks}
              />
            )}{" "}
            <section
              hidden={!archiveAction || panel !== "library"}
              aria-label="轨迹库操作"
            >
              {mountedAction && (
                <Suspense fallback={<PanelLoading />}>
                  <ArchiveAction
                    key={mountedAction}
                    fixedOperation={mountedAction}
                  />
                </Suspense>
              )}
            </section>
          </SheetPanel>
          <MapViewport
            ref={viewport}
            geolocation={!printMode}
            state={print.inRange ? print.rangeState : state}
            config={config}
            tracks={
              printMode
                ? emptyTracks
                : (exportPreview ?? editMap?.tracks ?? liveTracks)
            }
            overviewReplacement={liveTracks.length ? overview.id : undefined}
            overview={overview.query.data}
            overviewSelected={printMode ? "" : overview.id}
            overviewVisibility={printMode ? printVisibility : browseVisibility}
            hideOverview={!printMode && (!!editMap || !!exportPreview)}
            analysisOverlay={
              panel === "library" &&
              detailOpen &&
              !editing &&
              !archiveAction &&
              !editMap &&
              analysisOverlay?.key ===
                (overview.selected
                  ? overview.selected.id + overview.selected.sha256
                  : "")
                ? analysisOverlay
                : undefined
            }
            print={print.inRange}
            onPrintMoveStart={print.markManual}
            cameraLocked={
              busy || (printMode && (!print.inRange || !!print.phase))
            }
            highlightSegment={printMode ? undefined : editMap?.segment}
            onPointPick={printMode ? undefined : editMap?.pick}
            onOverviewPick={
              printMode || exportPreview ? undefined : handleOverviewPick
            }
            onOverviewLoading={overview.setLoading}
            onOverviewVersion={overview.published}
            onOverviewError={handleOverviewError}
            onCamera={handleCamera}
            onError={setError}
            onInitialized={finishStartup}
          />
        </div>
        <FilterDialog filters={filters} overview={overview} catalog={catalog} />
        <MapFeedback
          archive={archive}
          display={display}
          overview={overview}
          print={print}
          overviewError={overviewError}
          starting={starting}
          error={error}
          setError={setError}
          viewport={viewport}
        />
      </div>
      {starting && <StartupScreen />}
    </WorkspaceContext.Provider>
  );
}
