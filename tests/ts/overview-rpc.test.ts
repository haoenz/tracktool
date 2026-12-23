import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import { OverviewWorker } from "../../dist/node/infrastructure/overview/rpc.js";

const tile = {
  op: "tile" as const,
  root: "",
  z: 0,
  x: 0,
  y: 0,
  fragments: [],
  indexTiles: 1,
};

afterEach(() => {
  vi.restoreAllMocks();
});

it("drops a cancelled overview request during initialization and runs the next one on the same worker", async () => {
  const sent = vi.spyOn(Worker.prototype, "postMessage");
  const stopped = vi.spyOn(Worker.prototype, "terminate");
  const rpc = new OverviewWorker();
  try {
    const controller = new AbortController();
    const first = rpc.call(tile, controller.signal);
    const next = rpc.call<Uint8Array>(tile);
    controller.abort();
    await expect(first).rejects.toMatchObject({ code: "CANCELLED" });
    expect((await next).byteLength).toBeGreaterThan(0);
    expect(sent.mock.calls.map(([message]) => message.id)).toEqual([2]);
    expect(stopped).not.toHaveBeenCalled();
  } finally {
    await rpc.close();
  }
  expect(stopped).toHaveBeenCalledOnce();
});

it("closes a starting overview worker without sending its pending command", async () => {
  const sent = vi.spyOn(Worker.prototype, "postMessage");
  const stopped = vi.spyOn(Worker.prototype, "terminate");
  const rpc = new OverviewWorker();
  const pending = expect(rpc.call(tile)).rejects.toMatchObject({
    code: "CANCELLED",
  });
  const done = rpc.close();
  expect(stopped).not.toHaveBeenCalled();
  await Promise.all([pending, done]);
  expect(sent).not.toHaveBeenCalled();
  expect(stopped).toHaveBeenCalledOnce();
});
