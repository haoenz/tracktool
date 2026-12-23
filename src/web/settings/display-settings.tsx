import { useMemo, useState } from "react";
import { Eye, EyeOff, LocateFixed, Plus, X } from "lucide-react";
import { Button } from "../components/controls/button.js";
import { Select } from "../components/controls/select.js";
import type {
  DrawLine,
  EditGeometry,
  GapReason,
  Presentation,
  SegmentManifest,
} from "../../shared/track-edit.js";

export const gapReasonOptions = [
  { value: "unknown", label: "未知" },
  { value: "tunnel", label: "隧道" },
  { value: "other", label: "其它" },
] satisfies { value: GapReason | "unknown"; label: string }[];

export function DisplaySettings({
  settings,
  segments,
  geometry,
  selected,
  busy,
  dirty,
  pending,
  onRemoveDrawing,
  onLocateDrawing,
  onChange,
  onSelect,
  onSave,
  onDiscard,
  onInsert,
  insertDisabled,
}: {
  settings: Presentation;
  segments: SegmentManifest[];
  geometry?: EditGeometry;
  selected: string;
  busy: boolean;
  dirty: boolean;
  pending: { line: DrawLine }[];
  onRemoveDrawing: (index: number) => void;
  onLocateDrawing: (index: number) => void;
  onChange: (s: Presentation) => void;
  onSelect: (id: string) => void;
  onSave: () => void;
  onDiscard: () => void;
  onInsert: (after: string) => void;
  insertDisabled: boolean;
}) {
  const [limit, setLimit] = useState(() =>
    Math.max(
      100,
      ...pending.map(
        ({ line }) => settings.order.indexOf(line.after_segment_id ?? "") + 2,
      ),
    ),
  );
  const byAnchor = new Map<string | null, number[]>();
  pending.forEach(({ line }, index) => {
    const group = byAnchor.get(line.after_segment_id) ?? [];
    group.push(index);
    byAnchor.set(line.after_segment_id, group);
  });
  const staged = pending.length > 0;
  const distances = useMemo(
    () =>
      new Map(
        geometry?.segments.map((segment) => {
          const points = segment.coordinates;
          let meters = 0;
          for (let j = 1; points && j < points.length; j++) {
            const [a, b] = [points[j - 1]!, points[j]!],
              rad = Math.PI / 180;
            const h =
              Math.sin(((b[1] - a[1]) * rad) / 2) ** 2 +
              Math.cos(a[1] * rad) *
                Math.cos(b[1] * rad) *
                Math.sin(((b[0] - a[0]) * rad) / 2) ** 2;
            meters += 6371008.8 * 2 * Math.asin(Math.sqrt(Math.min(1, h)));
          }
          return [segment.segment_id, meters] as const;
        }),
      ),
    [geometry],
  );
  const name = (id: string) =>
    `片段 ${(segments.find((s) => s.segment_id === id)?.ordinal ?? 0) + 1}`;
  function annotate(from: string, to: string, reason: GapReason | "unknown") {
    onChange({
      ...settings,
      gaps: [
        ...settings.gaps.filter((gap) => gap.from !== from || gap.to !== to),
        ...(reason === "unknown" ? [] : [{ from, to, reason }]),
      ],
    });
  }
  return (
    <section aria-label="分段管理" className="space-y-3">
      {staged && (
        <p className="text-xs text-muted-foreground" role="status">
          已暂存 {pending.length} 段补绘，保存或取消后可调整显示设置。
        </p>
      )}
      <fieldset disabled={busy} className="min-w-0 space-y-3">
        <ol aria-label="显示片段列表">
          {settings.order.slice(0, limit).map((id, i) => {
            const hidden = settings.ignored.includes(id),
              segment = segments.find((s) => s.segment_id === id)!;
            const next = settings.order[i + 1];
            const drawings = byAnchor.get(id);
            const reason =
              settings.gaps.find((gap) => gap.from === id && gap.to === next)
                ?.reason ?? "unknown";
            const points = geometry?.segments.find(
              (s) => s.segment_id === id,
            )?.coordinates;
            const meters = distances.get(id) ?? 0;
            return (
              <li key={id} data-display-segment={id}>
                <div
                  className={`rounded-md border p-2 ${selected === id ? "border-primary bg-accent" : "border-border"} ${hidden ? "opacity-50" : ""}`}
                >
                  <div className="flex items-center gap-1">
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label={`${hidden ? "显示" : "隐藏"}${name(id)}`}
                      aria-pressed={!hidden}
                      disabled={staged}
                      onClick={() =>
                        onChange({
                          ...settings,
                          ignored: hidden
                            ? settings.ignored.filter((x) => x !== id)
                            : [...settings.ignored, id],
                        })
                      }
                    >
                      {hidden ? <EyeOff size={16} /> : <Eye size={16} />}
                    </Button>
                    <Button
                      className="h-auto min-w-0 flex-1 whitespace-normal justify-start text-left"
                      variant="ghost"
                      aria-pressed={selected === id}
                      onClick={() => onSelect(id)}
                    >
                      <span>
                        {name(id)}
                        {hidden && " · 已隐藏"}
                        <br />
                        <span className="text-xs text-muted-foreground">
                          {points
                            ? `${(meters / 1000).toFixed(2)} 公里 · `
                            : ""}
                          {segment.point_count} 点
                          {segment.source_kind === "hand_drawn"
                            ? " · 手绘"
                            : ""}
                        </span>
                      </span>
                    </Button>
                  </div>
                </div>
                {drawings?.map((index) => (
                  <div
                    key={index}
                    className="mt-1 flex items-center rounded-md border border-dashed bg-muted/40 px-1"
                  >
                    <Button
                      variant="ghost"
                      className="flex-1 justify-start gap-1.5 px-2 text-xs"
                      onClick={() => onLocateDrawing(index)}
                      aria-label={`定位暂存补绘 ${index + 1}`}
                    >
                      <LocateFixed className="size-3.5 text-muted-foreground" />
                      暂存补绘 {index + 1} ·{" "}
                      {pending[index]!.line.coordinates.length} 点
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      title="移除这段补绘"
                      aria-label={`移除暂存补绘 ${index + 1}`}
                      onClick={() => onRemoveDrawing(index)}
                    >
                      <X className="size-4" />
                    </Button>
                  </div>
                ))}
                {next && (
                  <div className="segment-gap flex items-center gap-2 py-1 pl-3">
                    <span className="w-12 flex-auto border-t border-dashed" />
                    {!drawings && (
                      <>
                        <Select
                          disabled={staged}
                          aria-label={`${name(id)}与${name(next)}的中断原因`}
                          className={`shrink-0 gap-1 border-0 px-2 text-xs shadow-none hover:bg-accent hover:text-accent-foreground data-[size=default]:h-8 data-[state=open]:bg-accent dark:bg-transparent dark:hover:bg-accent/50 ${reason === "unknown" ? "text-muted-foreground" : "font-medium text-foreground"}`}
                          value={reason}
                          options={gapReasonOptions}
                          onChange={(value) => annotate(id, next, value)}
                        />
                        <span className="w-12 flex-auto border-t border-dashed" />
                      </>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      className="gap-1 text-xs text-muted-foreground"
                      aria-label={`在${name(id)}与${name(next)}之间补绘轨迹`}
                      title={dirty ? "请先保存或取消分段修改" : "插入补绘轨迹"}
                      disabled={insertDisabled || dirty}
                      onClick={() => onInsert(id)}
                    >
                      <Plus className="size-3.5" />
                      补绘
                    </Button>
                  </div>
                )}
              </li>
            );
          })}
        </ol>
        {limit < settings.order.length && (
          <Button onClick={() => setLimit(limit + 100)}>显示更多片段</Button>
        )}
      </fieldset>
      <div
        className="flex flex-wrap items-center gap-2 border-t bg-background py-3"
        role="group"
        aria-label="保存显示设置"
      >
        <Button disabled={busy || (!dirty && !staged)} onClick={onDiscard}>
          取消
        </Button>
        <Button
          variant="default"
          loading={busy}
          disabled={busy || (!dirty && !staged)}
          onClick={onSave}
        >
          {staged ? "保存全部" : "保存"}
        </Button>
      </div>
    </section>
  );
}
