import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CircleQuestionMark, LoaderCircle } from "lucide-react";
import type {
  CollectionSizeRequest,
  CollectionSizes,
} from "../../shared/collection-export.js";
import { preferences } from "../cache/cache-options.js";
import { api } from "../api/api.js";
import { Button } from "../components/controls/button.js";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../components/ui/popover.js";
import { useExportCacheSettings } from "../settings/export-cache-settings.js";
import { useWorkspace } from "../app/workspace.js";

export function size(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  while (bytes >= 1000 && index < units.length - 1) {
    bytes /= 1000;
    index++;
  }
  return `${Number(bytes.toFixed(2))} ${units[index]}`;
}

function Comparison({ data }: { data: CollectionSizes }) {
  const {
    matched,
    regularBytes,
    lightweightBytes,
    regularSkipped,
    lightweightSkipped,
    sameEntries,
  } = data;
  if (!matched) return <p>当前范围内没有符合所选类别的轨迹。</p>;
  if (regularSkipped === matched && lightweightSkipped === matched)
    return <p>所选轨迹均无法导出，无法比较文件大小。</p>;
  const difference = regularBytes - lightweightBytes;
  const percent = Math.abs((difference / regularBytes) * 100).toFixed(1);
  const change = difference > 0 ? "预计节省" : "预计增加";
  return (
    <>
      <p className="font-semibold tabular-nums">
        {difference === 0
          ? "两种文件大小相同"
          : `${sameEntries ? change : "文件相差"} ${size(Math.abs(difference))}（${percent}%）`}
      </p>
      <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 tabular-nums">
        <dt>普通导出</dt>
        <dd className="text-right">{size(regularBytes)}</dd>
        <dt>轻量化</dt>
        <dd className="text-right">{size(lightweightBytes)}</dd>
      </dl>
      {(regularSkipped > 0 || lightweightSkipped > 0) && (
        <p className="mt-2 text-xs text-muted-foreground">
          {!sameEntries && "两种导出包含的轨迹不同。"}共 {matched}{" "}
          条，普通导出跳过 {regularSkipped} 条，轻量化跳过 {lightweightSkipped}{" "}
          条。
        </p>
      )}
    </>
  );
}

function usePreparation(
  selection: CollectionSizeRequest,
  busy: boolean,
  requested: boolean,
) {
  const settings = useExportCacheSettings();
  const active =
    requested || (!preferences.tracks && settings.data?.enabled === true);
  const { archive } = useWorkspace();
  return useQuery({
    queryKey: ["collection-sizes", archive, selection, active],
    queryFn: async ({ signal }) => {
      // Coalesce quick category changes before starting archive work.
      await new Promise((resolve) => setTimeout(resolve, 180));
      signal.throwIfAborted();
      return api<CollectionSizes>(
        "/api/work/collection-sizes",
        selection,
        signal,
      );
    },
    staleTime: Infinity,
    enabled: active && !busy && !!archive && selection.categories.length > 0,
    refetchOnWindowFocus: false,
    retry: false,
    gcTime: 0,
  });
}
function SizePreview({
  selection,
  query,
}: {
  selection: CollectionSizeRequest;
  query: ReturnType<typeof usePreparation>;
}) {
  const { archive } = useWorkspace();
  if (!archive) return <p>请先选择轨迹库。</p>;
  if (!selection.categories.length) return <p>请至少选择一个行程类别。</p>;
  if (query.isPending || query.isFetching)
    return (
      <p className="flex items-center gap-2">
        <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
        正在计算所选轨迹的文件大小…
      </p>
    );
  if (query.isError)
    return (
      <>
        <p className="wrap-anywhere">{query.error.message}</p>
        <Button className="mt-2" size="sm" onClick={() => void query.refetch()}>
          重试
        </Button>
      </>
    );
  return <Comparison data={query.data} />;
}

export function LightweightHelp({
  lightweight,
  selection,
  busy,
}: {
  busy: boolean;
  lightweight: boolean;
  selection: CollectionSizeRequest;
}) {
  const [open, setOpen] = useState(false);
  const query = usePreparation(selection, busy, open && lightweight);
  const label = lightweight ? "查看节省空间" : "轻量化说明";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-xs"
          className="text-muted-foreground"
          aria-label={label}
        >
          <CircleQuestionMark aria-hidden="true" className="size-3.5" />
        </Button>
      </PopoverTrigger>
      {open && (
        <PopoverContent
          aria-label={label}
          side="top"
          align="start"
          collisionPadding={12}
          className="max-w-[calc(100vw-24px)] p-3 text-sm"
        >
          {lightweight ? (
            <div role="status">
              <SizePreview selection={selection} query={query} />
            </div>
          ) : (
            <>
              <p>
                每类轨迹合为一个地标，默认保留原始线形、分段和隧道连接线。调高简化容差可进一步减少点数。可勾选“保留海拔”。省略时间、起终点标记和扩展数据，无法按时间回放。
              </p>
              <p className="mt-2 text-xs text-muted-foreground">
                默认容差且不保留海拔时，可在此比较文件大小。
              </p>
            </>
          )}
        </PopoverContent>
      )}
    </Popover>
  );
}
