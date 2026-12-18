import { createHash } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import { namespaces, withDocument } from "./document.js";
import { readCheckedTrack } from "./trackdata.js";

// Only compared within one import plan. Use the reader's exact numeric arrays,
// including missing heights and integer microseconds, without rounding for display.
export function trackFingerprint(bytes: Uint8Array, tag?: string) {
  try {
    return withDocument(bytes, (doc) => {
      const { data, samples } = readCheckedTrack(doc);
      if (!samples.length) return;
      const hash = createHash("sha256");
      const write = (value: unknown) =>
        hash.update(JSON.stringify(value)).update("\n");
      write(tag ?? data.track_tags);
      let index = 0;
      for (const track of data.tracks) {
        for (const segment of track.segments) {
          const { count, columns } = samples[index++]!;
          const { kind, longitude, latitude, altitude, time_us } = segment;
          // The header fixes the boundaries of each binary column.
          write([kind, count, !!altitude, !!time_us]);
          hash.update(longitude).update(latitude);
          if (altitude) hash.update(altitude);
          if (time_us) hash.update(time_us);
          for (const { field, rows } of columns) {
            if (field === "时间戳") continue;
            write(field);
            for (const row of rows) {
              if (field === "GxTrackExtendedData") {
                const [speed, accuracy, ...extra] = row.split(",");
                write([Number(speed), Number(accuracy), ...extra]);
              } else write(row.trim());
            }
          }
        }
      }
      // Pause logs belong to their own segments, including empty slots between logs.
      const ns = { ...namespaces, kml: doc.root.namespaceUri };
      for (const node of doc.find("//gx:Track | //kml:LineString", ns)) {
        const logs = node.find(
          "./kml:ExtendedData/kml:Data[@name='PauseTimes']/kml:value | ./gx:ExtendedData/kml:Data[@name='PauseTimes']/kml:value",
          ns,
        );
        write(logs.map((v) => v.content.trim()));
      }
      return hash.digest("hex");
    });
  } catch (error) {
    // Legacy ZIP entries can be opaque. Two unreadable inputs never prove equality.
    if (error instanceof AppError && error.code === "USER_INPUT") return;
    throw error;
  }
}
