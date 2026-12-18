// Unit vectors keep distance to a great-circle arc continuous across the date line and poles.
type Vector = [number, number, number];
const radians = Math.PI / 180;
export const earthRadiusMeters = 6371008.8;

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

export function unitVector(longitude: number, latitude: number): Vector {
  const lon = longitude * radians,
    lat = latitude * radians;
  return [
    Math.cos(lat) * Math.cos(lon),
    Math.cos(lat) * Math.sin(lon),
    Math.sin(lat),
  ];
}

/** Angular distance in radians to the finite arc. Antipodes have no unique shortest arc. */
export function arcDistance(a: Vector, b: Vector) {
  const normal = cross(a, b);
  const length = Math.hypot(...normal);
  if (length < 1e-14 && dot(a, b) < 0) return;
  const fromStart = cross(normal, a),
    pastEnd = cross(normal, b);
  return (point: Vector) => {
    const inside =
      length > 0 && dot(point, fromStart) >= 0 && dot(point, pastEnd) <= 0;
    return inside
      ? Math.asin(Math.min(1, Math.abs(dot(point, normal)) / length))
      : 2 *
          Math.asin(
            Math.min(1, Math.min(chord(point, a), chord(point, b)) / 2),
          );
  };
}

/** The adjacent points are retained when removing the half-open interval [start,end). */
export function maxDeviationMeters(
  start: number,
  end: number,
  at: (index: number) => [number, number],
) {
  const measure = arcDistance(
    unitVector(...at(start - 1)),
    unitVector(...at(end)),
  );
  if (!measure) return null;
  let maximum = 0;
  for (let i = start; i < end; i++)
    maximum = Math.max(maximum, measure(unitVector(...at(i))));
  return maximum * earthRadiusMeters;
}
