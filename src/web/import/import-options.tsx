import { useState } from "react";
import { Button } from "../components/controls/button.js";
import { Input } from "../components/ui/input.js";
import { ImportTagPicker } from "../components/import-tag-picker.js";
import { isRegisteredTag } from "../components/tag-picker.js";
import {
  DialogClose,
  DialogHeader,
  DialogTitle,
} from "../components/ui/dialog.js";
import type { PublicConfig } from "../../shared/contracts.js";
import type { Row } from "./import-rows.js";

export function ImportOptions({
  row,
  config,
  detail,
  onSave,
}: {
  row: Row;
  config?: PublicConfig;
  detail?: string;
  onSave: (patch: Pick<Row, "name" | "tag">) => void;
}) {
  const [name, setName] = useState(row.name);
  const [tag, setTag] = useState(row.tag);
  const sourceTag = row.detectedTag ?? row.result?.sourceTag;
  return (
    <>
      <DialogHeader className="import-options-header">
        <DialogTitle>编辑轨迹信息</DialogTitle>
      </DialogHeader>
      <div className="import-options-body">
        {row.stage === "error" && detail && (
          <div className="import-file-error" role="note" aria-label="错误说明">
            <p className="font-medium">错误说明</p>
            <p>{detail}</p>
          </div>
        )}
        <div className="import-file-options">
          <label>
            导入名称
            <Input
              aria-label={`${row.file.name} 导入名称`}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <ImportTagPicker
            config={config}
            sourceTag={sourceTag}
            value={tag}
            onChange={setTag}
            pending={["queued", "uploading", "reading"].includes(row.stage)}
          />
        </div>
      </div>
      <div className="import-options-actions">
        <DialogClose asChild>
          <Button
            variant="default"
            disabled={!isRegisteredTag(config, tag ?? sourceTag)}
            onClick={() => onSave({ name, tag })}
          >
            保存
          </Button>
        </DialogClose>
      </div>
    </>
  );
}
