import { analyzeSamples } from "../shared/analyze-samples.js";
import { detailGeometry } from "../shared/overview-geometry.js";
import type { OverviewEntry } from "../shared/overview.js";
import type { SpeedMode, SpeedViewport } from "../shared/speed-chart.js";
import { readGeometry } from "./local-geometry.js";
import { readSamples } from "./sample-store.js";

export type SampleTask = { archive: string; entry: OverviewEntry } & (
  | { op: "geometry" }
  | { op: "analysis"; mode: SpeedMode; viewport?: SpeedViewport }
);
async function run(task: SampleTask) {
  const { archive, entry } = task;
  if (task.op === "geometry") {
    const geometry = await readGeometry(archive, entry);
    return geometry && detailGeometry(entry.id, geometry);
  }
  const data = await readSamples(
    archive,
    entry.sha256,
    task.mode === "auto" ? "all" : "analysis",
    true,
  );
  return data && analyzeSamples(data, task.mode, task.viewport);
}
self.onmessage = ({ data }: MessageEvent<SampleTask>) => {
  void run(data)
    .then((result) => self.postMessage(result))
    .catch(() => self.postMessage(undefined));
};
