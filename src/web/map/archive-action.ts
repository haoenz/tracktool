import { lazy } from "react";
export const ArchiveAction = lazy(() =>
  import("../work/work-page.js").then((m) => ({ default: m.ArchiveWorkPage })),
);
