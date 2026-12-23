import type { ArchiveAction as ArchiveActionKind } from "../work/work-page.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  useBlocker,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import { toast } from "sonner";
import type { Operation } from "../../shared/work.js";
import type { OverviewVisibility } from "../overview/overview-layer.js";
import { useSessionState } from "../app/session-state.js";
import type { EditMap, EditorStatus, Panel } from "../app/workspace.js";
export const panels: Record<Panel, string> = {
  library: "轨迹库",
  export: "导出",
  settings: "设置",
};

export function usePanelNavigation(archive: string, resetFilters: () => void) {
  const [sheet, setSheet] = useState("half");
  const [editing, setEditing] = useState(false);
  const [editorHeader, setEditorHeader] = useState<{
    title: string;
    backLabel: string;
    onBack: () => void;
  }>();
  const [showDetail, setDetailOpen] = useState(true);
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
  const [libraryList, setLibraryList] = useSessionState(
    `tracktool.library-list:${archive}`,
    false,
  );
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
      resetFilters();
      setArchiveAction(undefined);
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

  return {
    panel,
    setParams,
    navigate,
    navigationState,
    mountedAction,
    archiveAction,
    setArchiveAction,
    uploadDetail,
    uploadTrigger,
    detailOpen,
    setDetailOpen,
    sheet,
    setSheet,
    editing,
    setEditing,
    editorHeader,
    setEditorHeader,
    setEditorStatus,
    editMap,
    setEditMap,
    finishEditing,
    libraryList,
    setLibraryList,
    menuExpanded,
    setMenuExpanded,
    editorTitles,
    editorView,
    setEditorView,
    detailAction,
    setDetailAction,
    exportEntries,
    exportSelection,
    exportKind,
    adjustingPrintSelection,
    printMode,
    printVisibility,
    openPanel,
  };
}
export type PanelNavigation = ReturnType<typeof usePanelNavigation>;
