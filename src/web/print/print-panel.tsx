import { useRef, useState } from "react";
import { frames, mapTitleError } from "../../shared/map-state.js";
import { overviewPrintTemplate } from "../../shared/print.js";
import { Button } from "../components/controls/button.js";
import { Input } from "../components/ui/input.js";
import { InputNumber } from "../components/controls/input-number.js";
import { Select } from "../components/controls/select.js";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.js";
import { downloadBlob } from "../lib/download.js";
import type { usePrintSession } from "./print-session.js";
import sample from "../assets/print-overview.webp";
import "./print-panel.css";

const ratios = Object.keys(frames).map((value) => ({ value, label: value }));

export function PrintPanel({
  session,
  unavailable,
  onAdjustSelection,
}: {
  session: ReturnType<typeof usePrintSession>;
  unavailable: string;
  onAdjustSelection: () => void;
}) {
  const [widthValid, setWidthValid] = useState(true);
  const generateButton = useRef<HTMLButtonElement>(null);
  const titleError = mapTitleError(session.title);
  const { trackCount } = session;
  const error = session.error || session.fitError || unavailable;
  const rendering = !!session.phase;
  return (
    <section className="print-panel" aria-label="出图设置">
      {session.step === "parameters" ? (
        <>
          <figure className="print-template">
            <img
              src={sample}
              width="400"
              height="300"
              alt="带标题和署名的地图轨迹样图"
            />
            <figcaption>{overviewPrintTemplate.name}</figcaption>
          </figure>
          <label htmlFor="print-ratio">画框比例</label>
          <Select
            id="print-ratio"
            value={session.ratio}
            options={ratios}
            onChange={session.changeRatio}
          />
          <label htmlFor="print-width">输出宽度（像素）</label>
          <InputNumber
            id="print-width"
            value={session.output.size.width}
            min={session.output.min}
            max={session.output.max}
            precision={0}
            onValidityChange={setWidthValid}
            onChange={(value) => {
              if (value !== null) session.setWidth(value);
            }}
          />
          <p className="print-panel-hint">
            {session.output.size.width} × {session.output.size.height} px
          </p>
          <label htmlFor="print-title">标题</label>
          <Input
            id="print-title"
            placeholder="可留空"
            value={session.title}
            aria-invalid={!!titleError}
            onChange={(event) => session.setTitle(event.target.value)}
          />
          {titleError && (
            <p role="alert" className="print-panel-error">
              {titleError}
            </p>
          )}
          <div className="map-actions">
            <Button
              variant="default"
              disabled={!!titleError || !widthValid}
              onClick={session.startRange}
            >
              调整取景范围
            </Button>
          </div>
        </>
      ) : (
        <>
          <h2>取景范围</h2>
          <p className="print-panel-hint">
            拖动、缩放地图，框内范围将用于出图。
          </p>
          <div className="map-actions">
            <Button disabled={rendering} onClick={onAdjustSelection}>
              调整导出轨迹
            </Button>
            <Button disabled={rendering} onClick={session.useOrigin}>
              使用当前视野
            </Button>
            <Button
              disabled={!session.canGenerate || rendering}
              onClick={session.autoFit}
            >
              适应导出轨迹
            </Button>
          </div>
          {!error && (
            <p className="print-panel-hint" aria-live="polite">
              {trackCount === undefined
                ? "正在读取轨迹库…"
                : trackCount === 0
                  ? "当前导出范围内没有可出图的轨迹。"
                  : `出图轨迹 ${trackCount} 条 · ${session.auto ? "自动取景" : "手动取景"}${session.fitPending ? " · 正在读取轨迹范围…" : ""}`}
            </p>
          )}
          <div className="map-actions">
            <Button onClick={session.quitRange}>返回参数</Button>
            <Button
              ref={generateButton}
              variant="default"
              loading={rendering}
              disabled={!session.canGenerate}
              onClick={() => void session.generate()}
            >
              生成预览图
            </Button>
          </div>
          {error && (
            <p role="alert" className="print-panel-error">
              {error}
            </p>
          )}
          {session.fitError && (
            <Button variant="link" onClick={session.retryFit}>
              重试读取范围
            </Button>
          )}
        </>
      )}
      <Dialog
        open={!!session.result}
        onOpenChange={(open) => {
          if (!open) session.closePreview();
        }}
      >
        <DialogContent
          aria-describedby={undefined}
          className="print-result"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            generateButton.current?.focus({ preventScroll: true });
          }}
        >
          <DialogHeader>
            <DialogTitle>成品预览</DialogTitle>
          </DialogHeader>
          {session.result && (
            <img
              className="print-result-image"
              src={session.result.url}
              alt="生成的轨迹概览 PNG"
            />
          )}
          <DialogFooter>
            <Button onClick={session.closePreview}>返回修改</Button>
            <Button
              variant="default"
              onClick={() => {
                const result = session.result;
                if (result) downloadBlob(result.blob, result.name);
              }}
            >
              下载 PNG
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
