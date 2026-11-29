import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import type { Catalog } from "../shared/map.js";
import { frames } from "../shared/map-state.js";
import type { MapState } from "../shared/map-state.js";
import type { OverviewStatus, OverviewVisibility } from "../shared/overview.js";
import {
  overviewPrintTemplate,
  printDocument,
  printOutput,
} from "../shared/print.js";
import type { MapExport } from "../shared/print.js";
import { api, request } from "./api.js";
import type { Viewport } from "./map-viewport.js";

type Camera = MapState["camera"];
type Ratio = MapState["frame"]["ratio"];
const sameCamera = (a: Camera | undefined, b: Camera) =>
  !!a &&
  Math.abs(a.zoom - b.zoom) < 1e-9 &&
  a.center.every((coordinate, i) => Math.abs(coordinate - b.center[i]!) < 1e-9);

function resizeCamera(camera: Camera, scale: number): Camera {
  return {
    center: camera.center,
    zoom: Math.max(0, Math.min(18, camera.zoom + Math.log2(scale))),
  };
}

export function usePrintSession({
  active,
  adjustingVisibility,
  state,
  catalog,
  overview,
  viewport,
  browseVisibility,
}: {
  active: boolean;
  adjustingVisibility: boolean;
  state: MapState;
  catalog?: Catalog;
  overview?: OverviewStatus;
  viewport: RefObject<Viewport | null>;
  browseVisibility: OverviewVisibility;
}) {
  const [step, setStep] = useState<"parameters" | "range">("parameters");
  const [ratio, setRatio] = useState<Ratio>(overviewPrintTemplate.ratio);
  const [width, setWidth] = useState<number>(overviewPrintTemplate.outputWidth);
  const [title, setTitle] = useState("");
  const [camera, setCamera] = useState<Camera>();
  const [auto, setAuto] = useState(true);
  const manual = useRef(false);
  const [error, setError] = useState("");
  const origin = useRef<{ camera: Camera; width: number; height: number }>(
    undefined,
  );
  const [phase, setPhase] = useState<MapExport["phase"]>();
  const pending = useRef<AbortController>(undefined);
  const [result, setResult] = useState<{
    blob: Blob;
    url: string;
    name: string;
  }>();
  useEffect(() => {
    const url = result?.url;
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [result]);
  useEffect(() => () => pending.current?.abort(), []);
  const sessionOpen = active || adjustingVisibility;
  useLayoutEffect(() => {
    if (sessionOpen) {
      const size = viewport.current?.visibleSize();
      if (size) origin.current = { ...size, camera: state.camera };
      return;
    }
    pending.current?.abort();
    pending.current = undefined;
    origin.current = undefined;
    manual.current = false;
    setStep("parameters");
    setRatio(overviewPrintTemplate.ratio);
    setWidth(overviewPrintTemplate.outputWidth);
    setTitle("");
    setCamera(undefined);
    setAuto(true);
    setError("");
    setPhase(undefined);
    setResult(undefined);
  }, [sessionOpen]);

  const [frameWidth, frameHeight] = frames[ratio];
  const output = printOutput(ratio, width);
  const inRange = active && step === "range";
  const rangeState = useMemo<MapState>(
    () => ({
      style: state.style,
      camera: camera ?? state.camera,
      frame: { ratio, width: frameWidth, height: frameHeight },
      output: printOutput(ratio, width).size,
      title,
    }),
    [
      state.style,
      state.camera,
      camera,
      ratio,
      frameWidth,
      frameHeight,
      width,
      title,
    ],
  );
  const visibleTracks = useMemo(
    () =>
      catalog?.entries.filter(
        ({ id }) =>
          browseVisibility.all !==
          Object.hasOwn(browseVisibility.exceptions, id),
      ) ?? [],
    [catalog, browseVisibility],
  );
  const trackIds = useMemo(
    () => visibleTracks.map(({ id }) => id),
    [visibleTracks],
  );
  const hiddenTunnels = useMemo(() => {
    const hidden = new Set(state.style.tracks.hiddenTunnelEntries);
    return trackIds.filter((id) => hidden.has(id));
  }, [trackIds, state.style.tracks.hiddenTunnelEntries]);
  const version = overview?.version;
  const bounds = useQuery({
    queryKey: ["print-bounds", version, trackIds, hiddenTunnels],
    enabled: inRange && !!version && trackIds.length > 0,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    queryFn: ({ signal }) =>
      api<{ bounds: [number, number, number, number] | null; ids: string[] }>(
        "/api/overview/selection-bounds",
        { version, ids: trackIds, hiddenTunnels },
        signal,
      ),
  });
  const fit = () => {
    if (!bounds.data?.bounds) return;
    const next = viewport.current?.printCameraForBounds(bounds.data.bounds);
    if (next) setCamera((old) => (sameCamera(old, next) ? old : next));
  };
  useLayoutEffect(() => {
    if (inRange && auto && !manual.current) fit();
  }, [inRange, bounds.data, auto, ratio, title]);

  const originCamera = () => {
    const start = origin.current;
    return start
      ? resizeCamera(
          start.camera,
          Math.min(frameWidth / start.width, frameHeight / start.height),
        )
      : state.camera;
  };
  const startRange = () => {
    if (!camera) setCamera(originCamera());
    setError("");
    setStep("range");
  };
  const markManual = () => {
    manual.current = true;
    setAuto(false);
  };
  const onCamera = (next: Camera, moved: boolean) => {
    if (moved) markManual();
    setCamera((old) => (sameCamera(old, next) ? old : next));
  };
  const changeRatio = (next: Ratio) => {
    const [nextWidth, nextHeight] = frames[next];
    if (camera)
      setCamera(
        resizeCamera(
          camera,
          Math.min(nextWidth / frameWidth, nextHeight / frameHeight),
        ),
      );
    setRatio(next);
    setWidth(printOutput(next, width).size.width);
  };
  const canGenerate =
    inRange && !!version && !!bounds.data?.bounds && !bounds.isFetching;
  const generate = async () => {
    if (!canGenerate || !catalog || !version || !bounds.data || pending.current)
      return;
    const captured = viewport.current?.captureCamera();
    if (!captured) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(300_000),
    ]);
    pending.current = controller;
    setError("");
    setPhase("preparing");
    try {
      const drawable = new Set(bounds.data.ids);
      const document = printDocument(
        {
          ...rangeState,
          camera: captured,
          // Keep the source projection so the preview frame and PNG agree.
          style: {
            ...rangeState.style,
            appearance: overviewPrintTemplate.appearance,
          },
        },
        catalog.archive,
        visibleTracks.filter(({ id }) => drawable.has(id)),
        version,
      );
      const { job } = await api<{ job: string }>(
        "/api/print",
        { document },
        signal,
      );
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        signal.throwIfAborted();
        const status = await api<MapExport>(
          `/api/jobs/${job}`,
          undefined,
          signal,
        );
        if (status.status === "failed")
          throw new Error(status.error || "图片生成失败，请重试");
        setPhase(status.phase);
        if (status.status === "done") {
          const response = await request(
            `/api/jobs/${job}/png`,
            undefined,
            signal,
          );
          const blob = await response.blob();
          signal.throwIfAborted();
          setResult({
            blob,
            url: URL.createObjectURL(blob),
            name: status.fileName,
          });
          break;
        }
      }
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(
          signal.aborted
            ? "图片生成超时，请重试"
            : cause instanceof Error
              ? cause.message
              : String(cause),
        );
    } finally {
      if (pending.current === controller) {
        pending.current = undefined;
        setPhase(undefined);
      }
    }
  };
  const quitRange = () => {
    pending.current?.abort();
    pending.current = undefined;
    setPhase(undefined);
    setError("");
    setStep("parameters");
  };
  return {
    step,
    inRange,
    rangeState,
    visibleCount: catalog
      ? (bounds.data?.ids.length ?? trackIds.length)
      : undefined,
    title,
    setTitle,
    output,
    ratio,
    changeRatio,
    setWidth,
    startRange,
    quitRange,
    markManual,
    onCamera,
    auto,
    useOrigin: () => {
      markManual();
      setCamera(originCamera());
    },
    autoFit: () => {
      manual.current = false;
      setAuto(true);
      fit();
    },
    fitPending: !!trackIds.length && (!version || bounds.isFetching),
    fitError:
      bounds.error?.message ?? (trackIds.length ? overview?.error : undefined),
    retryFit: () => {
      if (version) void bounds.refetch();
    },
    canGenerate,
    clearError: () => setError(""),
    phase,
    error,
    generate,
    result,
    closePreview: () => setResult(undefined),
  };
}
