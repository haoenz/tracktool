import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import type { RollbackPreview } from "../../shared/archive-actions.js";
import type { HistoryEvent } from "../../shared/track-edit.js";
import { api, request } from "../api/api.js";
import { Alert } from "../components/controls/alert.js";
import { Button } from "../components/controls/button.js";
import { Modal } from "../components/controls/modal.js";
import { downloadBlob } from "../lib/download.js";

export function HistoryRollbackDialog({
  entryId,
  event,
  onClose,
  onApplied,
  focusAfterClose,
}: {
  entryId: string;
  event: HistoryEvent;
  onClose: () => void;
  onApplied: () => void;
  focusAfterClose: () => HTMLElement | null;
}) {
  const url = `/api/tracks/${encodeURIComponent(entryId)}/rollback`;
  const [action, setAction] = useState<"apply" | "backup">();
  const [error, setError] = useState("");
  const [checkAgain, setCheckAgain] = useState(false);
  const running = useRef(false);
  const preview = useQuery({
    queryKey: ["track-rollback-preview", entryId, event.id],
    queryFn: () =>
      api<RollbackPreview>(`${url}/preview`, { operation_id: event.id }),
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
  });
  const plan = preview.data;
  async function submit(kind: "apply" | "backup") {
    if (!plan || checkAgain || running.current) return;
    running.current = true;
    setAction(kind);
    setError("");
    try {
      if (kind === "backup") {
        const response = await request(`${url}/backup`, plan.request);
        downloadBlob(await response.blob(), "tracktool-回退前备份.sqlite3");
        toast.success("完整 SQLite 备份已下载");
      } else {
        await api(`${url}/apply`, plan.request);
        onApplied();
      }
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      if (kind === "apply") setCheckAgain(true);
    } finally {
      running.current = false;
      setAction(undefined);
    }
  }
  return (
    <Modal
      title="回退到此状态并删除后续历史"
      open
      onCancel={onClose}
      closable={!action}
      maskClosable={false}
      focusAfterClose={focusAfterClose}
      footer={
        <>
          <Button onClick={onClose} disabled={!!action}>
            取消
          </Button>
          <Button
            variant="destructive"
            loading={action === "apply"}
            disabled={
              !plan ||
              !!plan.blockers.length ||
              !!action ||
              checkAgain ||
              preview.isFetching ||
              preview.isError
            }
            onClick={() => void submit("apply")}
          >
            确认回退并永久删除
          </Button>
        </>
      }
    >
      {preview.isFetching && <p role="status">正在检查回退范围…</p>}
      {plan && !preview.isError && (
        <>
          <div>
            <p className="font-medium">回到 {plan.target.title} 后的状态</p>
            <p className="break-all text-muted-foreground">
              {new Date(plan.target.created_at).toLocaleString()} ·{" "}
              {plan.target.path}
            </p>
          </div>
          <p>
            将永久删除 {plan.versions} 个轨迹版本和 {plan.presentations}{" "}
            个展示快照。此操作不可撤销。
          </p>
          <ol
            className="max-h-44 space-y-2 overflow-y-auto rounded-md border p-3"
            aria-label="将删除的历史记录"
          >
            {plan.operations.map((operation) => (
              <li
                key={operation.id}
                className="flex flex-wrap justify-between gap-x-3"
              >
                {operation.title}
                <time
                  className="text-muted-foreground"
                  dateTime={operation.created_at}
                >
                  {new Date(operation.created_at).toLocaleString()}
                </time>
              </li>
            ))}
          </ol>
          {plan.blockers.length > 0 ? (
            <Alert
              type="warning"
              title="暂时无法回退"
              description={
                <ul className="list-disc pl-4">
                  {plan.blockers.map((blocker) => (
                    <li key={blocker}>{blocker}</li>
                  ))}
                </ul>
              }
            />
          ) : (
            <Button
              loading={action === "backup"}
              disabled={checkAgain || !!action || preview.isFetching}
              onClick={() => void submit("backup")}
            >
              下载完整 SQLite 备份
            </Button>
          )}
        </>
      )}
      {(error || preview.error) && (
        <Alert type="error" title={error || preview.error!.message} />
      )}
      {(checkAgain || preview.isError) && (
        <Button
          disabled={preview.isFetching}
          onClick={() => {
            setError("");
            setCheckAgain(false);
            void preview.refetch();
          }}
        >
          重新检查回退范围
        </Button>
      )}
    </Modal>
  );
}
