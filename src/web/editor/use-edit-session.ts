import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import type { PublicConfig } from "../../shared/contracts.js";
import type {
  AltitudePreview,
  EditGeometry,
  EditPreview,
  EditRequest,
  EntrySnapshot,
  TrackDetail,
} from "../../shared/track-edit.js";
import { api, requestWorkTask, waitForWorkTask } from "../api/api.js";
import { useEditSnapshot } from "./edit-snapshot.js";
import { useWorkspace } from "../app/workspace.js";
import type { EditorProps, EditorView } from "./editor-types.js";
import { reference } from "./edit-reference.js";
import type { EditDraft } from "./use-edit-draft.js";

async function detail(id: string, signal: AbortSignal) {
  let value = await api<TrackDetail>(
    `/api/tracks/${encodeURIComponent(id)}`,
    undefined,
    signal,
  );
  const segments = [...value.segments];
  while (value.next_cursor !== null) {
    const next = await api<TrackDetail>(
      `/api/tracks/${encodeURIComponent(id)}?cursor=${value.next_cursor}`,
      undefined,
      signal,
    );
    if (next.entry.generation !== value.entry.generation)
      throw new Error("读取期间轨迹已变化，请刷新");
    segments.push(...next.segments);
    value = next;
  }
  return { ...value, segments };
}

export function useEditSession(
  draft: EditDraft,
  initialEntry: string,
  view: EditorView,
  visible: boolean,
  onEntryChange: EditorProps["onEntryChange"],
) {
  const {
    mode,
    setMode,
    setSegment,
    setStart,
    setEnd,
    setDrawing,
    setAfter,
    setSnapStart,
    setSnapEnd,
    draftSettings,
    setSettings,
    settingsRef,
    setSettingsRef,
    updateBreak,
    setJourneys,
    setPendingDrawings,
    setReview,
    setTag,
  } = draft;
  const workspace = useWorkspace();
  const [entryId, setEntry] = useState(initialEntry),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [directSave, setDirectSave] = useState(false),
    [preview, setPreview] = useState<EditPreview>(),
    [outputIndex, setOutputIndex] = useState(0),
    [showBefore, setShowBefore] = useState(false);
  const [taskId, taskLink] = useState<string | null>(null);
  const config = useQuery({
    queryKey: ["work-bootstrap"],
    queryFn: () => api<{ config: PublicConfig }>("/api/work/bootstrap"),
    enabled: visible && view === "edit",
  });
  const target = useEditSnapshot(entryId, detail, visible);
  const tagData = useQuery({
    queryKey: ["track-tag", entryId, target.data?.entry.version_id],
    queryFn: ({ signal }) =>
      api<{ tag: string }>(
        `/api/tracks/${entryId}/tag?version_id=${target.data!.entry.version_id}`,
        undefined,
        signal,
      ),
    enabled: visible && mode === "set_tag" && !!target.data,
  });
  const geometryRef =
    preview?.before.find((e) => e.entry_id === entryId) ?? target.data?.entry;
  const geometry = useQuery({
    queryKey: [
      "track-geometry",
      entryId,
      geometryRef?.version_id,
      geometryRef?.presentation_id,
    ],
    queryFn: ({ signal }) =>
      api<EditGeometry>(
        `/api/tracks/${entryId}/geometry?${new URLSearchParams({ raw: "true", version_id: geometryRef!.version_id, presentation_id: geometryRef!.presentation_id })}`,
        undefined,
        signal,
      ),
    enabled: visible && !!geometryRef && (view !== "history" || !!preview),
  });
  const task = useQuery({
    queryKey: ["task", taskId],
    queryFn: ({ signal }) =>
      requestWorkTask(`/api/work/tasks/${taskId}`, undefined, signal),
    enabled: visible && !!taskId,
    refetchInterval: (q) =>
      q.state.data && !["running", "queued"].includes(q.state.data.status)
        ? false
        : 700,
  });
  const resultGeometry = useQuery({
    queryKey: ["edit-geometry", preview?.preview_id, outputIndex, showBefore],
    queryFn: ({ signal }) =>
      api<EditGeometry>(
        `/api/tracks/edit-previews/${preview!.preview_id}/geometry?index=${outputIndex}&before=${showBefore}`,
        undefined,
        signal,
      ),
    enabled: !!preview,
  });
  const altitudeResult = useQuery({
    queryKey: ["edit-altitude", preview?.preview_id, outputIndex],
    queryFn: ({ signal }) =>
      api<AltitudePreview>(
        `/api/tracks/edit-previews/${preview!.preview_id}/altitude?index=${outputIndex}`,
        undefined,
        signal,
      ),
    enabled: !!preview && preview.operation.kind === "fill_altitude",
  });
  useEffect(() => {
    const d = target.data;
    if (!d) return;
    setSettings(structuredClone(d.settings));
    setSettingsRef(`${d.entry.entry_id}:${d.entry.generation}`);
    setSegment(d.settings.order[0] ?? "");
    updateBreak({ type: "reset" });
    setReview(undefined);
    setAfter(d.settings.order[0] ?? null);
    setJourneys([
      {
        startSegmentId: d.settings.order[0] ?? "",
        path: d.entry.path.replace(/\.kml$/i, "-行程1.kml"),
        category: d.entry.category,
      },
    ]);
  }, [target.data]);
  useEffect(() => {
    const t = task.data;
    if (!t) return;
    if (
      t.request.options.trackPreview &&
      !entryId &&
      "target" in t.request.options.trackPreview.request
    )
      setEntry(t.request.options.trackPreview.request.target.entry_id);
    if (
      t.status === "succeeded" &&
      t.request.operation === "track:preview" &&
      !directSave
    ) {
      setPreview(t.output!.data as EditPreview);
      setOutputIndex(0);
      setShowBefore(false);
    }
    if (t.status === "succeeded" && t.request.operation === "track:apply") {
      const result = t.output?.data as
        { entries?: EntrySnapshot[] } | undefined;
      let savedId = entryId;
      if (
        !entryId ||
        result?.entries?.some(
          (e) => e.entry_id === entryId && e.state !== "active",
        )
      ) {
        const e = result?.entries?.find((e) => e.state === "active");
        if (e) {
          savedId = e.entry_id;
          setEntry(e.entry_id);
          onEntryChange?.(e.entry_id);
        }
      }
      setPreview(undefined);
      updateBreak({ type: "reset" });
      setDrawing([]);
      setPendingDrawings([]);
      setSnapStart(undefined);
      setSnapEnd(undefined);
      setReview(undefined);
      if (view === "display") setMode("");
      setStart(0);
      setEnd(0);
      setTag(undefined);
      setDirectSave(false);
      toast.success("编辑已保存，旧版本保留在历史中。", { id: t.id });
      if (savedId === entryId) void target.refetch();
      void workspace
        .refresh(workspace.archive, { quiet: true, entryId: savedId })
        .catch(() => toast.error("编辑已保存，但刷新失败，请刷新页面。"));
    }
  }, [task.data?.id, task.data?.status]);
  const d = target.data,
    active =
      !!taskId &&
      (task.isPending ||
        (!!task.data && ["queued", "running"].includes(task.data.status)));
  const settings =
    settingsRef === `${d?.entry.entry_id}:${d?.entry.generation}`
      ? draftSettings
      : d?.settings;
  const currentTag = tagData.data?.tag;
  async function run(
    action: () => Promise<void>,
    onError?: (message: string) => void,
  ) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setDirectSave(false);
      if (onError) onError(message);
      else setError(message);
    } finally {
      setBusy(false);
    }
  }
  async function make(operation: EditRequest["operation"]) {
    if (!d) return;
    const body: EditRequest =
      operation.kind === "restore_group"
        ? { schema: 1, archive_id: d.archive_id, operation }
        : {
            schema: 1,
            archive_id: d.archive_id,
            target: reference(d.entry),
            sources: [],
            operation,
          };
    const saveNow = [
      "split_segment",
      "prune",
      "draw",
      "set_tag",
      "presentation",
    ].includes(operation.kind);
    setDirectSave(saveNow);
    const created = await api<{ task_id: string }>(
      "/api/tracks/edit-previews",
      body,
    );
    setPreview(undefined);
    taskLink(created.task_id);
    if (saveNow) {
      const ready = await waitForWorkTask(created.task_id);
      await applyPreview(ready.output!.data as EditPreview);
    }
  }
  async function applyPreview(value: EditPreview) {
    const next = await api<{ task_id: string }>(
      `/api/tracks/edit-previews/${value.preview_id}/apply`,
      {
        schema: 1,
        archive_id: value.archive_id,
        preview_id: value.preview_id,
        preview_sha256: value.preview_sha256,
        request_key: `apply:${value.preview_id}`,
      },
    );
    taskLink(next.task_id);
  }

  return {
    visible,
    entryId,
    error,
    setError,
    busy,
    directSave,
    preview,
    setPreview,
    taskLink,
    setOutputIndex,
    setShowBefore,
    outputIndex,
    showBefore,
    config,
    target,
    tagData,
    geometry,
    task,
    resultGeometry,
    altitudeResult,
    d,
    active,
    settings,
    currentTag,
    run,
    make,
    applyPreview,
  };
}
export type EditSession = ReturnType<typeof useEditSession>;
