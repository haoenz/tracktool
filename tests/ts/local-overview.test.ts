import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  localTile,
  startOverview,
  stopOverview,
} from "../../src/web/overview/local-overview.js";
import type { TileResult } from "../../src/web/overview/overview-messages.js";

const version = "a".repeat(32);
const catalog = {
  version,
  entries: [],
  fragments: {},
  archiveId: "archive",
  crs: "wgs84" as const,
};
const path = (x: number) => `/api/overview/tiles/${version}/8/${x}/70.pbf`;
const get = (x: number, signal = new AbortController().signal) =>
  localTile(path(x), signal);
const instances: FakeWorker[] = [];
class FakeWorker {
  postMessage = vi.fn();
  terminate = vi.fn();
  onmessage?: (event: { data: TileResult }) => void;
  onerror?: () => void;
  constructor() {
    instances.push(this);
  }
  get jobs() {
    return this.postMessage.mock.calls
      .map(([args]) => args)
      .filter((args) => "id" in args);
  }
  reply(index: number, bytes?: ArrayBuffer) {
    this.onmessage?.({ data: { id: this.jobs[index].id, bytes } });
  }
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("Worker", FakeWorker);
  startOverview(catalog);
});
afterEach(() => {
  stopOverview();
  instances.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shares pending tiles and isolates transferable response buffers across callers and cache hits", async () => {
  const worker = instances[0]!;
  const a = get(1),
    b = get(1);
  expect(worker.jobs).toHaveLength(1);
  worker.reply(0, Uint8Array.of(7, 9).buffer);
  const first = (await a)!;
  structuredClone(first, { transfer: [first] });
  expect(first.byteLength).toBe(0);
  expect([...new Uint8Array((await b)!)]).toEqual([7, 9]);
  expect([...new Uint8Array((await get(1))!)]).toEqual([7, 9]);
  expect(worker.jobs).toHaveLength(1);
});

it("cancels only after the last consumer leaves and discards late replies", async () => {
  const worker = instances[0]!;
  const one = new AbortController(),
    two = new AbortController();
  const a = get(1, one.signal),
    b = get(1, two.signal);
  one.abort();
  expect(await a).toBeUndefined();
  expect(worker.postMessage).not.toHaveBeenCalledWith({
    cancel: worker.jobs[0].id,
  });
  two.abort();
  expect(await b).toBeUndefined();
  expect(worker.postMessage).toHaveBeenCalledWith({
    cancel: worker.jobs[0].id,
  });
  const retry = get(1);
  worker.reply(0, Uint8Array.of(1).buffer);
  worker.reply(1, Uint8Array.of(2).buffer);
  expect([...new Uint8Array((await retry)!)]).toEqual([2]);
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds distinct requests, falls back on timeout and starts over on worker failure", async () => {
  const worker = instances[0]!;
  const requests = Array.from({ length: 16 }, (_, i) => get(i));
  const join = get(0);
  expect(await get(16)).toBeUndefined();
  worker.reply(0, Uint8Array.of(1).buffer);
  expect(await join).toEqual(await requests[0]);
  vi.advanceTimersByTime(1800);
  expect(
    (await Promise.all(requests)).slice(1).every((v) => v === undefined),
  ).toBe(true);
  const retry = get(2);
  expect(worker.jobs).toHaveLength(17);
  worker.onerror?.();
  expect(await retry).toBeUndefined();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  startOverview(catalog);
  const fresh = get(0);
  instances[1]!.reply(0);
  expect(await fresh).toBeUndefined();
});

it("evicts by byte budget and clears cached tiles when replacing the catalog", async () => {
  const worker = instances[0]!;
  for (let i = 0; i < 3; i++) {
    const tile = get(i);
    worker.reply(i, new ArrayBuffer(2 * 1024 * 1024));
    await tile;
  }
  const evicted = get(0);
  expect(worker.jobs).toHaveLength(4);
  startOverview({ ...catalog, version: "b".repeat(32) });
  expect(await evicted).toBeUndefined();
  expect(await get(2)).toBeUndefined();
  startOverview(catalog);
  const reloaded = get(2);
  expect(instances[2]!.jobs).toHaveLength(1);
  stopOverview();
  expect(await reloaded).toBeUndefined();
});
