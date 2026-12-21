export const directOrigins = [
  "https://a.tile.opentopomap.org",
  "https://a.tiles.openrailwaymap.org",
  "https://ecn.dynamic.t0.tiles.virtualearth.net",
  "https://map0.qhimg.com",
  "https://mt0.google.com",
  "https://openinframap.org",
  "https://p0.map.gtimg.com",
  "https://rt0.map.gtimg.com",
  "https://services.arcgisonline.com",
  "https://t.ssl.ak.dynamic.tiles.virtualearth.net",
  "https://t0.tianditu.gov.cn",
  "https://tile.openstreetmap.org",
  "https://tiles.openrailwaymap.org",
  "https://tiles.openseamap.org",
  "https://tileserver.memomaps.de",
  "https://webst01.is.autonavi.com",
  "https://wprd01.is.autonavi.com",
];
export function tileUrl(
  source: { url: string },
  z: number,
  x: number,
  y: number,
): string {
  let quadkey = "";
  for (let i = z - 1; i >= 0; i--)
    quadkey += String(((x >> i) & 1) + 2 * ((y >> i) & 1));
  const inverted = 2 ** z - 1 - y;
  const values: Record<string, string | number> = {
    x,
    y,
    z,
    quadkey,
    galileo: "Galileo".slice(0, (3 * x + y) % 8),
    y_tms: inverted,
    x16: Math.floor(x / 16),
    y_tms16: Math.floor(inverted / 16),
  };
  return source.url.replace(/\{([a-z0-9_]+)\}/g, (_, name: string) =>
    String(values[name]),
  );
}
