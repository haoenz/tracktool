import { expect, it, vi } from "vitest";
import { createContext } from "../../dist/node/services/context.js";
import {
  planImportBatch,
  type ImportBatchPorts,
} from "../../dist/node/services/import-batch.js";
import { AppError } from "../../dist/node/domain/errors.js";

const config = { "track_tag.Default": ["徒步"], "track_tag.Train": ["火车"] };
const inspect: ImportBatchPorts["inspect"] = async (file, tag) => ({
  name: "2026-01-02 " + file + ".kml",
  tag: "徒步",
  sourceSha: "original",
  sha256: tag ? "edited" : "original",
});

it("keeps invalid rows in order without shifting the remaining duplicate decisions", async () => {
  const report = vi.fn();
  const plan: ImportBatchPorts["plan"] = async (entries, changes) => {
    expect(entries.map((e) => [e.source, e.sha256, e.category])).toEqual([
      ["b", "edited", "Train"],
    ]);
    expect(changes).toEqual([{ path: "b", sha256: "original", tag: "火车" }]);
    return [
      {
        status: "duplicate",
        reason: "重复",
        match: { id: "prior", active: true },
        duplicate: {
          kind: "current",
          filename: "b.kml",
          version: 1,
          hasMultipleVersions: false,
        },
      },
    ];
  };
  const batch = await planImportBatch(
    createContext({ config, mode: "plan", report }),
    ["a", "b"],
    {
      importFiles: [
        { path: "a", tag: "未知" },
        { path: "b", tag: "火车" },
      ],
    },
    { inspect, plan },
  );
  expect(batch.items).toMatchObject([
    { path: "a", status: "invalid", sourceTag: "徒步" },
    { path: "b", status: "duplicate", entryId: "prior" },
  ]);
  expect(batch.result?.exitCode).toBe(3);
  expect(report).toHaveBeenLastCalledWith({
    type: "progress",
    completed: 2,
    total: 2,
  });
});
it("reports conflicts during preview and refuses the whole batch on apply", async () => {
  const ports: ImportBatchPorts = {
    inspect,
    plan: async () => [
      { status: "new", reason: "新增" },
      { status: "conflict", reason: "冲突" },
    ],
  };
  const files = ["a", "b"];
  const plan = await planImportBatch(
    createContext({ config, mode: "plan" }),
    files,
    {},
    ports,
  );
  expect(plan.result).toBeUndefined();
  expect(plan.items[1]?.status).toBe("conflict");
  await expect(
    planImportBatch(createContext({ config }), files, {}, ports),
  ).rejects.toThrow("本批次未写入任何轨迹");
});
it("propagates cancellation without planning a partial batch", async () => {
  const plan = vi.fn();
  const error = new AppError("CANCELLED", "已取消");
  await expect(
    planImportBatch(
      createContext({ config }),
      ["a"],
      {},
      {
        inspect: async () => {
          throw error;
        },
        plan,
      },
    ),
  ).rejects.toBe(error);
  expect(plan).not.toHaveBeenCalled();
});
