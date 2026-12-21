export function recordedKilometersPerHour(rows?: string[]) {
  if (!rows) return;
  const speeds = Float64Array.from(
    rows,
    (row) => Number(row.slice(0, row.indexOf(","))) * 3.6,
  );
  return speeds.every(Number.isFinite) ? speeds : undefined;
}
