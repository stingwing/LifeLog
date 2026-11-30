import type { Point } from './db.ts';

export function toGpx(points: Point[]): string {
  const pts = points
    .map((p) => {
      const ele = p.altitude != null ? `<ele>${p.altitude}</ele>` : '';
      return `      <trkpt lat="${p.lat}" lon="${p.lon}">${ele}<time>${new Date(p.ts).toISOString()}</time></trkpt>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="LocationTracking" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>Location history</name>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`;
}
