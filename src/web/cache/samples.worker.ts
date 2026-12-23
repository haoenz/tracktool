import { cachedAnalysis, type AnalysisTask } from "./analysis-store.js";
import { detailGeometry } from "../../shared/overview-geometry.js";
import type { OverviewEntry } from "../../shared/overview.js";
import { readGeometry } from "./local-geometry.js";

export type SampleTask =
  { op: "geometry"; archive: string; entry: OverviewEntry } | AnalysisTask;
async function run(task: SampleTask) {
  const { archive, entry } = task;
  if (task.op === "geometry") {
    const geometry = await readGeometry(archive, entry);
    return geometry && { value: detailGeometry(entry.id, geometry) };
  }
  return cachedAnalysis(task);
}
self.onmessage = ({ data }: MessageEvent<SampleTask>) => {
  void run(data)
    .then((result) => self.postMessage(result))
    .catch(() => self.postMessage(undefined));
};
