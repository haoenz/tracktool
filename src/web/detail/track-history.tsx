import { useRef, useState } from "react";
import { Download, Ellipsis, LoaderCircle } from "lucide-react";
import { Popover as PopoverPrimitive } from "radix-ui";
import { toast } from "sonner";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Alert } from "../components/controls/alert.js";
import { Button } from "../components/controls/button.js";
import { Modal } from "../components/controls/modal.js";
import { Space } from "../components/controls/layout.js";
import {
  LoadingFeedback,
  LoadingPlaceholder,
} from "../components/loading-feedback.js";
import { api, request, waitForWorkTask } from "../api/api.js";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../components/ui/popover.js";
import { HistoryRollbackDialog } from "./history-rollback-dialog.js";
import { downloadBlob } from "../lib/download.js";
import { TrackEditorMap } from "../editor/track-editor-map.js";
import { useWorkspace } from "../app/workspace.js";
import type {
  EditGeometry,
  EditPreview,
  EditRequest,
  EntrySnapshot,
  HistoryEvent,
  TrackDetail,
  VersionRef,
} from "../../shared/track-edit.js";

const ref = (e: VersionRef): VersionRef => ({
  entry_id: e.entry_id,
  version_id: e.version_id,
  presentation_id: e.presentation_id,
  generation: e.generation,
  sha256: e.sha256,
});
const time = (s: string) => new Date(s).toLocaleString();
export function TrackHistory({
  entryId,
  onEntryChange,
  active,
}: {
  entryId: string;
  onEntryChange?: (id: string) => void;
  active: boolean;
}) {
  const workspace = useWorkspace();
  const timeline = useRef<HTMLOListElement>(null);
  const [rollback, setRollback] = useState<HistoryEvent>();
  const [cursor, setCursor] = useState(0),
    [selection, setSelected] = useState<HistoryEvent>(),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [confirmation, setConfirmation] = useState<{
      event: HistoryEvent;
      undo: boolean;
    }>(),
    [prepared, setPrepared] = useState<EditPreview>(),
    [confirmError, setConfirmError] = useState("");
  const history = useQuery({
    queryKey: ["track-history", entryId, "timeline", cursor],
    queryFn: ({ signal }) =>
      api<{ events: HistoryEvent[]; next_cursor: number | null }>(
        `/api/tracks/${entryId}/history?cursor=${cursor}`,
        undefined,
        signal,
      ),
  });
  const selected =
    selection ?? history.data?.events.find((event) => event.current);
  const geometry = useQuery({
    queryKey: [
      "history-geometry",
      entryId,
      selected?.after.version_id,
      selected?.after.presentation_id,
    ],
    queryFn: ({ signal }) =>
      api<EditGeometry>(
        `/api/tracks/${entryId}/geometry?${new URLSearchParams({ version_id: selected!.after.version_id, presentation_id: selected!.after.presentation_id })}`,
        undefined,
        signal,
      ),
    enabled: !!selected && active,
    placeholderData: keepPreviousData,
  });
  async function download() {
    if (!selected) return;
    setBusy(true);
    setError("");
    try {
      const response = await request(
        `/api/tracks/${entryId}/versions/${selected.after.version_id}/raw`,
      );
      downloadBlob(
        await response.blob(),
        selected.after.path.split("/").at(-1) ?? "track.kml",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function prepare(event: HistoryEvent, undo: boolean) {
    setConfirmation({ event, undo });
    setPrepared(undefined);
    setConfirmError("");
    setBusy(true);
    try {
      const current = await api<TrackDetail>(`/api/tracks/${entryId}`);
      let body: EditRequest;
      if (undo) {
        const op = await api<{
          effects: { after: EntrySnapshot }[];
          deleted: boolean;
        }>(`/api/tracks/operations/${event.id}`);
        if (op.deleted)
          throw new Error("拆分产生的行程已被删除，无法撤销拆分。");
        body = {
          schema: 1,
          archive_id: current.archive_id,
          operation: {
            kind: "restore_group",
            operation_id: event.id,
            expected: op.effects.map((e) => ref(e.after)),
          },
        };
      } else
        body = {
          schema: 1,
          archive_id: current.archive_id,
          target: ref(current.entry),
          sources: [],
          operation: {
            kind: "restore_version",
            version_id: event.after.version_id,
            presentation_id: event.after.presentation_id,
          },
        };
      const task = await api<{ task_id: string }>(
        "/api/tracks/edit-previews",
        body,
      );
      const ready = await waitForWorkTask(task.task_id);
      setPrepared(ready.output!.data as EditPreview);
    } catch (e) {
      setConfirmError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  async function apply() {
    if (!prepared) return;
    setBusy(true);
    setConfirmError("");
    try {
      const task = await api<{ task_id: string }>(
        `/api/tracks/edit-previews/${prepared.preview_id}/apply`,
        {
          schema: 1,
          archive_id: prepared.archive_id,
          preview_id: prepared.preview_id,
          preview_sha256: prepared.preview_sha256,
          request_key: `apply:${prepared.preview_id}`,
        },
      );
      const applied = await waitForWorkTask(task.task_id);
      setConfirmation(undefined);
      setPrepared(undefined);
      setSelected(undefined);
      setCursor(0);
      toast.success("已恢复，恢复前的状态仍保留在历史中。");
      const result = applied.output?.data as
        { entries?: EntrySnapshot[] } | undefined;
      const restored =
        result?.entries?.find((e) => e.state === "active")?.entry_id ?? entryId;
      if (restored !== entryId) onEntryChange?.(restored);
      await workspace
        .refresh(workspace.archive, { quiet: true, entryId: restored })
        .catch(() => toast.error("已恢复，但刷新失败，请刷新页面。"));
    } catch (e) {
      setConfirmError(e instanceof Error ? e.message : String(e));
      setPrepared(undefined);
    } finally {
      setBusy(false);
    }
  }
  async function rolledBack() {
    setRollback(undefined);
    setSelected(undefined);
    setCursor(0);
    toast.success("已回退到所选状态");
    try {
      await workspace.refresh(workspace.archive, { quiet: true, entryId });
    } catch {
      toast.error("已回退，但刷新失败，请刷新页面。");
    }
  }
  return (
    <div className="track-history">
      {(error || history.error) && (
        <Alert type="error" title={error || history.error!.message} />
      )}
      {selected && (
        <section className="space-y-3" aria-label="历史状态">
          {selected.kind === "split_journey" && (
            <Button
              disabled={busy}
              onClick={() => void prepare(selected, true)}
            >
              撤销拆分
            </Button>
          )}
          {geometry.error && (
            <>
              <Alert type="error" title={geometry.error.message} />
              <Button onClick={() => void geometry.refetch()}>
                重试历史轨迹
              </Button>
            </>
          )}
          {geometry.data && (
            <TrackEditorMap
              geometry={
                workspace.showTunnels
                  ? geometry.data
                  : { ...geometry.data, connections: [] }
              }
              active={active}
              autoFit
              readOnly
            />
          )}
        </section>
      )}
      {history.isPending && <LoadingPlaceholder label="正在读取轨迹历史…" />}
      <LoadingFeedback
        active={!!history.data && history.isFetching}
        label="正在更新轨迹历史…"
      />
      {history.error && (
        <Button onClick={() => void history.refetch()}>重试历史记录</Button>
      )}
      {history.data && !history.data.events.length && <p>暂无历史操作。</p>}
      <ol ref={timeline} className="space-y-2" aria-label="操作时间线">
        {history.data?.events.map((event) => (
          <li
            key={event.id}
            className={`flex items-center gap-1 rounded-md border ${selected?.id === event.id ? "border-primary bg-accent" : "border-border"}`}
          >
            <Button
              variant="ghost"
              className="h-auto min-w-0 flex-1 justify-start whitespace-normal text-left"
              aria-pressed={selected?.id === event.id}
              onClick={() => {
                setSelected(event);
                setError("");
              }}
            >
              <span>
                <strong>{event.title}</strong>
                {event.current && " · 当前状态"}
                <br />
                <span className="text-sm text-muted-foreground">
                  {time(event.created_at)}
                </span>
              </span>
            </Button>
            <div className="mr-1 flex min-w-9 shrink-0 items-center justify-center">
              {selected?.id === event.id && (
                <Button
                  size="icon"
                  variant="ghost"
                  className="shrink-0"
                  aria-label="下载此时的 KML"
                  title="下载此时的 KML"
                  disabled={busy}
                  onClick={() => void download()}
                >
                  {geometry.isFetching ? (
                    <LoaderCircle
                      className="animate-spin"
                      aria-label="正在加载历史轨迹"
                    />
                  ) : (
                    <Download aria-hidden="true" />
                  )}
                </Button>
              )}
              {selected?.id === event.id &&
                !event.current &&
                event.after.state === "active" && (
                  <Popover>
                    <PopoverTrigger asChild>
                      <Button
                        size="icon"
                        variant="ghost"
                        aria-label="更多历史操作"
                        title="更多历史操作"
                        disabled={busy}
                      >
                        <Ellipsis aria-hidden="true" />
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="w-60 p-1">
                      <PopoverPrimitive.Close asChild>
                        <Button
                          variant="ghost"
                          className="w-full justify-start text-destructive"
                          onClick={() => setRollback(event)}
                        >
                          回退到此状态并删除后续历史
                        </Button>
                      </PopoverPrimitive.Close>
                    </PopoverContent>
                  </Popover>
                )}
            </div>
          </li>
        ))}
      </ol>
      {(cursor > 0 || history.data?.next_cursor != null) && (
        <Space>
          <Button
            disabled={!cursor || history.isFetching}
            onClick={() => setCursor(Math.max(0, cursor - 50))}
          >
            较新记录
          </Button>
          <Button
            disabled={history.data?.next_cursor == null || history.isFetching}
            onClick={() => setCursor(history.data!.next_cursor!)}
          >
            较早记录
          </Button>
        </Space>
      )}
      <Modal
        title={confirmation?.undo ? "撤销拆分" : "恢复历史状态"}
        open={!!confirmation}
        closable={!busy}
        maskClosable={!busy}
        onCancel={() => setConfirmation(undefined)}
        footer={
          <>
            <Button disabled={busy} onClick={() => setConfirmation(undefined)}>
              取消
            </Button>
            <Button
              variant="default"
              loading={busy}
              disabled={!prepared || busy}
              onClick={() => void apply()}
            >
              {confirmation?.undo ? "确认撤销拆分" : "确认恢复"}
            </Button>
          </>
        }
      >
        <p>
          {confirmation?.undo
            ? "将恢复拆分前的行程，拆分产生的行程会从轨迹列表移除。"
            : `将轨迹及显示设置恢复到 ${confirmation ? time(confirmation.event.created_at) : ""} 的状态。`}
        </p>
        <p>恢复前的状态仍保留在历史中。</p>
        {busy && !prepared && <p role="status">正在检查影响范围…</p>}
        {prepared && confirmation?.undo && (
          <ul>
            {prepared.outputs.map((o, i) => (
              <li key={i}>
                {o.state === "active" ? "恢复" : "移出轨迹列表"}：{o.path}
              </li>
            ))}
          </ul>
        )}
        {confirmation?.undo && prepared && (
          <p>已检查：关联行程没有阻止撤销的后续修改。</p>
        )}
        {confirmError && <Alert type="error" title={confirmError} />}
      </Modal>
      {rollback && (
        <HistoryRollbackDialog
          entryId={entryId}
          event={rollback}
          onClose={() => setRollback(undefined)}
          onApplied={() => void rolledBack()}
          focusAfterClose={() =>
            timeline.current?.querySelector('button[aria-pressed="true"]') ??
            null
          }
        />
      )}
    </div>
  );
}
