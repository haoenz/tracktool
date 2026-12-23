import { expect, it } from "vitest";
import {
  completed,
  summarizeImport,
  validateFile,
  type Row,
} from "../../src/web/import/import-rows.js";

function row(stage: Row["stage"]): Row {
  const file = new File([""], "轨迹.KML");
  return { id: "a", file, name: file.name, stage, progress: 0 };
}
it("validates the selected KML and the name edited before upload", () => {
  const input = row("queued");
  expect(() => validateFile(input)).not.toThrow();
  expect(() => validateFile({ ...input, name: "../a.kml" })).toThrow(
    "路径分隔符",
  );
  expect(() =>
    validateFile({ ...input, file: new File([], "other.txt") }),
  ).toThrow("请选择 KML");
});
it("keeps a duplicate pending until the import plan finishes", () => {
  const duplicate = row("duplicate");
  expect(completed(duplicate)).toBe(false);
  expect(summarizeImport([duplicate], false, false).summary).toBe(
    "共1个文件，重复1个。",
  );
  duplicate.finished = true;
  expect(completed(duplicate)).toBe(true);
  expect(summarizeImport([duplicate], false, false).summary).toBe(
    "共1个文件，跳过重复1个。",
  );
});
it("keeps uploads locked while an import result needs confirmation", () => {
  const state = summarizeImport([row("uncertain"), row("ready")], false, true);
  expect(state).toMatchObject({ locked: true, ready: 1, uncertain: 1 });
  expect(state.summary).toContain("待确认1个");
});
