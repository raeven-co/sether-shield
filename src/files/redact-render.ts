// Draws covers onto a page. The preview and the exported file both come from
// here, so what the user sees is exactly what leaves.
//   redact → a solid dark box (nothing to read, nothing to restore)
//   label  → the value's label, e.g. [Email 1], on the page's own background
//   decoy  → a stand-in value, e.g. another email, on the page's own background
// Covers are opaque fills, never blurs: blurred text can be read back.

import { fitText, type Box } from './ocr-core.js';

export type CoverAction = 'redact' | 'label' | 'decoy';

export interface Cover {
  boxes: Box[];
  action: CoverAction;
  /** Text drawn into the first box (labels and decoys). */
  text: string;
}

const FONT = 'Arial, Helvetica, sans-serif';
const DARK = '#111111';

/** Background under a box: the median colour of a thin ring just outside it.
 *  Cached per box: reading pixels on every redraw would be slow. */
const ringCache = new WeakMap<Box, [number, number, number]>();
function background(src: CanvasRenderingContext2D, b: Box): [number, number, number] {
  const hit = ringCache.get(b);
  if (hit) return hit;
  const { width, height } = src.canvas;
  const x0 = Math.max(0, Math.floor(b.x0) - 3);
  const y0 = Math.max(0, Math.floor(b.y0) - 3);
  const x1 = Math.min(width, Math.ceil(b.x1) + 3);
  const y1 = Math.min(height, Math.ceil(b.y1) + 3);
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  const data = src.getImageData(x0, y0, w, h).data;
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const ring = x < 2 || y < 2 || x >= w - 2 || y >= h - 2;
      if (!ring) continue;
      const i = (y * w + x) * 4;
      rs.push(data[i] ?? 255);
      gs.push(data[i + 1] ?? 255);
      bs.push(data[i + 2] ?? 255);
    }
  }
  const median = (v: number[]): number => v.sort((a, c) => a - c)[v.length >> 1] ?? 255;
  const colour: [number, number, number] = [median(rs), median(gs), median(bs)];
  ringCache.set(b, colour);
  return colour;
}

/** Copy `source` into `target` and draw every cover on top. */
export function drawCovers(source: HTMLCanvasElement, target: HTMLCanvasElement, covers: readonly Cover[]): void {
  if (target.width !== source.width) target.width = source.width;
  if (target.height !== source.height) target.height = source.height;
  const ctx = target.getContext('2d');
  const src = source.getContext('2d', { willReadFrequently: true });
  if (!ctx || !src) return;
  ctx.drawImage(source, 0, 0);
  for (const cover of covers) {
    cover.boxes.forEach((b, i) => {
      const w = b.x1 - b.x0;
      const h = b.y1 - b.y0;
      if (w <= 0 || h <= 0) return;
      if (cover.action === 'redact') {
        ctx.fillStyle = DARK;
        ctx.fillRect(b.x0, b.y0, w, h);
        return;
      }
      const [r, g, bl] = background(src, b);
      ctx.fillStyle = `rgb(${r},${g},${bl})`;
      ctx.fillRect(b.x0, b.y0, w, h);
      if (i > 0 || !cover.text) return;
      // Dark text on a light background, light on dark.
      const light = 0.299 * r + 0.587 * g + 0.114 * bl > 140;
      const fit = fitText(cover.text, b, (t, size) => {
        ctx.font = `${size}px ${FONT}`;
        return ctx.measureText(t).width;
      });
      ctx.font = `${fit.size}px ${FONT}`;
      ctx.fillStyle = light ? '#1f2937' : '#f9fafb';
      ctx.textBaseline = 'middle';
      ctx.fillText(fit.text, b.x0 + Math.max(1, w * 0.02), b.y0 + h / 2);
    });
  }
}
