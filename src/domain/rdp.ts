// Unit vectors keep distance to a great-circle arc continuous across the date line and poles.
type Vector = [number, number, number];
const radians = Math.PI / 180;
const earthRadiusMeters = 6371008.8;

function dot(a: Vector, b: Vector) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}
function cross(a: Vector, b: Vector): Vector {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}
function chord(a: Vector, b: Vector) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** Iterative Ramer–Douglas–Peucker. A set bit retains the original sample at that index. */
export function rdpSamples(
  longitude: Float64Array,
  latitude: Float64Array,
  toleranceMeters: number,
) {
  const count = longitude.length;
  const keep = new Uint8Array(count);
  if (count <= 2 || toleranceMeters === 0) return keep.fill(1);
  const points: Vector[] = Array.from(longitude, (lon, i) => {
    const lat = latitude[i]! * radians;
    return [
      Math.cos(lat) * Math.cos(lon * radians),
      Math.cos(lat) * Math.sin(lon * radians),
      Math.sin(lat),
    ];
  });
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
    const a = points[first]!,
      b = points[last]!;
    const normal = cross(a, b);
    const length = Math.hypot(...normal);
    let split = -1;
    if (length < 1e-14 && dot(a, b) < 0) {
      // Antipodal endpoints do not define a unique arc; keep an interior waypoint.
      split = Math.floor((first + last) / 2);
    } else {
      const fromStart = cross(normal, a),
        pastEnd = cross(normal, b);
      let largest = tolerance;
      for (let i = first + 1; i < last; i++) {
        const point = points[i]!;
        const inside =
          length > 0 && dot(point, fromStart) >= 0 && dot(point, pastEnd) <= 0;
        const distance = inside
          ? Math.asin(Math.min(1, Math.abs(dot(point, normal)) / length))
          : 2 *
            Math.asin(
              Math.min(1, Math.min(chord(point, a), chord(point, b)) / 2),
            );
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
