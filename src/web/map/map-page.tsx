import { preferences } from "../cache/cache-options.js";
import { PrepareExport } from "../export/prepare-export.js";
import { TrackStyleSettings } from "../settings/track-style-settings.js";
import type { ArchiveAction as ArchiveActionKind } from "../work/work-page.js";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  FileOutput,
  List,
  Settings as SettingsIcon,
  Upload,
} from "lucide-react";
import "maplibre-gl/dist/maplibre-gl.css";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Link,
  useBlocker,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import { toast } from "sonner";
import { canvasCrs, reconcileOverlays } from "../../drawing/layers.js";
import type { MapState } from "../../shared/map-state.js";
import type {
  CatalogSummary,
  MapConfig,
  SelectedTrack,
} from "../../shared/map.js";
import type { OverviewEntry, OverviewStatus } from "../../shared/overview.js";
import type { HistoryEvent } from "../../shared/track-edit.js";
import { operationLabel, type Operation } from "../../shared/work.js";
import { api, request } from "../api/api.js";
import appIcon from "../app-icon.svg";
import { basemapLabel } from "../settings/basemap-catalog.js";
import { BasemapPicker } from "../settings/basemap-picker.js";
import { Alert } from "../components/controls/alert.js";
import { Button } from "../components/controls/button.js";
import { Input } from "../components/ui/input.js";
import { Modal } from "../components/controls/modal.js";
import { Select } from "../components/controls/select.js";
import { PanelHeader } from "../components/panel-header.js";
import { PanelLoading } from "../components/panel-loading.js";
import {
  LoadingFeedback,
  LoadingPlaceholder,
} from "../components/loading-feedback.js";
import { SheetPanel } from "../components/sheet-handle.js";
import { StartupScreen } from "../components/startup-screen.js";
import { DeleteTrackDialog } from "../detail/delete-track-dialog.js";
import { DetailPanel } from "../detail/detail-panel.js";
import { downloadBlob } from "../lib/download.js";
import { LibraryList } from "../library/library-list.js";
import { MapContentSettings } from "../settings/map-content-settings.js";
import { MapViewport, type Viewport } from "./map-viewport.js";
import "./map.css";
import type {
  OverviewHit,
  OverviewVisibility,
} from "../overview/overview-layer.js";
import {
  rememberCamera,
  rememberedCamera,
  useOverview,
  type OverviewListScope,
} from "../overview/overview.js";
import { PrintPanel } from "../print/print-panel.js";
import { usePrintSession } from "../print/print-session.js";
import { useSessionState } from "../app/session-state.js";
import Settings from "../settings/settings.js";
import { useTheme } from "../app/theme.js";
import { TrackDetailLinks } from "../detail/track-detail-links.js";
import { TrackDetailToolbar } from "../detail/track-detail-toolbar.js";
import type { AnalysisOverlay } from "../analysis/track-insights.js";
import { useEntryVisibility } from "../library/visibility-preference.js";
import {
  WorkspaceContext,
  type EditMap,
  type EditorStatus,
  type Panel,
} from "../app/workspace.js";
const TrackEditor = lazy(() => import("../editor/track-editor.js"));
const ArchiveAction = lazy(() =>
  import("../work/work-page.js").then((m) => ({ default: m.ArchiveWorkPage })),
);
const panels: Record<Panel, string> = {
  library: "轨迹库",
  export: "导出",
  settings: "设置",
};
const emptyTracks: SelectedTrack[] = [];
const emptyEntries: OverviewEntry[] = [];
type Bootstrap = {
  config: MapConfig;
  state: MapState;
  initialArchive: string;
};
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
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
  const { appearance } = useTheme();
  const [libraryVisibility, setLibraryVisibility] = useEntryVisibility(
    `tracktool:${initial.initialArchive}:visibility`,
  );
  const [mapState, setMapState] = useState<MapState>(() => ({
    ...initial.state,
    style: { ...initial.state.style, appearance },
    camera: rememberedCamera(initial.initialArchive) ?? initial.state.camera,
  }));
  const [catalog, setCatalog] = useState<CatalogSummary>();
  const [browseFilter, setBrowseFilter] = useSessionState(
    `tracktool:${initial.initialArchive}:search`,
    "",
  );
  const [savedBrowseKind, setBrowseKind] = useSessionState<string | string[]>(
    `tracktool:${initial.initialArchive}:kind`,
    [],
  );
  const [batchMode, setBatchMode] = useState(false);
  const [browseBatch, setBrowseBatch] = useSessionState<Record<string, string>>(
    `tracktool:${initial.initialArchive}:batch`,
    {},
  );
  const [sheet, setSheet] = useState("half");
  const [editing, setEditing] = useState(false);
  const [editorHeader, setEditorHeader] = useState<{
    title: string;
    backLabel: string;
    onBack: () => void;
  }>();
  const [showDetail, setDetailOpen] = useState(true);
  const [error, setError] = useState("");
  const [catalogError, setCatalogError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [switching, setSwitching] = useState("");
  const [basemapError, setBasemapError] = useState("");
  const [displaySaveState, setDisplaySaveState] = useState<
    "" | "saving" | "saved" | "error"
  >("");
  const [baseRetry, setBaseRetry] = useState<{
    id: string;
    style?: MapState["style"];
  }>();
  const [displayRetry, setDisplayRetry] = useState(0);
  const [browseDates, setBrowseDates] = useSessionState(
    `tracktool:${initial.initialArchive}:dates`,
    {
      from: "",
      to: "",
      sort: "date-desc",
    },
  );
  const [editorStatus, setEditorStatus] = useState<EditorStatus>("clean");
  function finishEditing() {
    if (!editing) return true;
    if (editorStatus === "saving") {
      toast.info("正在保存，请稍后再关闭编辑。");
      return false;
    }
    if (
      editorStatus === "dirty" &&
      !window.confirm("有未保存的修改，是否放弃并结束编辑？")
    )
      return false;
    setEditing(false);
    return true;
  }
  const [editMap, setEditMap] = useState<EditMap>();
  const batch = browseBatch;
  const setBatch = setBrowseBatch;
  const state = mapState;
  const previousAppearance = useRef(appearance);
  useEffect(() => {
    if (previousAppearance.current === appearance) return;
    previousAppearance.current = appearance;
    setMapState((previous) => ({
      ...previous,
      style: { ...previous.style, appearance },
    }));
  }, [appearance]);
  const browseVisibility = libraryVisibility;
  const setBrowseVisibility = setLibraryVisibility;
  const [mapScope, setMapScope] = useState<OverviewListScope>();
  const filter = mapScope?.search ?? browseFilter;
  const setFilter = (search: string) => {
    if (mapScope) setMapScope({ ...mapScope, search, offset: 0 });
    else setBrowseFilter(search);
  };
  const browseKind = useMemo(
    () =>
      Array.isArray(savedBrowseKind)
        ? savedBrowseKind
        : savedBrowseKind === "all"
          ? []
          : [savedBrowseKind],
    [savedBrowseKind],
  );
  const kind = mapScope?.kind ?? browseKind;
  const dates =
    mapScope?.dates ??
    (browseDates.sort === "name"
      ? { ...browseDates, sort: "date-desc" as const }
      : browseDates);
  const setDates = (dates: OverviewListScope["dates"]) => {
    if (mapScope) setMapScope({ ...mapScope, dates, offset: 0 });
    else setBrowseDates(dates);
  };
  const [importedScope, setImportedScope] = useState<string[]>();
  const [filterDraft, setFilterDraft] = useState<{
    kind: string[];
    from: string;
    to: string;
    candidates: string[];
  }>();
  const invalidDateRange = !!(
    filterDraft?.from &&
    filterDraft.to &&
    filterDraft.from > filterDraft.to
  );
  function applyListFilters() {
    if (!filterDraft || invalidDateRange) return;
    if (mapScope) {
      if (!filterDraft.candidates.length) setMapScope(undefined);
      else
        setMapScope({
          ...mapScope,
          kind: filterDraft.kind,
          candidates: filterDraft.candidates,
          dates: { ...dates, from: filterDraft.from, to: filterDraft.to },
          offset: 0,
        });
    } else {
      setBrowseKind(filterDraft.kind);
      overview.setCandidates(filterDraft.candidates);
      setDates({ ...dates, from: filterDraft.from, to: filterDraft.to });
      overview.setOffset(0);
    }
    setFilterDraft(undefined);
  }
  const setState = (update: MapState | ((prev: MapState) => MapState)) => {
    const next =
      typeof update === "function" ? update(stateRef.current) : update;
    stateRef.current = next;
    setMapState(next);
  };
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const rawPanel = params.get("panel") ?? "none";
  const panel =
    rawPanel === "print"
      ? "export"
      : Object.hasOwn(panels, rawPanel)
        ? (rawPanel as Panel)
        : undefined;
  // Keep the upload rows mounted while their detail occupies the same panel.
  const [mountedAction, setArchiveAction] = useState<ArchiveActionKind>();
  const uploadDetail =
    mountedAction === "archive:push" &&
    params.get("return") === "upload" &&
    showDetail;
  const archiveAction = uploadDetail ? undefined : mountedAction;
  const detailOpen = showDetail && !archiveAction;
  const uploadTrigger = useRef<HTMLElement | null>(null);
  // Back/forward can leave the editor without using any panel control.
  const navigation = useBlocker(
    ({ historyAction, nextLocation }) =>
      editing &&
      historyAction === "POP" &&
      (uploadDetail ||
        nextLocation.pathname !== "/map" ||
        new URLSearchParams(nextLocation.search).get("panel") !== "library"),
  );
  useEffect(() => {
    if (navigation.state !== "blocked") return;
    if (finishEditing()) navigation.proceed();
    else navigation.reset();
  }, [navigation]);
  const format = rawPanel === "print" ? "png" : params.get("format");
  const exportKind =
    format === "zip" || format === "kml" || format === "png"
      ? format
      : undefined;
  const printMode = panel === "export" && exportKind === "png";
  const adjustingPrintSelection =
    panel === "library" && params.get("return") === "print";
  useLayoutEffect(() => {
    if (!panel) setSheet("half");
  }, [panel]);
  const [downloadingTrack, setDownloadingTrack] = useState(false);
  const [libraryList, setLibraryList] = useSessionState(
    `tracktool.library-list:${initial.initialArchive}`,
    false,
  );
  const [exportPreview, setExportPreview] = useState<SelectedTrack[]>();
  const [analysisOverlay, setAnalysisOverlay] = useState<AnalysisOverlay>();
  const [detailAction, setDetailAction] = useState<{
    operation: Operation;
    entry: string;
  }>();
  const [editorView, setEditorView] = useState<"edit" | "display" | "history">(
    "edit",
  );
  const editorTitles = {
    edit: "编辑轨迹",
    display: "分段管理",
    history: "历史记录",
  };
  const controls = useRef<HTMLElement>(null);
  const scrollPositions = useRef(new Map<string, number>());
  const [menuExpanded, setMenuExpanded] = useState(!!panel);
  useEffect(() => {
    document.title = panel
      ? `Tracktool · ${panels[panel]}`
      : "Tracktool · 地图";
  }, [panel]);
  const { state: navigationState } = useLocation();
  const exportSelection: Record<string, string> | undefined =
    navigationState?.exportSelection;
  const exportEntries = useMemo(
    () => exportSelection && Object.values(exportSelection),
    [exportSelection],
  );
  const printVisibility = useMemo<OverviewVisibility>(
    () => ({ all: !exportSelection, exceptions: exportSelection ?? {} }),
    [exportSelection],
  );
  const openPanel = (next: Panel, task?: string) => {
    if (next === "library" && task === "imported") setLibraryList(true);
    if (task === "imported") {
      setMapScope(undefined);
      setArchiveAction(undefined);
      setBrowseFilter("");
      setBrowseKind([]);
      setBrowseDates({ from: "", to: "", sort: "date-desc" });
      setDetailOpen(false);
    }
    setDetailAction(undefined);
    setParams(
      task
        ? { panel: next, task }
        : next === "library" && adjustingPrintSelection
          ? { panel: next, return: "print" }
          : { panel: next },
      next === "library" && adjustingPrintSelection
        ? { state: navigationState }
        : undefined,
    );
  };
  const refreshCatalog = async (
    path: string,
    options?: { quiet?: boolean; entryId?: string },
  ) => {
    if (
      catalog &&
      path !== catalog.archive &&
      path.replace(/[/\\]archive\.sqlite3$/, "") !==
        catalog.archive.replace(/[/\\]archive\.sqlite3$/, "")
    ) {
      throw new Error(
        "该处理记录来自其他轨迹库；当前网页只使用后台配置的轨迹库。",
      );
    }
    if (!catalog) {
      await openArchive(initial.initialArchive);
      return;
    }
    overview.changed(options?.entryId);
    void queryClient.invalidateQueries({ queryKey: ["overview"] });
    void queryClient.invalidateQueries({ queryKey: ["track-history"] });
    void queryClient.invalidateQueries({ queryKey: ["collection-sizes"] });
    void queryClient.invalidateQueries({ queryKey: ["prepare-export"] });
    // Inactive edit snapshots must not seed the next edit with a pre-restore version.
    queryClient.removeQueries({ queryKey: ["track-detail"], type: "inactive" });
    const next = await api<CatalogSummary>("/api/archive", {
      path: catalog.archive,
      summary: true,
    });
    setCatalog((previous) =>
      previous?.archiveId === next.archiveId &&
      previous.revision > next.revision
        ? previous
        : next,
    );
    if (!options?.quiet) setNotice("轨迹库已刷新；当前地图选择已保留。");
  };
  const viewport = useRef<Viewport>(null),
    operations = useRef(0),
    sourceSequence = useRef(0),
    stateRef = useRef(state),
    savedDisplayStyle = useRef(JSON.stringify(initial.state.style)),
    displaySaveSequence = useRef(0),
    displaySaveQueue = useRef<Promise<unknown>>(Promise.resolve());
  stateRef.current = state;
  useEffect(() => {
    const serialized = JSON.stringify(mapState.style);
    if (serialized === savedDisplayStyle.current) {
      setDisplaySaveState("");
      return;
    }
    setDisplaySaveState("saving");
    const sequence = ++displaySaveSequence.current;
    const timer = setTimeout(() => {
      // Serialize requests so a slow older save cannot land after a newer one.
      displaySaveQueue.current = displaySaveQueue.current
        .catch(() => {})
        .then(() => api("/api/display", { style: mapState.style }))
        .then(() => {
          if (sequence !== displaySaveSequence.current) return;
          savedDisplayStyle.current = serialized;
          setDisplaySaveState("saved");
        })
        .catch(() => {
          if (sequence === displaySaveSequence.current)
            setDisplaySaveState("error");
        });
    }, 400);
    return () => clearTimeout(timer);
  }, [mapState.style, displayRetry]);
  useEffect(() => {
    setBasemapError("");
    setBaseRetry(undefined);
    cancelPendingBase();
  }, [panel]);
  const config = initial.config;
  // The basemap covers the viewport, so its CRS decides the render canvas.
  const crs = canvasCrs(state, config);
  const browseCrs = crs;
  const browseOverview = useOverview(
    browseCrs,
    browseFilter,
    browseKind,
    true,
    browseDates,
    mapScope,
    catalog,
  );
  const overview = browseOverview;
  const print = usePrintSession({
    active: printMode,
    adjustingSelection: adjustingPrintSelection,
    state,
    catalog,
    overview: overview.query.data,
    viewport,
    selection: exportSelection,
  });
  const retryOverview = async () => {
    try {
      await overview.retry();
      viewport.current?.retryOverview();
    } catch (e) {
      overview.setTileError(message(e));
    }
  };
  const selectedVisible =
    !!overview.selected &&
    browseVisibility.all !==
      Object.hasOwn(browseVisibility.exceptions, overview.selected.id);
  const liveTracks = useMemo(
    () =>
      !printMode && !editMap && selectedVisible && overview.replacement
        ? [overview.replacement]
        : emptyTracks,
    [printMode, editMap, selectedVisible, overview.replacement],
  );
  const detailHistory = useQuery({
    queryKey: ["track-history", overview.id, "timeline", 0],
    queryFn: () =>
      api<{ events: HistoryEvent[]; next_cursor: number | null }>(
        `/api/tracks/${overview.id}/history?cursor=0`,
      ),
    enabled:
      !!overview.id &&
      panel === "library" &&
      detailOpen &&
      !editing &&
      !archiveAction,
  });
  const detailLinks = (["display", "history"] as const).filter((view) =>
    view === "display"
      ? overview.selected?.segments !== 1
      : !!detailHistory.data &&
        (detailHistory.data.next_cursor !== null ||
          detailHistory.data.events.length > 1 ||
          detailHistory.data.events.some(
            (event) => !["import", "push"].includes(event.kind),
          )),
  );
  const filtersApplied = !!(
    kind.length > 0 ||
    dates.from ||
    dates.to ||
    overview.candidates.length
  );
  const listVisible =
    panel === "library" && !(overview.id && detailOpen) && !archiveAction;
  const listScrollKey = JSON.stringify([
    mapScope ? "map" : "browse",
    filter,
    kind,
    dates,
    overview.candidates,
    overview.offset,
  ]);
  const scrollKey =
    panel === "export"
      ? print.inRange
        ? "export:range"
        : "export"
      : `${panel}:${panel === "library" && detailOpen && overview.id ? overview.id : listScrollKey}:${panel === "library" ? (archiveAction ?? "list") : ""}:${panel === "library" && editing}`;
  useLayoutEffect(() => {
    const el = controls.current;
    if (el && (!listVisible || !overview.list.isFetching))
      el.scrollTop = scrollPositions.current.get(scrollKey) ?? 0;
  }, [scrollKey, listVisible, overview.list.isFetching]);
  const previousDetail = useRef(false);
  useLayoutEffect(() => {
    if (!mountedAction) uploadTrigger.current = null;
    if (panel !== "library") return;
    if (detailOpen && !previousDetail.current)
      controls.current
        ?.querySelector<HTMLElement>(".track-detail-heading")
        ?.focus({ preventScroll: true });
    else if (
      !detailOpen &&
      previousDetail.current &&
      archiveAction === "archive:push"
    )
      uploadTrigger.current?.focus({ preventScroll: true });
    else if (!detailOpen && previousDetail.current)
      controls.current
        ?.querySelector<HTMLElement>('.track-row-name[aria-pressed="true"]')
        ?.focus({ preventScroll: true });
    previousDetail.current = detailOpen;
  }, [detailOpen, panel, archiveAction, mountedAction]);
  const fitted = useRef(!!rememberedCamera(initial.initialArchive));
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
  const change = (edit: (next: MapState) => void) => {
    setState((prev) => {
      const next = structuredClone(prev);
      edit(next);
      return next;
    });
  };
  const openArchive = async (path = initial.initialArchive) => {
    const sequence = ++operations.current;
    setBusy(true);
    setError((previous) =>
      previous === `轨迹库读取失败：${catalogError}` ? "" : previous,
    );
    setCatalogError("");
    try {
      const data = await api<CatalogSummary>("/api/archive", {
        path,
        summary: true,
      });
      if (sequence !== operations.current) return;
      setCatalog(data);
    } catch (e) {
      if (sequence !== operations.current) return;
      const text = message(e);
      setError(`轨迹库读取失败：${text}`);
      setCatalogError(text);
    } finally {
      if (sequence === operations.current) setBusy(false);
    }
  };
  useEffect(() => {
    if (initial.initialArchive) void openArchive(initial.initialArchive);
    return () => {
      operations.current++;
      sourceSequence.current++;
    };
  }, []);
  useEffect(() => {
    if (!catalogError) return;
    // Reconnect only retries this read; user mutations are never replayed.
    const retry = () => void openArchive();
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [catalogError]);
  useEffect(() => {
    const prevent = (e: BeforeUnloadEvent) => {
      if (editorStatus !== "clean") {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, [editorStatus]);
  const chooseBrowse = (next: OverviewVisibility) => {
    setBrowseVisibility(next);
    setNotice("已更新地图显示");
  };
  const toggleBrowse = (id: string, entry: string, checked: boolean) => {
    const exceptions = { ...browseVisibility.exceptions };
    if (checked === browseVisibility.all) delete exceptions[id];
    else exceptions[id] = entry;
    chooseBrowse({ ...browseVisibility, exceptions });
  };
  const cancelPendingBase = () => {
    ++sourceSequence.current;
    viewport.current?.cancel();
    setSwitching("");
  };
  const switchBase = async (id: string, restore?: MapState["style"]) => {
    if (!restore && id === stateRef.current.style.basemap) {
      if (switching) {
        cancelPendingBase();
        setBasemapError("");
      }
      return;
    }
    const sequence = ++sourceSequence.current;
    viewport.current?.cancel();
    setSwitching(id);
    setError("");
    setBasemapError("");
    setBaseRetry(undefined);
    const next = structuredClone(stateRef.current);
    if (restore) next.style = structuredClone(restore);
    next.style.basemap = id;
    reconcileOverlays(next, config);
    try {
      // A server probe must not gate sources that the browser can reach itself.
      const preset = config.basemaps.find((b) => b.id === id);
      if (preset && (!preset.direct || preferences.mode === "server"))
        await api("/api/basemap-check", { id });
      if (sequence !== sourceSequence.current) return;
      const targetCrs = canvasCrs(next, config);
      let prepared: OverviewStatus | undefined;
      const deadline = Date.now() + 120000;
      while (sequence === sourceSequence.current) {
        prepared = await api<OverviewStatus>(`/api/overview?crs=${targetCrs}`);
        if (prepared.version || prepared.state === "unconfigured") break;
        if (prepared.state === "error") throw new Error(prepared.error);
        if (Date.now() > deadline) throw new Error("轨迹概览准备超时，请重试");
        await new Promise((r) => setTimeout(r, 500));
      }
      if (sequence !== sourceSequence.current) return;
      const staged = await viewport.current?.stage(next, prepared);
      if (sequence !== sourceSequence.current) return;
      if (!staged) throw new Error("底图未准备完成，请重试");
      if (staged) {
        if (restore) {
          change((s) => {
            s.style = structuredClone(next.style);
          });
          setNotice("已恢复地图设置");
        } else {
          // Reconcile against the latest style so edits made while the
          // basemap was loading are not overwritten by the starting snapshot.
          const latest = structuredClone(stateRef.current);
          latest.style.basemap = id;
          reconcileOverlays(latest, config);
          change((s) => {
            s.style.basemap = id;
            s.style.overlays = latest.style.overlays;
          });
        }
      }
    } catch (e) {
      if (sequence === sourceSequence.current) {
        setBaseRetry({ id, style: restore });
        setBasemapError(
          restore
            ? `切换回「${basemapLabel(config, id)}」失败：${message(e)}`
            : `切换到「${basemapLabel(config, id)}」失败：${message(e)}`,
        );
      }
    } finally {
      if (sequence === sourceSequence.current) setSwitching("");
    }
  };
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
  const buildingOverview =
    overview.query.data?.state === "building" || overview.query.data?.updating;
  const overviewProgress = overview.query.data?.progress;
  const printLabels = {
    preparing: "正在准备地图导出…",
    resources: "正在加载出图资源…",
    rendering: "正在生成 PNG 图片…",
    done: "正在打开成品预览…",
    failed: "",
  };
  const loadingText = print.phase
    ? printLabels[print.phase]
    : switching
      ? `正在切换到底图「${basemapLabel(config, switching)}」…`
      : !overviewError && buildingOverview
        ? overviewProgress?.phase === "indexing"
          ? "正在完成轨迹概览…"
          : `正在生成轨迹概览${overviewProgress && overviewProgress.total > 0 ? ` · ${overviewProgress.completed}/${overviewProgress.total}` : "…"}`
        : !overviewError && (overview.query.isPending || overview.loading)
          ? "正在加载地图轨迹…"
          : "";
  const loadingTask = print.phase
    ? "print"
    : switching
      ? `basemap:${switching}`
      : "overview";
  const loadingHint = print.phase
    ? "底图资源和图片尺寸会影响耗时。生成后将打开成品预览。"
    : switching
      ? "底图仍在加载，耗时取决于图源连接；可以在设置中选择其他底图。"
      : buildingOverview
        ? "轨迹概览仍在生成，耗时取决于轨迹数量和点数。"
        : "地图轨迹仍在加载，请检查网络连接；已有轨迹会继续显示。";
  const queryClient = useQueryClient();
  async function allMatching(signal: AbortSignal): Promise<OverviewEntry[]> {
    if (!overview.version) throw new Error("请等待列表加载完成");
    const filters = {
      version: overview.version,
      q: filter,
      kinds: JSON.stringify(kind),
      ...dates,
    };
    const local = overview.localMatching(filters);
    if (local) return local;
    const rows: OverviewEntry[] = [];
    for (let offset = 0; ; offset += 500) {
      const result = await overview.fetchEntries(
        {
          ...filters,
          offset: String(offset),
          limit: "500",
        },
        signal,
      );
      rows.push(...result.entries);
      if (rows.length >= result.total || !result.entries.length) return rows;
    }
  }
  const matchingRowsQuery = queryOptions({
    queryKey: [
      "overview-visibility-rows",
      overview.version,
      filter,
      kind,
      dates,
      overview.candidates,
    ],
    queryFn: ({ signal }) => allMatching(signal),
    staleTime: Infinity,
  });
  const currentPage =
    overview.listSearch === filter &&
    !overview.list.isPlaceholderData &&
    overview.list.data?.version === overview.version
      ? overview.list.data
      : undefined;
  function matchingRows() {
    if (currentPage && currentPage.total === currentPage.entries.length)
      return currentPage.entries;
    return queryClient.fetchQuery(matchingRowsQuery);
  }
  const [visibilityBusy, setVisibilityBusy] = useState(false);
  const visibilityScope = JSON.stringify([
    overview.version,
    filter,
    kind,
    dates,
    overview.candidates,
  ]);
  const visibilityScopeRef = useRef(visibilityScope);
  visibilityScopeRef.current = visibilityScope;
  async function toggleListVisibility() {
    setVisibilityBusy(true);
    setError("");
    try {
      const rows = await matchingRows();
      if (visibilityScopeRef.current !== visibilityScope || !rows.length)
        return;
      setBrowseVisibility((previous) => {
        const show = !rows.some(
          (row) => previous.all !== Object.hasOwn(previous.exceptions, row.id),
        );
        if (
          !overview.candidates.length &&
          !filter &&
          !kind.length &&
          !dates.from &&
          !dates.to
        )
          return { all: show, exceptions: {} };
        const exceptions = { ...previous.exceptions };
        for (const row of rows) {
          if (show === previous.all) delete exceptions[row.id];
          else exceptions[row.id] = row.entry;
        }
        return { ...previous, exceptions };
      });
      setNotice(`已更新当前列表 ${rows.length} 条轨迹的地图显示`);
    } catch (e) {
      setError(message(e));
    } finally {
      setVisibilityBusy(false);
    }
  }
  const fitTracks = (selected: SelectedTrack[]) => {
    try {
      viewport.current?.fit(selected);
    } catch (error) {
      setError(message(error));
    }
  };
  const [batchSelecting, setBatchSelecting] = useState(false);
  const batchRequest = useRef(0);
  function clearBatch(exit = false) {
    batchRequest.current++;
    setBatchSelecting(false);
    setBatch({});
    if (exit) setBatchMode(false);
  }
  function returnFromExport(cancelSelection = false) {
    if (cancelSelection) clearBatch(true);
    else if (exportSelection) {
      setBatch(exportSelection);
      setBatchMode(true);
    }
    setLibraryList(true);
    setDetailOpen(false);
    setArchiveAction(undefined);
    openPanel("library");
  }
  function toggleBatchEntry(entry: OverviewEntry) {
    setBatch((old) => {
      const next = { ...old };
      if (Object.hasOwn(next, entry.id)) delete next[entry.id];
      else next[entry.id] = entry.entry;
      return next;
    });
  }
  async function selectAllMatching(checked = true) {
    const request = ++batchRequest.current;
    const scope = visibilityScope;
    setBatchSelecting(true);
    try {
      const rows = await matchingRows();
      if (
        request !== batchRequest.current ||
        scope !== visibilityScopeRef.current
      )
        return;
      setBatch((old) => {
        const next = { ...old };
        for (const row of rows) {
          if (checked) next[row.id] = row.entry;
          else delete next[row.id];
        }
        return next;
      });
    } catch (e) {
      if (request === batchRequest.current) setError(message(e));
    } finally {
      if (request === batchRequest.current) setBatchSelecting(false);
    }
  }
  const visible = overview.list.data?.entries ?? emptyEntries;
  const hasVisibilityExceptions = useMemo(
    () => Object.keys(browseVisibility.exceptions).length > 0,
    [browseVisibility.exceptions],
  );
  const needsVisibilityRows =
    hasVisibilityExceptions &&
    (overview.list.data?.total ?? 0) > visible.length;
  const visibilityRows = useQuery({
    ...matchingRowsQuery,
    enabled:
      listVisible &&
      !!currentPage &&
      (needsVisibilityRows ||
        (batchMode && currentPage.total > visible.length)),
  });
  const visibilityPending =
    overview.list.isFetching ||
    (needsVisibilityRows && visibilityRows.isPending);
  const batchEntries =
    (overview.list.data?.total ?? 0) > visible.length
      ? visibilityRows.data
      : visible;
  const batchPending =
    overview.list.isFetching ||
    ((overview.list.data?.total ?? 0) > visible.length &&
      visibilityRows.isPending);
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
    rememberCamera(initial.initialArchive, camera);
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
            browseOverview.setCandidates([]);
          }
          browseOverview.setId(id);
          setDetailOpen(true);
          setEditing(false);
        },
        refresh: refreshCatalog,
      }}
    >
      <div
        className="map-app"
        data-sheet={sheet}
        inert={starting}
        aria-hidden={starting || undefined}
      >
        <header className="map-header">
          <button
            className="app-icon"
            type="button"
            aria-label={menuExpanded ? "收起菜单" : "展开菜单"}
            aria-expanded={menuExpanded}
            aria-controls="map-tools"
            onClick={() => {
              if (!finishEditing()) return;
              setMenuExpanded(!menuExpanded);
              if (menuExpanded) setParams({ panel: "none" });
            }}
          >
            <img src={appIcon} alt="" width="40" height="40" />
          </button>
          <nav id="map-tools" aria-label="地图工具" hidden={!menuExpanded}>
            <Button
              variant={
                panel === "library" && !archiveAction ? "default" : "ghost"
              }
              aria-label="打开轨迹列表"
              aria-expanded={panel === "library" && !archiveAction}
              aria-controls="map-panel"
              title="轨迹列表"
              onClick={() => {
                if (!finishEditing()) return;
                if (panel === "library" && !archiveAction) {
                  setParams({ panel: "none" });
                  return;
                }
                openPanel("library");
                setLibraryList(true);
                if (archiveAction) setDetailOpen(false);
                setArchiveAction(undefined);
              }}
            >
              <List size={22} aria-hidden="true" />
            </Button>
            <Button
              variant={
                panel === "library" && archiveAction === "archive:push"
                  ? "default"
                  : "ghost"
              }
              aria-label="上传轨迹"
              aria-expanded={
                panel === "library" && archiveAction === "archive:push"
              }
              aria-controls="map-panel"
              title="上传轨迹"
              onClick={() => {
                if (!finishEditing()) return;
                if (panel === "library" && archiveAction === "archive:push") {
                  setParams({ panel: "none" });
                  return;
                }
                openPanel("library");
                setDetailOpen(false);
                setMapScope(undefined);
                overview.setCandidates([]);
                setArchiveAction("archive:push");
              }}
            >
              <Upload size={22} aria-hidden="true" />
            </Button>
            <Button
              variant={panel === "export" ? "default" : "ghost"}
              aria-label="导出轨迹"
              aria-expanded={panel === "export"}
              aria-controls="map-panel"
              title="导出轨迹"
              onClick={() => {
                if (!finishEditing()) return;
                if (panel === "export") {
                  setParams({ panel: "none" });
                  return;
                }
                setParams({ panel: "export" });
              }}
            >
              <FileOutput size={22} aria-hidden="true" />
            </Button>
            <Button
              variant={panel === "settings" ? "default" : "ghost"}
              aria-label="设置"
              title="设置"
              aria-expanded={panel === "settings"}
              aria-controls="map-panel"
              onClick={() => {
                if (!finishEditing()) return;
                if (panel === "settings") setParams({ panel: "none" });
                else openPanel("settings");
              }}
            >
              <SettingsIcon size={22} aria-hidden="true" />
            </Button>
          </nav>
        </header>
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
            {!listVisible &&
              panel !== "export" &&
              panel !== "settings" &&
              archiveAction !== "archive:push" && (
                <PanelHeader
                  title={
                    panel === "library" && archiveAction
                      ? operationLabel(archiveAction)
                      : panel === "library" && overview.id && detailOpen
                        ? editing
                          ? (editorHeader?.title ?? editorTitles[editorView])
                          : (overview.selected?.name ?? "轨迹详情")
                        : panel === "library" && libraryList
                          ? "轨迹列表"
                          : panel
                            ? panels[panel]
                            : ""
                  }
                  headingClassName={
                    panel === "library" && overview.id && detailOpen
                      ? "track-detail-heading"
                      : undefined
                  }
                  backLabel={
                    panel === "library" && archiveAction
                      ? "返回轨迹库"
                      : panel === "library" && overview.id && detailOpen
                        ? editing
                          ? (editorHeader?.backLabel ?? "返回详情")
                          : uploadDetail
                            ? "返回上传列表"
                            : "返回列表"
                        : "返回轨迹库"
                  }
                  onBack={
                    panel === "library" && archiveAction
                      ? () => setArchiveAction(undefined)
                      : panel === "library" && overview.id && detailOpen
                        ? () => {
                            if (editing) {
                              if (editorHeader) {
                                editorHeader.onBack();
                                return;
                              }
                              finishEditing();
                              return;
                            }
                            if (uploadDetail) {
                              void navigate(-1);
                              return;
                            }
                            setDetailOpen(false);
                            setLibraryList(true);
                            setDetailAction(undefined);
                          }
                        : panel === "library" && libraryList
                          ? () => setLibraryList(false)
                          : undefined
                  }
                />
              )}
            {panel === "export" && (
              <section aria-label="轨迹导出类型" className="export-panel">
                <PanelHeader
                  title="导出轨迹"
                  backLabel={exportEntries ? "返回轨迹列表" : undefined}
                  onBack={exportEntries ? () => returnFromExport() : undefined}
                />
                <div className="export-scope">
                  <span className="settings-field-label">导出范围</span>
                  <p>
                    {exportEntries
                      ? `已选择 ${exportEntries.length} 条轨迹用于导出。`
                      : "轨迹库中的全部轨迹"}
                  </p>
                  {exportEntries && (
                    <Button
                      variant="link"
                      className="export-cancel-selection"
                      onClick={() => returnFromExport(true)}
                    >
                      取消选择并返回列表
                    </Button>
                  )}
                </div>
                <div className="export-field">
                  <label
                    className="settings-field-label"
                    htmlFor="track-export-kind"
                  >
                    导出类型
                  </label>
                  <Select
                    id="track-export-kind"
                    aria-label="导出类型"
                    placeholder="请选择导出类型"
                    disabled={busy}
                    value={exportKind}
                    options={[
                      { value: "zip", label: "压缩包" },
                      { value: "kml", label: "聚合KML" },
                      { value: "png", label: "PNG图像" },
                    ]}
                    onChange={(format: string) =>
                      setParams(
                        { panel: "export", format },
                        { replace: true, state: navigationState },
                      )
                    }
                  />
                </div>
                {!exportKind && !preferences.tracks && (
                  <PrepareExport entries={exportEntries} />
                )}
                {(exportKind === "zip" || exportKind === "kml") && (
                  <Suspense fallback={<PanelLoading />}>
                    <ArchiveAction
                      key={`${exportKind}:${JSON.stringify(exportEntries)}`}
                      entries={exportEntries}
                      overview={
                        catalog?.archiveId === overview.query.data?.archiveId &&
                        (catalog?.revision ?? 0) <=
                          (overview.query.data?.revision ?? -1)
                          ? overview.query.data
                          : undefined
                      }
                      onPreview={setExportPreview}
                      fixedOperation={
                        exportKind === "zip"
                          ? "archive:backup"
                          : "archive:rebuild"
                      }
                    />
                  </Suspense>
                )}
                {printMode && (
                  <PrintPanel
                    session={print}
                    unavailable={
                      catalogError ||
                      overviewError ||
                      (!initial.initialArchive ? "后台尚未配置轨迹库" : "")
                    }
                    onAdjustSelection={() => {
                      print.clearError();
                      setDetailAction(undefined);
                      setDetailOpen(false);
                      setArchiveAction(undefined);
                      setLibraryList(true);
                      setMapScope(undefined);
                      if (exportSelection) setBatch(exportSelection);
                      setBatchMode(true);
                      setParams(
                        { panel: "library", return: "print" },
                        { state: navigationState },
                      );
                    }}
                  />
                )}
              </section>
            )}
            <section
              className="track-list-section"
              hidden={
                panel !== "library" ||
                (!!overview.id && detailOpen) ||
                !!archiveAction
              }
            >
              <div className="track-list-content">
                {!mapScope && (
                  <PanelHeader
                    title="轨迹列表"
                    className={
                      adjustingPrintSelection
                        ? undefined
                        : "mobile-panel-header"
                    }
                    backLabel="返回出图"
                    onBack={
                      adjustingPrintSelection
                        ? () =>
                            setParams(
                              { panel: "export", format: "png" },
                              { state: navigationState },
                            )
                        : undefined
                    }
                  />
                )}
                {mapScope && (
                  <PanelHeader
                    title="此处的轨迹"
                    backLabel="返回筛选结果"
                    onBack={() => setMapScope(undefined)}
                  />
                )}
                {overview.query.data?.summary?.entries === 0 && (
                  <p>
                    轨迹库为空，可以导入 KML 开始浏览。
                    <Button onClick={() => setArchiveAction("archive:push")}>
                      导入 KML
                    </Button>
                  </p>
                )}
                {!!overview.query.data?.summary?.invalid && (
                  <p className="overview-hint">
                    {overview.query.data.summary.invalid}{" "}
                    条轨迹存在异常，可在列表查看原因。
                  </p>
                )}
                {!catalog &&
                  (!initial.initialArchive ? (
                    <div className="track-list-status" role="status">
                      后台尚未配置轨迹库
                    </div>
                  ) : catalogError ? (
                    <div className="track-list-status" role="alert">
                      轨迹库读取失败：{catalogError}
                      <Button size="sm" onClick={() => void openArchive()}>
                        重试读取轨迹库
                      </Button>
                    </div>
                  ) : (
                    <LoadingPlaceholder label="正在读取轨迹库…" />
                  ))}
                {catalog && (
                  <LibraryList
                    scrollKey={listScrollKey}
                    toolbar={{
                      batchMode,
                      batchBusy: batchSelecting || batchPending,
                      batchDisabled:
                        batchSelecting ||
                        batchPending ||
                        !overview.list.data?.total ||
                        !batchEntries,
                      onSelectAll: (checked) => void selectAllMatching(checked),
                      visibilityBusy: visibilityBusy || visibilityPending,
                      visibilityDisabled:
                        visibilityBusy ||
                        visibilityPending ||
                        !overview.list.data?.total,
                      onToggleVisibility: () => void toggleListVisibility(),
                      filtersApplied,
                      onOpenFilters: () =>
                        setFilterDraft({
                          kind,
                          from: dates.from,
                          to: dates.to,
                          candidates: overview.candidates,
                        }),
                      filter,
                      onFilter: setFilter,
                      sort: dates.sort,
                      onSort: (sort: string) => setDates({ ...dates, sort }),
                      onToggleBatch: () => {
                        if (batchMode) clearBatch(true);
                        else setBatchMode(true);
                      },
                    }}
                    entries={visible}
                    matchingEntries={visibilityRows.data}
                    visibilityPending={visibilityPending}
                    visibilityError={visibilityRows.isError}
                    selectedId={overview.id}
                    visibility={browseVisibility}
                    batch={batch}
                    batchSelecting={batchSelecting}
                    loading={listLoading}
                    fetching={overview.list.isFetching}
                    error={overview.list.error?.message}
                    onRetry={() => void overview.list.refetch()}
                    total={overview.list.data?.total}
                    offset={overview.offset}
                    onOffset={(offset) => {
                      if (mapScope) setMapScope({ ...mapScope, offset });
                      else overview.setOffset(offset);
                    }}
                    onOpen={(entry) => {
                      overview.setId(entry.id);
                      setDetailOpen(true);
                      setEditing(false);
                    }}
                    onToggleBatch={toggleBatchEntry}
                    onToggleVisible={(entry, checked) =>
                      toggleBrowse(entry.id, entry.entry, checked)
                    }
                    onSelectPage={(checked) =>
                      setBatch((old) => {
                        const next = { ...old };
                        for (const entry of visible) {
                          if (checked) next[entry.id] = entry.entry;
                          else delete next[entry.id];
                        }
                        return next;
                      })
                    }
                    exportDisabled={busy || batchSelecting}
                    onExport={() => {
                      setParams(
                        adjustingPrintSelection
                          ? { panel: "export", format: "png" }
                          : { panel: "export" },
                        { state: { exportSelection: batch } },
                      );
                    }}
                  />
                )}
              </div>
            </section>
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
              <DetailPanel
                hidden={panel !== "library" || !detailOpen || !!archiveAction}
                editing={editing}
                entry={overview.selected}
                scope={initial.initialArchive}
                insightsActive={
                  panel === "library" &&
                  detailOpen &&
                  !editing &&
                  !archiveAction
                }
                onOverlay={setAnalysisOverlay}
                onSample={handleSample}
                error={overview.detailError}
                onRetry={overview.retryDetail}
                editor={
                  <Suspense fallback={<PanelLoading />}>
                    {editing && (
                      <TrackEditor
                        key={overview.id + ":" + editorView}
                        view={editorView}
                        onHeaderChange={setEditorHeader}
                        initialEntry={overview.id}
                        onEntryChange={(id) => {
                          overview.setId(id);
                          setEditing(false);
                        }}
                        active={
                          editing &&
                          detailOpen &&
                          panel === "library" &&
                          !archiveAction
                        }
                      />
                    )}
                  </Suspense>
                }
                dialog={
                  detailAction ? (
                    <DeleteTrackDialog
                      key={detailAction.entry}
                      entry={detailAction.entry}
                      onClose={() => setDetailAction(undefined)}
                      onDeleted={() => {
                        // A completed upload row would still link to the deleted entry.
                        if (uploadDetail) setArchiveAction(undefined);
                        setDetailAction(undefined);
                        setDetailOpen(false);
                        setEditing(false);
                        overview.setId("");
                        setLibraryList(true);
                      }}
                    />
                  ) : undefined
                }
              >
                <TrackDetailToolbar
                  onLocate={() =>
                    fitTracks(
                      editMap ? editMap.tracks : [overview.selectedTrack!],
                    )
                  }
                  locateDisabled={
                    editMap
                      ? !editMap.tracks.some((track) => track.points > 0)
                      : !overview.selectedTrack
                  }
                  visible={selectedVisible}
                  visibilityDisabled={!overview.selected}
                  onToggleVisible={() =>
                    toggleBrowse(
                      overview.selected!.id,
                      overview.selected!.entry,
                      !selectedVisible,
                    )
                  }
                  onEdit={() => {
                    setEditorView("edit");
                    setEditing(true);
                    setDetailAction(undefined);
                  }}
                  downloading={downloadingTrack}
                  downloadDisabled={
                    !overview.selectedDetail ||
                    overview.selectedDetail.entry.id !== overview.id ||
                    overview.selectedDetail.entry.sha256 !==
                      overview.selected?.sha256
                  }
                  onDownload={() => {
                    const entry = overview.selectedDetail!.entry;
                    setDownloadingTrack(true);
                    void request(
                      "/api/tracks/" +
                        encodeURIComponent(entry.id) +
                        "/download?sha256=" +
                        entry.sha256,
                    )
                      .then(async (response) =>
                        downloadBlob(
                          await response.blob(),
                          entry.entry.split("/").at(-1) ?? "track.kml",
                        ),
                      )
                      .catch((error) =>
                        toast.error(
                          error instanceof Error
                            ? error.message
                            : "下载失败，请重试",
                        ),
                      )
                      .finally(() => setDownloadingTrack(false));
                  }}
                  deleteDisabled={!overview.selected}
                  onDelete={() =>
                    setDetailAction({
                      operation: "archive:delete",
                      entry: overview.selected!.entry,
                    })
                  }
                />
                <TrackDetailLinks
                  views={detailLinks}
                  titles={editorTitles}
                  onSelect={(view) => {
                    setEditorView(view);
                    setEditing(true);
                    setDetailAction(undefined);
                  }}
                />
              </DetailPanel>
            )}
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
        <Modal
          title="筛选"
          open={!!filterDraft}
          onCancel={() => setFilterDraft(undefined)}
          footer={[
            <Button
              key="reset"
              onClick={() =>
                setFilterDraft({ kind: [], from: "", to: "", candidates: [] })
              }
            >
              重置
            </Button>,
            <Button key="cancel" onClick={() => setFilterDraft(undefined)}>
              取消
            </Button>,
            <Button
              key="apply"
              variant="default"
              disabled={invalidDateRange}
              onClick={applyListFilters}
            >
              应用
            </Button>,
          ]}
        >
          {filterDraft && (
            <div className="list-filter-fields">
              {filterDraft.candidates.length > 0 && (
                <div
                  className="list-location-filter"
                  role="group"
                  aria-label={
                    filterDraft.candidates === importedScope
                      ? "导入范围"
                      : "位置筛选"
                  }
                >
                  <span className="filter-category">
                    {filterDraft.candidates === importedScope ? "导入" : "位置"}
                  </span>
                  <span className="filter-result">
                    {filterDraft.candidates === importedScope
                      ? "本次导入"
                      : "点选附近"}
                    ：{filterDraft.candidates.length}条
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    aria-label={
                      filterDraft.candidates === importedScope
                        ? "清除导入筛选"
                        : "清除位置筛选"
                    }
                    onClick={() =>
                      setFilterDraft({ ...filterDraft, candidates: [] })
                    }
                  >
                    清除
                  </Button>
                </div>
              )}
              <label htmlFor="filter-kind">轨迹分类</label>
              <Select
                id="filter-kind"
                aria-label="轨迹分类"
                multiple
                clearable
                placeholder="全部分类"
                value={filterDraft.kind}
                options={(catalog?.kinds ?? []).map((value) => ({
                  value,
                  label: value,
                }))}
                onChange={(kind) =>
                  setFilterDraft({ ...filterDraft, kind: kind ?? [] })
                }
              />
              <div className="list-filter-dates">
                <div>
                  <label htmlFor="filter-from">起始日期</label>
                  <div
                    className="filter-date-input"
                    data-empty={!filterDraft.from}
                  >
                    <Input
                      id="filter-from"
                      type="date"
                      value={filterDraft.from}
                      onChange={(e) =>
                        setFilterDraft({ ...filterDraft, from: e.target.value })
                      }
                    />
                  </div>
                </div>
                <div>
                  <label htmlFor="filter-to">截止日期</label>
                  <div
                    className="filter-date-input"
                    data-empty={!filterDraft.to}
                  >
                    <Input
                      id="filter-to"
                      type="date"
                      value={filterDraft.to}
                      onChange={(e) =>
                        setFilterDraft({ ...filterDraft, to: e.target.value })
                      }
                    />
                  </div>
                </div>
              </div>
              {invalidDateRange && (
                <p role="alert">截止日期不能早于起始日期。</p>
              )}
            </div>
          )}
        </Modal>
        <div className="map-feedback">
          {(!!loadingText || (!overviewError && !basemapError)) && (
            <LoadingFeedback
              active={!starting && !!loadingText}
              label={loadingText}
              task={loadingTask}
              hint={loadingHint}
              className="map-status"
            />
          )}
          {overviewError && (
            <div
              className="map-feedback-error overview-resource-error"
              role="alert"
            >
              <div>轨迹概览暂时不可用：{overviewError}</div>
              <Button size="sm" onClick={() => void retryOverview()}>
                重试概览
              </Button>
            </div>
          )}
          {basemapError && (
            <div className="map-feedback-error" role="alert">
              <div>{basemapError}</div>
              {baseRetry && (
                <Button
                  size="sm"
                  onClick={() => void switchBase(baseRetry.id, baseRetry.style)}
                >
                  重试底图
                </Button>
              )}
            </div>
          )}
        </div>

        <div className="map-errors" hidden={!error}>
          {error && (
            <>
              <div role="alert" className="map-error">
                {error}
              </div>
              <div className="map-actions">
                {catalogError &&
                  error === `轨迹库读取失败：${catalogError}` && (
                    <Button size="sm" onClick={() => void openArchive()}>
                      重试读取轨迹库
                    </Button>
                  )}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label="关闭错误提示"
                  onClick={() => setError("")}
                >
                  关闭
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
      {starting && <StartupScreen />}
    </WorkspaceContext.Provider>
  );
}
