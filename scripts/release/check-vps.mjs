import { setTimeout as sleep } from "node:timers/promises";

const [archive, archiveId, revision, port = "8765"] = process.argv.slice(2);
const origin = `http://127.0.0.1:${Number(port)}`;
const signal = AbortSignal.timeout(45_000);
let page;
while (!page) {
  try {
    page = await fetch(origin + "/map", { signal });
  } catch (error) {
    if (error.cause?.code !== "ECONNREFUSED") throw error;
    await sleep(500, undefined, { signal });
  }
}
const token = (await page.text()).match(
  /name="tracktool-token" content="([^"]+)"/,
)?.[1];
if (!page.ok || !token) throw new Error("网页启动检查失败");

async function request(path, body) {
  const response = await fetch(origin + path, {
    method: body ? "POST" : "GET",
    headers: { "x-tracktool-token": token, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok)
    throw new Error(`归档检查失败 ${path}（HTTP ${response.status}）`);
  return response.json();
}

const work = await request("/api/work/bootstrap");
if (work.archive !== archive) throw new Error("服务使用的归档路径不符");
const summary = await request("/api/archive", { path: archive, summary: true });
if (
  summary.archiveId !== archiveId ||
  !Number.isSafeInteger(summary.revision) ||
  summary.revision < Number(revision)
)
  throw new Error("服务读取的归档身份或修订不符");
console.log(
  `已验证 VPS 主库，共 ${summary.count} 条轨迹，修订 ${summary.revision}`,
);
