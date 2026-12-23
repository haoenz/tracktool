import { XIcon } from "lucide-react";
import { type ReactNode } from "react";
import { cn } from "../../lib/utils.js";
import {
  AlertDescription,
  AlertTitle,
  Alert as BaseAlert,
} from "../ui/alert.js";
import { Button } from "./button.js";
export function Alert({
  type = "info",
  title,
  description,
  action,
  closable,
  onClose,
}: {
  type?: "error" | "warning" | "info" | "success";
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  closable?: boolean;
  onClose?: () => void;
}) {
  return (
    <BaseAlert
      variant={type === "error" ? "destructive" : "default"}
      className={cn(
        "ui-alert",
        type === "warning" &&
          "border-amber-300 bg-amber-50 text-amber-950 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100",
        type === "info" && "bg-muted/40",
        closable && "pr-10",
      )}
    >
      <AlertTitle>{title}</AlertTitle>
      {description && <AlertDescription>{description}</AlertDescription>}
      {action && <div className="mt-2">{action}</div>}
      {closable && (
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="关闭提示"
          className="absolute right-1 top-1"
          onClick={onClose}
        >
          <XIcon />
        </Button>
      )}
    </BaseAlert>
  );
}
