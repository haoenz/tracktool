import { LoaderCircleIcon } from "lucide-react";
import { type ComponentProps } from "react";
import { cn } from "../../lib/utils.js";
import { Button as BaseButton } from "../ui/button.js";
export function Button({
  loading,
  block,
  variant = "outline",
  children,
  disabled,
  className,
  ...props
}: ComponentProps<typeof BaseButton> & { loading?: boolean; block?: boolean }) {
  return (
    <BaseButton
      type="button"
      variant={variant}
      className={cn(block && "w-full", className)}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading ? (
        <span className="relative inline-flex items-center justify-center">
          <span className="inline-flex items-center gap-2 opacity-0">
            {children}
          </span>
          <LoaderCircleIcon
            aria-hidden="true"
            className="absolute size-4 animate-spin"
          />
        </span>
      ) : (
        children
      )}
    </BaseButton>
  );
}
