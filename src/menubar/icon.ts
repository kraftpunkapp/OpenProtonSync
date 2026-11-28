/**
 * The menu bar icon: the purple square and white arrows of the dashboard favicon, with a status
 * dot, drawn as a PNG without any image library.
 */

import { crc32, deflateSync } from 'node:zlib';

type Point = [number, number];
type Segment = [Point, Point];

const BACKGROUND = '#6d4aff';
const WHITE = '#ffffff';
const SIZE = 36; // pixels; at 144 dots per inch, 18 points in the menu bar
const SCALE = 64 / SIZE; // the 64 x 64 frame of the favicon
const DOT_X = 50;
const DOT_Y = 14;
const DOT_RADIUS = 10;
const DOT_RING = 2.5;
const STROKE_HALF_WIDTH = 2.75;

const chain = (points: Point[]): Segment[] => points.slice(1).map((point, i) => [points[i], point]);

/** The two arcs of radius 15 (clockwise) and the two arrow heads. */
function arrows(): Segment[] {
  const arcs: [Point, Point, Point][] = [
    [
      [32, 31],
      [17, 31],
      [44, 22],
    ],
    [
      [32, 33],
      [47, 33],
      [20, 42],
    ],
  ];
  const segments = arcs.flatMap(([[cx, cy], [x1, y1], [x2, y2]]) => {
    const start = Math.atan2(y1 - cy, x1 - cx);
    let end = Math.atan2(y2 - cy, x2 - cx);
    if (end < start) end += 2 * Math.PI;
    return chain(
      Array.from({ length: 25 }, (_, i): Point => {
        const angle = start + ((end - start) * i) / 24;
        return [cx + 15 * Math.cos(angle), cy + 15 * Math.sin(angle)];
      })
    );
  });
  const heads: Point[][] = [
    [
      [45, 13],
      [45, 23],
      [35, 23],
    ],
    [
      [19, 51],
      [19, 41],
      [29, 41],
    ],
  ];
  return segments.concat(heads.flatMap(chain));
}

function distance(x: number, y: number, [[ax, ay], [bx, by]]: Segment): number {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(x - ax - t * dx, y - ay - t * dy);
}

/** Share of the pixel covered, from its distance to the edge (negative inside). */
const cover = (outside: number) => Math.max(0, Math.min(1, 0.5 - outside / SCALE));

const rgbOf = (color: string) => [...Buffer.from(color.slice(1), 'hex')];

function chunk(kind: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(kind, 'latin1'), data]);
  const frame = Buffer.alloc(body.length + 8);
  frame.writeUInt32BE(data.length, 0);
  body.copy(frame, 4);
  frame.writeUInt32BE(crc32(body), body.length + 4);
  return frame;
}

function draw(dotColor: string): string {
  const segments = arrows();
  const rows: number[] = [];
  for (let py = 0; py < SIZE; py++) {
    rows.push(0); // PNG filter "none"
    for (let px = 0; px < SIZE; px++) {
      const x = (px + 0.5) * SCALE;
      const y = (py + 0.5) * SCALE;
      // Square from 2 to 62 with corners of radius 14
      const qx = Math.abs(x - 32) - 16;
      const qy = Math.abs(y - 32) - 16;
      let alpha = cover(
        Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 14
      );
      let rgb = rgbOf(BACKGROUND);
      const dot = Math.hypot(x - DOT_X, y - DOT_Y);
      const arrow = Math.min(...segments.map((segment) => distance(x, y, segment)));
      // On top: the arrows, the white ring of the dot, the dot
      const layers: [string, number][] = [
        [WHITE, cover(arrow - STROKE_HALF_WIDTH)],
        [WHITE, cover(dot - DOT_RADIUS - DOT_RING)],
        [dotColor, cover(dot - DOT_RADIUS)],
      ];
      for (const [color, part] of layers) {
        if (!part) continue;
        const total = part + alpha * (1 - part);
        const under = rgb;
        rgb = rgbOf(color).map((n, i) =>
          Math.round((n * part + under[i] * alpha * (1 - part)) / total)
        );
        alpha = total;
      }
      rows.push(...rgb, Math.round(alpha * 255));
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIZE, 0);
  header.writeUInt32BE(SIZE, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits, RGBA
  const density = Buffer.alloc(9);
  density.writeUInt32BE(5669, 0); // 144 dots per inch (Retina)
  density.writeUInt32BE(5669, 4);
  density.writeUInt8(1, 8);

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('pHYs', density),
    chunk('IDAT', deflateSync(Buffer.from(rows), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

const drawn = new Map<string, string>();

/** Base64 PNG of the icon with a dot of the given `#rrggbb` color. */
export function icon(dotColor: string): string {
  let png = drawn.get(dotColor);
  if (!png) drawn.set(dotColor, (png = draw(dotColor)));
  return png;
}
