import { ChevronLeftIcon, ChevronRightIcon } from "lucide-react";
import { Input } from "../ui/input.js";
import { Button } from "./button.js";
export function Pagination({
  current,
  pageSize,
  total,
  onChange,
  hideOnSinglePage,
  showQuickJumper,
}: {
  current: number;
  pageSize: number;
  total: number;
  onChange: (page: number) => void;
  hideOnSinglePage?: boolean;
  showQuickJumper?: boolean;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (hideOnSinglePage && pages === 1) return null;
  return (
    <nav aria-label="分页" className="my-3 flex items-center justify-end gap-2">
      <Button
        size="icon-sm"
        aria-label="上一页"
        disabled={current <= 1}
        onClick={() => onChange(current - 1)}
      >
        <ChevronLeftIcon />
      </Button>
      {showQuickJumper ? (
        <form
          key={`${current}:${pages}`}
          className="flex items-center gap-2 text-xs text-muted-foreground"
          onSubmit={(event) => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get("page");
            const page = Number(value);
            if (Number.isInteger(page) && page >= 1 && page <= pages)
              onChange(page);
          }}
        >
          <Input
            name="page"
            type="number"
            aria-label="跳转页码"
            title="输入页码后按回车跳转"
            min={1}
            max={pages}
            step={1}
            required
            defaultValue={current}
            className="h-8 w-16 text-center tabular-nums"
          />
          <span>/ {pages}</span>
        </form>
      ) : (
        <span className="text-xs tabular-nums text-muted-foreground">
          {current} / {pages}
        </span>
      )}
      <Button
        size="icon-sm"
        aria-label="下一页"
        disabled={current >= pages}
        onClick={() => onChange(current + 1)}
      >
        <ChevronRightIcon />
      </Button>
    </nav>
  );
}
