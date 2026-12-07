/**
 * Läser PDF:ens textlager med position. Ingen OCR: en inskannad PDF utan textlager ger tom text
 * och tolkas då bara av LLM-steget, vilket aldrig räcker för automatisk bokföring.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

/** [x0, y0, x1, y1] i punkter, origo uppe till vänster på sidan. */
export type BBox = [number, number, number, number];

export interface Segment {
  page: number;
  text: string;
  bbox: BBox;
  /** Teckenhöjd i punkter. Används för att hitta rubriker. */
  size: number;
}

export interface TextLine {
  page: number;
  text: string;
  bbox: BBox;
  segments: Segment[];
}

export interface TextLayer {
  pages: Array<{ width: number; height: number }>;
  segments: Segment[];
  lines: TextLine[];
  /** Antal tecken som inte är blanksteg. Under en gräns räknas PDF:en som inskannad. */
  charCount: number;
}

const require = createRequire(import.meta.url);
const fontDir = pathToFileURL(join(dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts') + '/').href;

const SAME_LINE = 3; // punkter
const MERGE_GAP = 0.6; // del av teckenhöjden

export async function readTextLayer(bytes: Uint8Array): Promise<TextLayer> {
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), // pdfjs tar över bufferten, så skicka en kopia
    standardFontDataUrl: fontDir,
    disableFontFace: true,
    verbosity: 0,
  });
  const pdf = await task.promise;
  try {
    const pages: TextLayer['pages'] = [];
    const segments: Segment[] = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const [, , w, h] = page.view as [number, number, number, number];
      pages.push({ width: w, height: h });
      const tc = await page.getTextContent();
      const raw: Segment[] = [];
      for (const it of tc.items) {
        if (!('str' in it) || !it.str.trim()) continue;
        const [a, b, , , e, f] = it.transform as number[];
        const size = Math.hypot(a!, b!) || it.height;
        raw.push({ page: p, text: it.str, size, bbox: [e!, h - f! - size, e! + it.width, h - f!] });
      }
      segments.push(...mergeRuns(raw));
    }
    const lines = toLines(segments);
    return { pages, segments, lines, charCount: segments.reduce((n, s) => n + s.text.replace(/\s/g, '').length, 0) };
  } finally {
    await task.destroy();
  }
}

/** Slår ihop textbitar som står tätt intill varandra på samma rad. Stora mellanrum (kolumner) behålls. */
function mergeRuns(items: Segment[]): Segment[] {
  const sorted = [...items].sort((a, b) => a.bbox[3] - b.bbox[3] || a.bbox[0] - b.bbox[0]);
  const out: Segment[] = [];
  for (const s of sorted) {
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev.bbox[3] - s.bbox[3]) < SAME_LINE && s.bbox[0] - prev.bbox[2] < MERGE_GAP * Math.max(prev.size, s.size) && s.bbox[0] >= prev.bbox[0]) {
      const gap = s.bbox[0] - prev.bbox[2];
      prev.text += (gap > 0.15 * s.size && !prev.text.endsWith(' ') && !s.text.startsWith(' ') ? ' ' : '') + s.text;
      prev.bbox = [prev.bbox[0], Math.min(prev.bbox[1], s.bbox[1]), Math.max(prev.bbox[2], s.bbox[2]), Math.max(prev.bbox[3], s.bbox[3])];
      prev.size = Math.max(prev.size, s.size);
    } else {
      out.push({ ...s, text: s.text, bbox: [...s.bbox] as BBox });
    }
  }
  for (const s of out) s.text = s.text.replace(/\s+/g, ' ').trim();
  return out;
}

function toLines(segments: Segment[]): TextLine[] {
  const lines: TextLine[] = [];
  for (const s of segments) {
    const l = lines.find((x) => x.page === s.page && Math.abs(x.bbox[3] - s.bbox[3]) < SAME_LINE);
    if (l) {
      l.segments.push(s);
      l.bbox = [Math.min(l.bbox[0], s.bbox[0]), Math.min(l.bbox[1], s.bbox[1]), Math.max(l.bbox[2], s.bbox[2]), Math.max(l.bbox[3], s.bbox[3])];
    } else {
      lines.push({ page: s.page, text: '', bbox: [...s.bbox] as BBox, segments: [s] });
    }
  }
  for (const l of lines) {
    l.segments.sort((a, b) => a.bbox[0] - b.bbox[0]);
    l.text = l.segments.map((s) => s.text).join('   ');
  }
  return lines.sort((a, b) => a.page - b.page || a.bbox[3] - b.bbox[3]);
}

/** Ungefärlig ruta för en delsträng i ett segment, proportionellt mot teckenpositionen. */
export function subBox(s: Segment, start: number, length: number): BBox {
  const n = Math.max(s.text.length, 1);
  const w = s.bbox[2] - s.bbox[0];
  return [s.bbox[0] + (w * start) / n, s.bbox[1], s.bbox[0] + (w * (start + length)) / n, s.bbox[3]];
}

/** Texten som LLM-steget får, med sidnummer så att citat kan spåras tillbaka. */
export function layerAsText(layer: TextLayer): string {
  return layer.lines.map((l) => `[s${l.page}] ${l.text}`).join('\n');
}

/**
 * Hittar ett citat i textlagret. Blanksteg och versaler spelar ingen roll.
 * Ger sida och ruta, eller null om citatet inte finns ordagrant.
 */
export function locate(layer: TextLayer, quote: string, page?: number): { page: number; bbox: BBox; text: string } | null {
  const q = quote.toLowerCase().replace(/\s+/g, '');
  if (q.length < 1) return null;
  const pool = page ? [...layer.segments.filter((s) => s.page === page), ...layer.segments.filter((s) => s.page !== page)] : layer.segments;
  for (const s of pool) {
    const compact = s.text.toLowerCase().replace(/\s+/g, '');
    const i = compact.indexOf(q);
    if (i < 0) continue;
    // Räkna om index i den komprimerade texten till index i originaltexten.
    const map: number[] = [];
    [...s.text].forEach((ch, idx) => { if (!/\s/.test(ch)) map.push(idx); });
    const start = map[i]!;
    const end = map[i + q.length - 1]! + 1;
    return { page: s.page, bbox: subBox(s, start, end - start), text: s.text };
  }
  // Citat som spänner över flera segment på samma rad.
  for (const l of layer.lines) {
    if (page && l.page !== page) continue;
    if (l.text.toLowerCase().replace(/\s+/g, '').includes(q)) return { page: l.page, bbox: l.bbox, text: l.text };
  }
  return null;
}
