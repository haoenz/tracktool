import { useEffect, useId, useRef, useState, type ComponentProps } from "react";
import { cn } from "../../lib/utils.js";
import { validateNumberDraft } from "../../lib/number-input.js";
import { Input } from "../ui/input.js";
export function InputNumber({
  value,
  onChange,
  min,
  max,
  precision,
  className,
  required = true,
  onValidityChange,
  draftValue,
  onDraftValueChange,
  onBlur,
  onKeyDown,
  ...props
}: Omit<ComponentProps<typeof Input>, "value" | "onChange" | "min" | "max"> & {
  value?: number | null;
  onChange?: (value: number | null) => void;
  min?: number;
  max?: number;
  precision?: number;
  onValidityChange?: (valid: boolean) => void;
  draftValue?: string;
  onDraftValueChange?: (draft: string | undefined) => void;
}) {
  const errorId = useId();
  const [draft, setDraft] = useState(draftValue ?? value?.toString() ?? "");
  const [touched, setTouched] = useState(false);
  const validityCallback = useRef(onValidityChange);
  validityCallback.current = onValidityChange;
  const validation = validateNumberDraft(draft, {
    min,
    max,
    precision,
    required,
  });
  const error = touched && !validation.valid ? validation.error : "";
  useEffect(() => {
    setDraft(draftValue ?? value?.toString() ?? "");
    setTouched(false);
  }, [value, draftValue]);
  useEffect(() => {
    validityCallback.current?.(validation.valid);
  }, [validation.valid]);
  useEffect(() => () => validityCallback.current?.(true), []);
  const commit = (text: string) => {
    setTouched(true);
    const result = validateNumberDraft(text, { min, max, precision, required });
    validityCallback.current?.(result.valid);
    if (!result.valid) return;
    setDraft(result.value?.toString() ?? "");
    if (result.value !== (value ?? null)) onChange?.(result.value);
    onDraftValueChange?.(undefined);
  };
  return (
    <>
      <Input
        {...props}
        className={cn("ui-number", className)}
        type="number"
        min={min}
        max={max}
        required={required}
        step={props.step ?? "any"}
        value={draft}
        aria-invalid={error ? true : props["aria-invalid"]}
        aria-describedby={
          [props["aria-describedby"], error ? errorId : ""]
            .filter(Boolean)
            .join(" ") || undefined
        }
        onChange={(e) => {
          const text = e.target.value;
          setDraft(text);
          onDraftValueChange?.(text);
          validityCallback.current?.(
            validateNumberDraft(text, { min, max, precision, required }).valid,
          );
        }}
        onBlur={(e) => {
          commit(e.currentTarget.value);
          onBlur?.(e);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit(e.currentTarget.value);
          } else if (e.key === "Escape") {
            setDraft(value?.toString() ?? "");
            onDraftValueChange?.(undefined);
            setTouched(false);
            validityCallback.current?.(
              validateNumberDraft(value?.toString() ?? "", {
                min,
                max,
                precision,
                required,
              }).valid,
            );
          }
          onKeyDown?.(e);
        }}
      />
      {error && (
        <span
          id={errorId}
          role="alert"
          className="ui-number-error block text-xs text-destructive"
        >
          {error}
        </span>
      )}
    </>
  );
}
