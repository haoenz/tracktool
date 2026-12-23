import { useId, type ComponentProps } from "react";
import { cn } from "../../lib/utils.js";
import { Checkbox as BaseCheckbox } from "../ui/checkbox.js";
export function Checkbox({
  children,
  id,
  className,
  onCheckedChange,
  ...props
}: Omit<ComponentProps<typeof BaseCheckbox>, "onCheckedChange"> & {
  onCheckedChange?: (checked: boolean) => void;
}) {
  const generated = useId();
  return (
    <span
      className={cn(
        "ui-checkbox inline-flex items-center gap-2 align-middle",
        className,
      )}
    >
      <BaseCheckbox
        id={id ?? generated}
        onCheckedChange={(value) => onCheckedChange?.(value === true)}
        {...props}
      />
      {children && (
        <label htmlFor={id ?? generated} className="cursor-pointer text-sm">
          {children}
        </label>
      )}
    </span>
  );
}
