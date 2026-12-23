import {
  FileOutput,
  List,
  Settings as SettingsIcon,
  Upload,
} from "lucide-react";
import appIcon from "../app-icon.svg";
import { Button } from "../components/controls/button.js";
import type { Overview } from "./map-types.js";
import type { LibraryFilters } from "../library/use-library-filters.js";
import type { PanelNavigation } from "./use-panel-navigation.js";
export function MapHeader({
  nav,
  filters,
  overview,
}: {
  nav: PanelNavigation;
  filters: LibraryFilters;
  overview: Overview;
}) {
  const {
    panel,
    setParams,
    archiveAction,
    setArchiveAction,
    setDetailOpen,
    finishEditing,
    setLibraryList,
    menuExpanded,
    setMenuExpanded,
    openPanel,
  } = nav;
  const { setMapScope } = filters;

  return (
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
          variant={panel === "library" && !archiveAction ? "default" : "ghost"}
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
  );
}
