import { vi } from "vitest";
import * as trackdata from "../../dist/node/infrastructure/xml/trackdata.js";
import { addEntry } from "../../dist/node/infrastructure/archive/writer.js";

// Seed a historical archive using the pre-validation reader, then restore normal publication.
export function seedLegacySamples(...args: Parameters<typeof addEntry>) {
  const reader = vi
    .spyOn(trackdata, "readCheckedTrack")
    .mockImplementationOnce((doc) => ({
      data: trackdata.readTrackData(doc),
      samples: [],
    }));
  try {
    return addEntry(...args);
  } finally {
    reader.mockRestore();
  }
}
