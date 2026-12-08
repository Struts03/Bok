/**
 * Metod för foton och inskannade PDF:er: OCR med Tesseract (svenska), som ger ett textlager
 * med positioner. Samma svenska fältregler som för PDF:ens textlager körs sedan på det, men
 * som en egen metod ("ocr"). Tillsammans med LLM-steget blir det två oberoende metoder, och
 * då kan ett fotat kvitto gå automatiskt när de är överens.
 *
 * Kräver programmen tesseract (med språket swe) och, för inskannade PDF:er, pdftoppm.
 * ImageMagick (convert) används om det finns, för att vända foton rätt efter EXIF.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseWithRules } from './rules.js';
import { toLines, type BBox, type Segment, type TextLayer } from './textlayer.js';
import type { Candidate, FieldName, MethodResult } from './types.js';

const run = promisify(execFile);
export const OCR_METHOD = 'ocr';
/** Ord som Tesseract är osäker på sänker fältets säkerhet. Över det här räknas ordet som säkert. */
const WORD_SURE = 85;
/** Upplösning när en inskannad PDF görs om till bild. */
const DPI = 300;
const TIMEOUT_MS = 60_000;

export interface Ocr {
  /** Textlager för en bild eller inskannad PDF, eller null om filtypen inte går att läsa. */
  read(file: { mime: string; bytes: Buffer }, pageSizes?: Array<{ width: number; height: number }>): Promise<OcrLayer | null>;
}

export interface OcrLayer extends TextLayer {
  /** Säkerhet per segment, 0–100 (lägsta ordet). */
  conf: Map<Segment, number>;
}

interface Word { page: number; block: number; par: number; line: number; left: number; top: number; width: number; height: number; conf: number; text: string }

/** Tesseract som körs som program. available() säger om det finns installerat. */
export class TesseractOcr implements Ocr {
  constructor(private lang = 'swe+eng') {}

  static async available(lang = 'swe'): Promise<boolean> {
    try {
      const { stdout, stderr } = await run('tesseract', ['--list-langs'], { timeout: 10_000 });
      return `${stdout}\n${stderr}`.split(/\s+/).includes(lang);
    } catch {
      return false;
    }
  }

  async read(file: { mime: string; bytes: Buffer }, pageSizes?: Array<{ width: number; height: number }>): Promise<OcrLayer | null> {
    const dir = await mkdtemp(join(tmpdir(), 'ocr-'));
    try {
      const images: string[] = [];
      if (file.mime === 'application/pdf') {
        await writeFile(join(dir, 'in.pdf'), file.bytes);
        await run('pdftoppm', ['-r', String(DPI), '-l', '10', '-png', join(dir, 'in.pdf'), join(dir, 'p')], { timeout: TIMEOUT_MS });
        images.push(...(await readdir(dir)).filter((f) => f.startsWith('p') && f.endsWith('.png')).sort().map((f) => join(dir, f)));
      } else if (/^image\/(jpeg|png|webp|tiff|gif|bmp)$/.test(file.mime)) {
        const raw = join(dir, 'in.img');
        await writeFile(raw, file.bytes);
        images.push(await upright(raw, join(dir, 'in.png')));
      } else {
        return null; // t.ex. HEIC, som Tesseract inte kan läsa
      }
      const words: Word[] = [];
      const sizes: Array<{ w: number; h: number }> = [];
      for (const [i, img] of images.entries()) {
        const { stdout } = await run('tesseract', [img, 'stdout', '-l', this.lang, '--psm', '4', 'tsv'], { timeout: TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024 });
        const page = parseTsv(stdout, i + 1);
        words.push(...page.words);
        sizes.push(page.size);
      }
      return wordsToLayer(words, sizes, pageSizes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/** Vänder fotot rätt efter EXIF om ImageMagick finns. Annars används originalet. */
async function upright(input: string, output: string): Promise<string> {
  try {
    await run('convert', [input, '-auto-orient', '-colorspace', 'Gray', '-deskew', '40%', '+repage', output], { timeout: TIMEOUT_MS });
    return output;
  } catch {
    return input;
  }
}

export function parseTsv(tsv: string, page: number): { words: Word[]; size: { w: number; h: number } } {
  const words: Word[] = [];
  let size = { w: 0, h: 0 };
  for (const line of tsv.split('\n').slice(1)) {
    const c = line.split('\t');
    if (c.length < 12) continue;
    const [level, , block, par, ln, , left, top, width, height, conf, ...rest] = c;
    if (level === '1') size = { w: Number(width), h: Number(height) };
    const text = rest.join('\t').trim();
    if (level !== '5' || !text) continue;
    words.push({ page, block: Number(block), par: Number(par), line: Number(ln), left: Number(left), top: Number(top), width: Number(width), height: Number(height), conf: Number(conf), text });
  }
  return { words, size };
}

/** OCR delar ibland belopp: "349, 00" → "349,00", "1 234 ,50" → "1 234,50". */
export function normalizeOcrText(s: string): string {
  return s.replace(/(\d)\s*([,.])\s+(\d{2})(?!\d)/g, '$1$2$3').replace(/(\d)\s+([,.])(\d{2})(?!\d)/g, '$1$2$3');
}

/**
 * Ord till textlager i punkter. För en PDF används sidans verkliga storlek. För ett foto
 * skalas bilden så att vanlig text blir ungefär 9 punkter hög, eftersom fältreglerna
 * räknar avstånd i punkter.
 */
export function wordsToLayer(words: Word[], sizes: Array<{ w: number; h: number }>, pageSizes?: Array<{ width: number; height: number }>): OcrLayer {
  const heights = words.map((w) => w.height).sort((a, b) => a - b);
  const median = heights[Math.floor(heights.length / 2)] ?? 30;
  const scaleFor = (page: number) => {
    const ps = pageSizes?.[page - 1];
    const px = sizes[page - 1];
    return ps && px?.w ? ps.width / px.w : 9 / median;
  };
  const pages = sizes.map((s, i) => ({ width: s.w * scaleFor(i + 1), height: s.h * scaleFor(i + 1) }));

  // Ord på samma rad hos Tesseract blir en textbit, utom där mellanrummet är brett (en kolumn).
  const groups = new Map<string, Word[]>();
  for (const w of words) {
    const k = `${w.page}/${w.block}/${w.par}/${w.line}`;
    groups.set(k, [...(groups.get(k) ?? []), w]);
  }
  const segments: Segment[] = [];
  const conf = new Map<Segment, number>();
  for (const ws of groups.values()) {
    ws.sort((a, b) => a.left - b.left);
    const lineH = Math.max(...ws.map((w) => w.height));
    let cur: Word[] = [];
    const flush = () => {
      if (!cur.length) return;
      const s = scaleFor(cur[0]!.page);
      const x0 = Math.min(...cur.map((w) => w.left)), y0 = Math.min(...cur.map((w) => w.top));
      const x1 = Math.max(...cur.map((w) => w.left + w.width)), y1 = Math.max(...cur.map((w) => w.top + w.height));
      const seg: Segment = {
        page: cur[0]!.page, text: normalizeOcrText(cur.map((w) => w.text).join(' ')),
        bbox: [x0 * s, y0 * s, x1 * s, y1 * s] as BBox, size: (y1 - y0) * s,
      };
      segments.push(seg);
      conf.set(seg, Math.min(...cur.map((w) => w.conf)));
      cur = [];
    };
    for (const w of ws) {
      const prev = cur[cur.length - 1];
      if (prev && w.left - (prev.left + prev.width) > 1.8 * lineH) flush();
      cur.push(w);
    }
    flush();
  }
  alignBaselines(segments);
  const lines = toLines(segments);
  return { pages, segments, lines, conf, charCount: segments.reduce((n, s) => n + s.text.replace(/\s/g, '').length, 0) };
}

/**
 * Ett foto är sällan helt rakt, så en etikett och dess belopp kan hamna några punkter isär i
 * höjdled. Textbitar som överlappar till mer än hälften i höjdled får samma underkant, så att
 * fältreglerna ser dem på samma rad.
 */
function alignBaselines(segments: Segment[]): void {
  const sorted = [...segments].sort((a, b) => a.page - b.page || a.bbox[1] - b.bbox[1]);
  for (const [i, a] of sorted.entries()) {
    for (const b of sorted.slice(i + 1)) {
      if (b.page !== a.page || b.bbox[1] > a.bbox[3]) break;
      const overlap = Math.min(a.bbox[3], b.bbox[3]) - Math.max(a.bbox[1], b.bbox[1]);
      const disjointX = b.bbox[0] >= a.bbox[2] || a.bbox[0] >= b.bbox[2];
      if (disjointX && overlap > 0.5 * Math.min(a.bbox[3] - a.bbox[1], b.bbox[3] - b.bbox[1])) {
        const bottom = Math.max(a.bbox[3], b.bbox[3]);
        a.bbox = [a.bbox[0], a.bbox[1], a.bbox[2], bottom];
        b.bbox = [b.bbox[0], b.bbox[1], b.bbox[2], bottom];
      }
    }
  }
}

/** Fältreglerna på OCR-texten. Säkerheten sänks där Tesseract var osäker på orden. */
export function parseOcr(layer: OcrLayer, opts: { clientOrgnr?: string } = {}): MethodResult {
  const r = parseWithRules(layer, opts);
  const fields: Partial<Record<FieldName, Candidate>> = {};
  for (const [name, c] of Object.entries(r.fields) as Array<[FieldName, Candidate]>) {
    const seg = c.bbox ? segmentAt(layer, c.page ?? 1, c.bbox) : undefined;
    const wordConf = seg ? layer.conf.get(seg) ?? 0 : 100;
    fields[name] = { ...c, confidence: wordConf >= WORD_SURE ? c.confidence : Math.min(c.confidence, Math.max(0, wordConf) / 100) };
  }
  return { ...r, method: OCR_METHOD, fields, notes: [...r.notes] };
}

function segmentAt(layer: TextLayer, page: number, b: BBox): Segment | undefined {
  const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2;
  return layer.segments.find((s) => s.page === page && cx >= s.bbox[0] - 1 && cx <= s.bbox[2] + 1 && cy >= s.bbox[1] - 1 && cy <= s.bbox[3] + 1);
}
