import { queryOptions } from "@tanstack/react-query";
import type { Bootstrap } from "./map-types.js";

export const mapBootstrapQuery = queryOptions({
  queryKey: ["map-bootstrap"],
  // Bootstrap resources own the renderer lifetime. A failed prefetch must
  // also wait for explicit retry, especially after an expired session.
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  retryOnMount: false,
  queryFn: async ({ signal }) => {
    const { api } = await import("../api/api.js");
    return api<Bootstrap>("/api/bootstrap", undefined, signal);
  },
});
