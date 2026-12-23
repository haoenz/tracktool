import { cachedAnalysis } from "./analysis-store.js";
import { detailGeometry } from "../../shared/overview-geometry.js";
import { readGeometry } from "./local-geometry.js";
import type { SampleTask, SampleResponse } from "./sample-messages.js";
async function run(task: SampleTask): Promise<SampleResponse> {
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
