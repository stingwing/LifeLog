export interface ExportPoint {
  ts: number;
  lat: number;
  lon: number;
  altitude?: number | null;
}

const xml = (s: string) => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** GPX 1.1, one track. Opens in most mapping and fitness apps. */
export function toGpx(points: ExportPoint[], name = 'Location history'): string {
  const pts = points
    .map((p) => {
      const ele = p.altitude != null ? `<ele>${p.altitude}</ele>` : '';
      return `      <trkpt lat="${p.lat}" lon="${p.lon}">${ele}<time>${new Date(p.ts).toISOString()}</time></trkpt>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="LifeLog" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>${xml(name)}</name>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`;
}

/** KML with a timed track (gx:Track), which Google Earth can play back. */
export function toKml(points: ExportPoint[], name = 'Location history'): string {
  const when = points.map((p) => `        <when>${new Date(p.ts).toISOString()}</when>`).join('\n');
  const coords = points.map((p) => `        <gx:coord>${p.lon} ${p.lat} ${p.altitude ?? 0}</gx:coord>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">
  <Document>
    <name>${xml(name)}</name>
    <Placemark>
      <name>${xml(name)}</name>
      <gx:Track>
${when}
${coords}
      </gx:Track>
    </Placemark>
  </Document>
</kml>
`;
}
