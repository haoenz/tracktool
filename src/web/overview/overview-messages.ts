import type { GeometryCatalog } from "../../shared/packed.js";
export type Tile = { id: number; z: number; x: number; y: number };
export type OverviewRequest = GeometryCatalog | Tile | { cancel: number };
export type TileResult = { id: number; bytes?: ArrayBuffer };
