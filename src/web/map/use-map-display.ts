import { preferences } from "../cache/cache-options.js";
import { useEffect, useRef, useState } from "react";
import { canvasCrs, reconcileOverlays } from "../../drawing/layers.js";
import type { MapState } from "../../shared/map-state.js";
import type { OverviewStatus } from "../../shared/overview.js";
import { api } from "../api/api.js";
import { basemapLabel } from "../settings/basemap-catalog.js";
import type { Viewport } from "./map-viewport.js";
import { rememberedCamera } from "../overview/overview.js";
import { useTheme } from "../app/theme.js";
import type { Panel } from "../app/workspace.js";
import type { RefObject } from "react";
import type { Bootstrap, MapError } from "./map-types.js";
import { message } from "../lib/error-message.js";

export function useMapDisplay(
  initial: Bootstrap,
  panel: Panel | undefined,
  viewport: RefObject<Viewport | null>,
  setError: MapError,
  setNotice: (text: string) => void,
) {
  const { appearance } = useTheme();
  const [mapState, setMapState] = useState<MapState>(() => ({
    ...initial.state,
    style: { ...initial.state.style, appearance },
    camera: rememberedCamera(initial.initialArchive) ?? initial.state.camera,
  }));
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
  const setState = (update: MapState | ((prev: MapState) => MapState)) => {
    const next =
      typeof update === "function" ? update(stateRef.current) : update;
    stateRef.current = next;
    setMapState(next);
  };
  const sourceSequence = useRef(0),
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
  const change = (edit: (next: MapState) => void) => {
    setState((prev) => {
      const next = structuredClone(prev);
      edit(next);
      return next;
    });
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
  useEffect(
    () => () => {
      sourceSequence.current++;
    },
    [],
  );

  return {
    state,
    setState,
    stateRef,
    config,
    crs,
    change,
    displaySaveState,
    setDisplayRetry,
    switching,
    basemapError,
    baseRetry,
    switchBase,
  };
}
export type MapDisplay = ReturnType<typeof useMapDisplay>;
