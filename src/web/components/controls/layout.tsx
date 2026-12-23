import { LoaderCircleIcon } from "lucide-react";
import { type ReactNode } from "react";
import { cn } from "../../lib/utils.js";
export function Spin({ decorative = false }: { decorative?: boolean }) {
  return (
    <span
      role={decorative ? undefined : "status"}
      aria-hidden={decorative || undefined}
      aria-label={decorative ? undefined : "加载中"}
      className="inline-flex items-center gap-2 text-muted-foreground"
    >
      <LoaderCircleIcon className="size-4 animate-spin" />
      <span className="sr-only">加载中</span>
    </span>
  );
}
export function Space({
  children,
  className,
  wrap,
}: {
  children?: ReactNode;
  className?: string;
  wrap?: boolean;
}) {
  return (
    <div
      className={cn(
        "ui-space flex items-center gap-2",
        wrap && "flex-wrap",
        className,
      )}
    >
      {children}
    </div>
  );
}
