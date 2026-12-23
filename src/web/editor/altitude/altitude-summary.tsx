import { Alert } from "../../components/controls/alert.js";
import { PanelLoading } from "../../components/panel-loading.js";
import type { EditSession } from "../use-edit-session.js";
import type { EditActions } from "../edit-actions.js";
export function AltitudeSummary({
  session,
  actions,
}: {
  session: EditSession;
  actions: EditActions;
}) {
  const { geometry, d } = session;
  const { missingAltitude } = actions;
  const altitudeSegments =
    missingAltitude && geometry.data
      ? geometry.data.segments.flatMap((segment, index) => {
          const missing = segment.missing_altitude_points ?? 0;
          if (!missing) return [];
          return [
            {
              id: segment.segment_id,
              ordinal:
                d?.segments.find((s) => s.segment_id === segment.segment_id)
                  ?.ordinal ?? index,
              points: segment.coordinates.length,
              missing,
            },
          ];
        })
      : [];
  const altitudePoints =
    geometry.data?.segments.reduce(
      (n, segment) => n + segment.coordinates.length,
      0,
    ) ?? 0;

  return missingAltitude === undefined ? (
    <PanelLoading />
  ) : missingAltitude === 0 ? (
    <Alert type="info" title="该轨迹的高程数据完整，无需填充。" />
  ) : (
    <div className="space-y-2">
      <dl className="grid grid-cols-3 gap-2 rounded-md border p-3 text-sm">
        <div>
          <dt className="text-xs text-muted-foreground">轨迹点</dt>
          <dd className="font-medium">{altitudePoints}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">缺失高程</dt>
          <dd className="font-medium">{missingAltitude}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">涉及片段</dt>
          <dd className="font-medium">{altitudeSegments.length}</dd>
        </div>
      </dl>
      <ul className="max-h-40 space-y-1 overflow-auto text-sm">
        {altitudeSegments.map((segment) => (
          <li
            key={segment.id}
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2"
          >
            <span className="font-medium">段 {segment.ordinal + 1}</span>
            <span className="flex items-center gap-2 text-muted-foreground">
              <span>
                缺 {segment.missing} / {segment.points} 点
              </span>
              <span className="rounded-full border px-2 py-0.5 text-xs">
                {segment.missing === segment.points ? "整段缺失" : "部分缺失"}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
