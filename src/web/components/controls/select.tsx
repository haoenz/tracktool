import {
  CheckIcon,
  ChevronDownIcon,
  LoaderCircleIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { cn } from "../../lib/utils.js";
import { Badge } from "../ui/badge.js";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "../ui/command.js";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.js";
import {
  Select as BaseSelect,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../ui/select.js";
import { Button } from "./button.js";
type Option = {
  value: string | number | undefined;
  label: ReactNode;
  hint?: string;
  disabled?: boolean;
};
type ChoiceProps<T> = {
  value?: T;
  options?: Option[];
  onChange?: (value: T) => void;
  placeholder?: string;
  disabled?: boolean;
  loading?: boolean;
  searchable?: boolean;
  clearable?: boolean;
  multiple?: boolean;
  maxCount?: number;
  id?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  style?: CSSProperties;
  className?: string;
};
export function Select<T extends string | number | undefined | string[]>({
  value,
  options = [],
  onChange,
  placeholder = "请选择",
  disabled,
  loading,
  searchable,
  clearable,
  multiple,
  maxCount,
  ...props
}: ChoiceProps<T>) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const values: (string | number | undefined)[] = Array.isArray(value)
    ? value
    : value === undefined
      ? []
      : [value];
  const selected = options.filter((o) => values.includes(o.value));
  function choose(option: Option) {
    if (multiple) {
      const old = (Array.isArray(value) ? value : []) as string[];
      const v = String(option.value);
      if (!old.includes(v) && maxCount !== undefined && old.length >= maxCount)
        return;
      onChange?.(
        (old.includes(v) ? old.filter((x) => x !== v) : [...old, v]) as T,
      );
    } else {
      onChange?.(option.value as T);
      setOpen(false);
    }
  }
  if (searchable || multiple)
    return (
      <div
        className={cn("ui-select min-w-0", props.className)}
        style={props.style}
      >
        <Popover
          open={open}
          onOpenChange={(next) => {
            setSearch("");
            setOpen(next);
          }}
        >
          <PopoverTrigger asChild>
            <Button
              ref={trigger}
              id={props.id}
              role="combobox"
              aria-label={props["aria-label"]}
              aria-describedby={props["aria-describedby"]}
              aria-expanded={open}
              disabled={disabled}
              className="w-full min-w-0 justify-between font-normal"
            >
              <span className="truncate">
                {multiple
                  ? values.length
                    ? `已选择 ${values.length} 项`
                    : placeholder
                  : (selected[0]?.label ?? placeholder)}
              </span>
              {!multiple && selected[0]?.hint && (
                <Badge variant="secondary" className="shrink-0">
                  {selected[0].hint}
                </Badge>
              )}
              {loading ? (
                <LoaderCircleIcon className="size-4 animate-spin" />
              ) : (
                <ChevronDownIcon className="size-4 shrink-0 opacity-50" />
              )}
            </Button>
          </PopoverTrigger>
          <PopoverContent
            align="start"
            className="w-[var(--radix-popover-trigger-width)] min-w-48 max-w-[calc(100vw-2rem)] p-0"
          >
            <Command>
              <CommandInput
                value={search}
                onValueChange={setSearch}
                aria-label={`搜索${props["aria-label"] ?? "选项"}`}
                placeholder="搜索…"
              />
              <CommandList
                aria-label={props["aria-label"]}
                aria-multiselectable={multiple || undefined}
              >
                <CommandEmpty>没有匹配的选项</CommandEmpty>
                {clearable && (
                  <CommandItem
                    value="清除选择"
                    onSelect={() => {
                      onChange?.(undefined as T);
                      setOpen(false);
                    }}
                  >
                    清除选择
                  </CommandItem>
                )}
                {options.map((o, i) => (
                  <CommandItem
                    key={`${o.value}:${i}`}
                    value={`${String(o.label)} ${o.value}`}
                    disabled={
                      o.disabled ||
                      (multiple &&
                        !values.includes(o.value) &&
                        maxCount !== undefined &&
                        values.length >= maxCount)
                    }
                    onSelect={() => choose(o)}
                  >
                    <CheckIcon
                      className={cn(
                        "size-4",
                        !values.includes(o.value) && "invisible",
                      )}
                    />
                    <span className="break-all">{o.label}</span>
                    {o.hint && (
                      <Badge variant="secondary" className="ml-auto shrink-0">
                        {o.hint}
                      </Badge>
                    )}
                  </CommandItem>
                ))}
              </CommandList>
            </Command>
          </PopoverContent>
        </Popover>
        {multiple && values.length > 0 && (
          <div className="mt-2 flex flex-wrap gap-1">
            {values.slice(0, 3).map((v) => (
              <Badge key={v} variant="secondary" className="max-w-full gap-1">
                <span className="truncate">
                  {options.find((o) => o.value === v)?.label ?? v}
                </span>
                <button
                  type="button"
                  aria-label={`移除 ${v}`}
                  disabled={disabled}
                  className="shrink-0 rounded-sm p-1 hover:bg-muted focus-visible:ring-2"
                  onClick={() => onChange?.(values.filter((x) => x !== v) as T)}
                >
                  <XIcon className="size-3" />
                </button>
              </Badge>
            ))}
            {values.length > 3 && (
              <Badge variant="secondary">另 {values.length - 3} 项</Badge>
            )}
          </div>
        )}
      </div>
    );
  // Use indices so empty strings and numeric values remain valid choices.
  const index = options.findIndex((o) => o.value === value);
  return (
    <BaseSelect
      value={index < 0 ? "" : `option-${index}`}
      onValueChange={(key) =>
        onChange?.(
          (key === "clear"
            ? undefined
            : options[Number(key.slice(7))]?.value) as T,
        )
      }
      disabled={disabled}
    >
      <SelectTrigger
        {...props}
        className={cn("ui-select w-full min-w-0", props.className)}
      >
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent>
        {clearable && <SelectItem value="clear">清除选择</SelectItem>}
        {options.map((o, i) => (
          <SelectItem
            key={`${o.value}:${i}`}
            value={`option-${i}`}
            disabled={o.disabled}
          >
            {o.label}
          </SelectItem>
        ))}
        {!options.length && (
          <div className="p-3 text-sm text-muted-foreground">暂无选项</div>
        )}
      </SelectContent>
    </BaseSelect>
  );
}
