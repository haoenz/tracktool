export async function contentHash(data: ArrayBuffer) {
  if (!globalThis.crypto?.subtle) return;
  const actual = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(actual), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("");
}
