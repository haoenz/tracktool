import type { EditPreview } from "../../../shared/track-edit.js";
import { Alert } from "../../components/controls/alert.js";
import { Button } from "../../components/controls/button.js";
import { Modal } from "../../components/controls/modal.js";
import { journeyColors, journeyName } from "./split-journey-editor.js";
import type { EditDraft } from "../use-edit-draft.js";
import type { EditSession } from "../use-edit-session.js";
export function JourneyPreview({
  draft,
  session,
  preview,
}: {
  draft: EditDraft;
  session: EditSession;
  preview: EditPreview;
}) {
  const { journeys } = draft;
  const { busy, setPreview, taskLink, active, run, applyPreview } = session;

  return (
    <Modal
      title="确认拆分行程"
      open
      closable={!busy && !active}
      onCancel={() => {
        setPreview(undefined);
        taskLink(null);
      }}
      footer={
        <>
          <Button
            disabled={busy || active}
            onClick={() => {
              setPreview(undefined);
              taskLink(null);
            }}
          >
            返回修改
          </Button>
          <Button
            variant="default"
            loading={busy || active}
            onClick={() => void run(() => applyPreview(preview))}
          >
            确认
          </Button>
        </>
      }
    >
      <p>将生成以下 {preview.outputs.length} 条行程，原行程保留在历史中。</p>
      <ul className="max-h-72 space-y-2 overflow-auto" aria-label="拆分结果">
        {preview.outputs.map((o, i) => (
          <li
            key={i}
            className="flex min-w-0 items-start gap-2 rounded-md border p-3"
          >
            <span
              aria-hidden="true"
              className="mt-1.5 size-2.5 shrink-0 rounded-full"
              style={{
                backgroundColor: journeyColors[i % journeyColors.length],
              }}
            />
            <div className="min-w-0 text-sm">
              <p className="break-words font-medium">
                {journeys[i]
                  ? journeyName(journeys[i]!)
                  : o.path
                      .split("/")
                      .at(-1)
                      ?.replace(/\.kml$/i, "")}
              </p>
              <p className="text-xs text-muted-foreground">
                {journeys[i]?.tag} · {o.segments.length} 个片段 ·{" "}
                {o.segments.reduce(
                  (sum, segment) => sum + segment.point_count,
                  0,
                )}{" "}
                点
              </p>
            </div>
          </li>
        ))}
      </ul>
      {preview.changes
        .flatMap((c) => c.warnings)
        .map((warning, i) => (
          <Alert key={i} type="warning" title={warning} />
        ))}
    </Modal>
  );
}
