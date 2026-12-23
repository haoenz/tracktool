import { formatInterval } from "./breakpoints.js";
import { LocateFixed, X } from "lucide-react";
import { Button } from "../../components/controls/button.js";
import { Select } from "../../components/controls/select.js";
import { gapReasonOptions } from "../../settings/display-settings.js";
import { formatDistance } from "../edit-distance.js";
import type { EditDraft } from "../use-edit-draft.js";
import type { EditSession } from "../use-edit-session.js";
import type { EditInteraction } from "../use-edit-interaction.js";
import type { EditOverlay } from "../edit-overlay.js";
const formatGapRatio = new Intl.NumberFormat("zh-CN", {
  maximumSignificantDigits: 2,
  notation: "compact",
});
export function BreakpointList({
  draft,
  overlay,
  session,
  interaction,
}: {
  draft: EditDraft;
  overlay: EditOverlay;
  session: EditSession;
  interaction: EditInteraction;
}) {
  const { breaks, updateBreak } = draft;
  const { breakRows } = overlay;
  const { busy, active, preview } = session;
  const { locateRange } = interaction;

  return (
    <>
      {breaks.length === 0 && (
        <p className="text-xs text-muted-foreground">
          点击地图选择断开位置，重复点击同一位置可取消。
        </p>
      )}
      {breakRows.length > 0 && (
        <div className="max-h-72 overflow-auto rounded-md border">
          <table className="w-full text-sm" aria-label="已选断点">
            <thead className="sticky top-0 bg-muted">
              <tr>
                <th className="w-10 px-1 py-2">
                  <span className="sr-only">定位</span>
                </th>
                <th className="p-2 text-left">断开距离</th>
                <th className="p-2 text-left">断开时间</th>
                <th className="p-2 text-left whitespace-nowrap">来源</th>
                <th className="p-2 text-left">中断原因</th>
                <th className="w-10 px-1 py-2">
                  <span className="sr-only">取消</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {breakRows.map(
                (
                  {
                    point,
                    coordinates,
                    meters,
                    seconds,
                    automatic,
                    reason,
                    timeRatio,
                    distanceRatio,
                  },
                  i,
                ) => (
                  <tr key={point} className="border-t">
                    <td className="px-1 py-2 text-center">
                      <Button
                        variant="ghost"
                        className="h-7 w-7 p-0"
                        aria-label={`定位断点 ${i + 1}`}
                        title="定位断开位置"
                        disabled={!coordinates}
                        onClick={() => {
                          updateBreak({ type: "locate", point });
                          locateRange(point, point + 2);
                        }}
                      >
                        <LocateFixed className="size-4" />
                      </Button>
                    </td>
                    <td className="p-2">
                      {meters === undefined ? "—" : formatDistance(meters)}
                      {distanceRatio !== null && (
                        <span className="block text-xs text-muted-foreground">
                          附近的 {formatGapRatio.format(distanceRatio)} 倍
                        </span>
                      )}
                    </td>
                    <td className="p-2">
                      {seconds === undefined ? "—" : formatInterval(seconds)}
                      {timeRatio !== null && (
                        <span className="block text-xs text-muted-foreground">
                          附近的 {formatGapRatio.format(timeRatio)} 倍
                        </span>
                      )}
                    </td>
                    <td className="p-2 text-xs whitespace-nowrap text-muted-foreground">
                      {automatic ? "自动" : "手选"}
                    </td>
                    <td className="p-2">
                      <Select
                        aria-label={`断点 ${i + 1} 的中断原因`}
                        value={reason ?? "unknown"}
                        options={gapReasonOptions}
                        className="w-fit gap-1 px-2 text-xs data-[size=default]:h-8"
                        disabled={busy || active || !!preview}
                        onChange={(value) =>
                          updateBreak({
                            type: "classify",
                            point,
                            reason: value,
                          })
                        }
                      />
                    </td>
                    <td className="px-1 py-2 text-center">
                      <Button
                        variant="ghost"
                        className="h-7 w-7 p-0"
                        aria-label={`取消断点 ${i + 1}`}
                        title="取消断点"
                        onClick={() => updateBreak({ type: "remove", point })}
                      >
                        <X className="size-4" />
                      </Button>
                    </td>
                  </tr>
                ),
              )}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
