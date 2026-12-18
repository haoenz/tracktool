import {
  arcDistance,
  earthRadiusMeters,
  unitVector,
} from "../shared/arc-distance.js";

/** Iterative Ramer–Douglas–Peucker. A set bit retains the original sample at that index. */
export function rdpSamples(
  longitude: Float64Array,
  latitude: Float64Array,
  toleranceMeters: number,
) {
  const count = longitude.length;
  const keep = new Uint8Array(count);
  if (count <= 2 || toleranceMeters === 0) return keep.fill(1);
  const points = Array.from(longitude, (lon, i) =>
    unitVector(lon, latitude[i]!),
  );
  keep[0] = keep[count - 1] = 1;
  const tolerance = toleranceMeters / earthRadiusMeters;
  const stack: [number, number][] = [[0, count - 1]];
  // Balanced splits visit each sample about log2(count) times. Bound skewed
  // splits without exceeding the tolerance: unexamined intervals stay intact.
  let remaining = count * (1 + Math.ceil(Math.log2(count)));
  while (stack.length) {
    const [first, last] = stack.pop()!;
    if (last - first < 2) continue;
    const visits = last - first - 1;
    if (visits > remaining) {
      keep.fill(1, first, last + 1);
      continue;
    }
    remaining -= visits;
    const measure = arcDistance(points[first]!, points[last]!);
    let split = -1;
    if (!measure) {
      // Antipodal endpoints do not define a unique arc; keep an interior waypoint.
      split = Math.floor((first + last) / 2);
    } else {
      let largest = tolerance;
      for (let i = first + 1; i < last; i++) {
        const distance = measure(points[i]!);
        if (distance > largest) {
          largest = distance;
          split = i;
        }
      }
    }
    if (split >= 0) {
      keep[split] = 1;
      stack.push([first, split], [split, last]);
    }
  }
  return keep;
}
