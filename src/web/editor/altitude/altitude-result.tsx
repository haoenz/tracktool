import { useMemo } from "react";
import type {
  AltitudePreview,
  EditPreview,
} from "../../../shared/track-edit.js";
import { AltitudePreviewTable } from "./altitude-preview-table.js";
import { Alert } from "../../components/controls/alert.js";
import { Button } from "../../components/controls/button.js";
import { PanelLoading } from "../../components/panel-loading.js";
import type { EditDraft } from "../use-edit-draft.js";
import type { EditSession } from "../use-edit-session.js";
import type { EditInteraction } from "../use-edit-interaction.js";
export function AltitudeResult({
  draft,
  session,
  interaction,
  preview,
}: {
  draft: EditDraft;
  session: EditSession;
  interaction: EditInteraction;
  preview: EditPreview;
}) {
  const { setLocatedAltitude } = draft;
  const {
    busy,
    setPreview,
    taskLink,
    altitudeResult,
    active,
    run,
    applyPreview,
  } = session;
  const { locateAltitudePoint } = interaction;
  const altitudeGroups = useMemo(() => {
    const whole = new Map(
      altitudeResult.data?.segments.map((segment) => [
        segment.segment_id,
        segment.whole,
      ]) ?? [],
    );
    const groups: {
      segment_id: string;
      segment_ordinal: number;
      whole: boolean;
      points: AltitudePreview["points"];
    }[] = [];
    for (const point of altitudeResult.data?.points ?? []) {
      const last = groups.at(-1);
      if (last?.segment_id === point.segment_id) last.points.push(point);
      else
        groups.push({
          segment_id: point.segment_id,
          segment_ordinal: point.segment_ordinal,
          whole: whole.get(point.segment_id) ?? false,
          points: [point],
        });
    }
    return groups;
  }, [altitudeResult.data]);

  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        {preview.altitude
          ? `查询成功 ${preview.altitude.filled} 个点${
              preview.altitude.remaining
                ? `（失败 ${preview.altitude.remaining} 个点）`
                : ""
            }。`
          : "高程查询完成。"}
      </p>
      {altitudeResult.isPending && <PanelLoading />}
      {altitudeResult.error && (
        <Alert type="error" title={altitudeResult.error.message} />
      )}
      {altitudeResult.data && altitudeResult.data.points.length > 0 && (
        <AltitudePreviewTable
          groups={altitudeGroups}
          onLocate={(point) => {
            setLocatedAltitude(point);
            locateAltitudePoint(point);
          }}
        />
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 border-t bg-background py-3">
        <Button
          disabled={busy || active}
          onClick={() => {
            setPreview(undefined);
            taskLink(null);
          }}
        >
          取消
        </Button>
        <Button
          variant="default"
          loading={busy || active}
          onClick={() => void run(() => applyPreview(preview))}
        >
          保存
        </Button>
      </div>
    </div>
  );
}
