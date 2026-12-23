import { useRef, type ReactNode } from "react";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.js";
import { Button } from "./button.js";
export function Modal({
  title,
  open,
  onCancel,
  onOk,
  confirmLoading,
  okButtonProps,
  footer,
  children,
  closable = true,
  maskClosable = true,
  focusAfterClose,
}: {
  title: string;
  open: boolean;
  onCancel: () => void;
  onOk?: () => void;
  confirmLoading?: boolean;
  okButtonProps?: { disabled?: boolean };
  footer?: ReactNode;
  children?: ReactNode;
  closable?: boolean;
  maskClosable?: boolean;
  focusAfterClose?: () => HTMLElement | null;
}) {
  const returnFocus = useRef<HTMLElement | null>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && closable) onCancel();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={closable}
        className="max-h-[85dvh] overflow-y-auto"
        onOpenAutoFocus={() => {
          returnFocus.current = document.activeElement as HTMLElement;
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          (focusAfterClose?.() ?? returnFocus.current)?.focus();
        }}
        onPointerDownOutside={(e) => {
          if (!maskClosable) e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          if (!closable) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 text-sm">{children}</div>
        <DialogFooter className="flex-wrap">
          {footer ?? (
            <>
              <Button onClick={onCancel} disabled={confirmLoading}>
                取消
              </Button>
              <Button
                variant="default"
                onClick={onOk}
                loading={confirmLoading}
                disabled={okButtonProps?.disabled}
              >
                确定
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
