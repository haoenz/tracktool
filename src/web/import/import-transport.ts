import { requestWorkTask, api } from "../api/api.js";
import { checkAccessResponse } from "../api/access-session.js";
import type { UploadResult, WorkTask } from "../../shared/work.js";
import type { Row } from "./import-rows.js";

const active = (task: WorkTask) => ["queued", "running"].includes(task.status);
// getRandomValues also works on LAN HTTP pages, where randomUUID is unavailable.
export function uploadId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function cleanup(row: Row) {
  if (!row.upload) return;
  try {
    await api(`/api/work/uploads/${row.upload}/cleanup`, {});
    row.upload = undefined;
    row.path = undefined;
  } catch {
    /* Active tasks and server expiration own any remaining temporary files. */
  }
}

export function createImportTransport({
  stopped,
  progress,
  publish,
  trackRequest,
}: {
  stopped: () => boolean;
  progress: (value: WorkTask["progress"]) => void;
  publish: () => void;
  trackRequest: (request: XMLHttpRequest) => void;
}) {
  async function settle(task: WorkTask, cancellable: boolean) {
    let next = task;
    progress(next.progress);
    while (active(next)) {
      if (cancellable && stopped() && !next.cancelRequested) {
        try {
          await api(`/api/work/tasks/${next.id}/cancel`, {
            revision: next.revision,
          });
        } catch {
          /* Retry cancellation with the latest revision. */
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      next = await requestWorkTask(`/api/work/tasks/${next.id}`);
      progress(next.progress);
    }
    return next;
  }
  async function send(row: Row) {
    await cleanup(row);
    if (stopped()) throw new Error("已取消");
    row.upload = uploadId();
    row.stage = "uploading";
    row.progress = 0;
    publish();
    return new Promise<UploadResult>((resolve, reject) => {
      const request = new XMLHttpRequest();
      trackRequest(request);
      request.open(
        "POST",
        `/api/work/uploads?name=${encodeURIComponent(row.file.name)}&id=${row.upload}`,
      );
      request.setRequestHeader(
        "X-Tracktool-Token",
        document.querySelector<HTMLMetaElement>('meta[name="tracktool-token"]')
          ?.content ?? "",
      );
      request.setRequestHeader("Content-Type", "application/octet-stream");
      request.setRequestHeader("X-Requested-With", "XMLHttpRequest");
      request.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          row.progress = Math.round((event.loaded / event.total) * 100);
          publish();
        }
      };
      request.onerror = () => reject(new Error("上传连接中断，请重试。"));
      request.onabort = () => reject(new Error("已取消"));
      request.onload = () => {
        try {
          checkAccessResponse(
            request.status,
            request.getResponseHeader("content-type"),
          );
          const result = JSON.parse(request.responseText) as UploadResult & {
            error?: { message: string };
          };
          if (request.status >= 200 && request.status < 300) resolve(result);
          else reject(new Error(result.error?.message ?? "上传失败，请重试。"));
        } catch (error) {
          reject(error);
        }
      };
      request.send(row.file);
    });
  }

  return { settle, send };
}
