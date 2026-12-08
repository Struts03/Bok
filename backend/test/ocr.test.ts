import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import type { LlmExtractor, LlmInvoice } from '../src/extraction/llm.js';
import { normalizeOcrText, parseOcr, parseTsv, TesseractOcr, wordsToLayer, type Ocr, type OcrLayer } from '../src/extraction/ocr.js';
import { extractDocument } from '../src/extraction/pipeline.js';
import { receiptPdf } from './fixtures/pdfs.js';

const run = promisify(execFile);
const CLIENT = '559100-1002';
const HAS_TESSERACT = await TesseractOcr.available();

type W = Parameters<typeof wordsToLayer>[0][number];
/** Ett ord i pixlar på en rad hos Tesseract. */
const w = (line: number, left: number, top: number, text: string, conf = 96, width = text.length * 18): W =>
  ({ page: 1, block: 1, par: 1, line, left, top, width, height: 30, conf, text });

/** Kvittot som ett snett foto: beloppen ligger 25 px lägre än sina etiketter. */
function skewedReceipt(totalConf = 96): W[] {
  return [
    w(1, 100, 100, 'Hörnets'), w(1, 240, 100, 'Järn'), w(1, 330, 100, '&'), w(1, 360, 100, 'Färg'), w(1, 450, 100, 'AB'),
    w(2, 100, 150, 'Org.nr'), w(2, 220, 150, '556720-4416'),
    w(3, 300, 230, 'KVITTO'),
    w(4, 100, 300, 'Kvittonr:'), w(4, 270, 300, '88213'),
    w(5, 100, 350, 'Datum:'), w(5, 230, 350, '2026-12-04'),
    w(6, 100, 500, 'Totalt'), w(7, 700, 512, '349,', totalConf, 72), w(7, 780, 512, '00', totalConf, 36),
    w(8, 100, 560, 'Moms'), w(8, 200, 560, '25'), w(8, 250, 560, '%'), w(9, 710, 572, '69,80'),
    w(10, 100, 620, 'Netto'), w(11, 700, 632, '279,20'),
  ];
}

const facts = (r: object) => (r as { facts?: Record<string, unknown> }).facts;

describe('OCR: från Tesseracts ord till fält', () => {
  it('läser Tesseracts TSV', () => {
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      '1\t1\t0\t0\t0\t0\t0\t0\t1200\t2400\t-1\t',
      '4\t1\t1\t1\t1\t0\t100\t100\t300\t30\t-1\t',
      '5\t1\t1\t1\t1\t1\t100\t100\t120\t30\t96.5\tTotalt',
      '5\t1\t1\t1\t1\t2\t700\t100\t100\t30\t91\t349,00',
      '5\t1\t1\t1\t1\t3\t820\t100\t10\t30\t-1\t ',
    ].join('\n');
    const { words, size } = parseTsv(tsv, 1);
    expect(size).toEqual({ w: 1200, h: 2400 });
    expect(words.map((x) => [x.text, x.conf, x.left])).toEqual([['Totalt', 96.5, 100], ['349,00', 91, 700]]);
  });

  it('lagar belopp som OCR delat', () => {
    expect(normalizeOcrText('Totalt 349, 00')).toBe('Totalt 349,00');
    expect(normalizeOcrText('Summa 1 234 ,50 kr')).toBe('Summa 1 234,50 kr');
    expect(normalizeOcrText('Datum 2026-12-04')).toBe('Datum 2026-12-04');
    expect(normalizeOcrText('Moms 25 % 69,80')).toBe('Moms 25 % 69,80');
  });

  it('delar en rad vid breda mellanrum och lägger etikett och belopp på samma rad trots snett foto', () => {
    const layer = wordsToLayer(skewedReceipt(), [{ w: 1200, h: 2400 }]);
    const texts = layer.segments.map((s) => s.text);
    expect(texts).toContain('Hörnets Järn & Färg AB');
    expect(texts).toContain('349,00');
    const total = layer.segments.find((s) => s.text === 'Totalt')!;
    const amount = layer.segments.find((s) => s.text === '349,00')!;
    expect(amount.bbox[3]).toBe(total.bbox[3]);
    // Vanlig text skalas till ungefär 9 punkter.
    expect(total.size).toBeCloseTo(9, 0);
  });

  it('regler på OCR-lagret ger kvittots belopp, som metod ocr', () => {
    const r = parseOcr(wordsToLayer(skewedReceipt(), [{ w: 1200, h: 2400 }]), { clientOrgnr: CLIENT });
    expect(r.method).toBe('ocr');
    const v = Object.fromEntries(Object.entries(r.fields).map(([k, c]) => [k, c!.value]));
    expect(v).toMatchObject({ totalOre: '34900', vatOre: '6980', netOre: '27920', supplierOrgnr: '556720-4416', invoiceDate: '2026-12-04' });
  });

  it('ett ord som Tesseract är osäker på sänker fältets säkerhet', () => {
    const r = parseOcr(wordsToLayer(skewedReceipt(52), [{ w: 1200, h: 2400 }]), { clientOrgnr: CLIENT });
    expect(r.fields.totalOre!.confidence).toBe(0.52);
    expect(r.fields.vatOre!.confidence).toBeGreaterThan(0.9);
  });

  it('en PDF-sida skalas till sidans verkliga storlek', () => {
    const layer = wordsToLayer(skewedReceipt(), [{ w: 1200, h: 2400 }], [{ width: 300, height: 600 }]);
    expect(layer.pages).toEqual([{ width: 300, height: 600 }]);
    expect(layer.segments.find((s) => s.text === 'Totalt')!.bbox[0]).toBe(25);
  });
});

/** OCR som svarar med ett färdigt lager, så att pipelinen kan provas utan Tesseract. */
class FakeOcr implements Ocr {
  calls = 0;
  constructor(private layer: OcrLayer | null) {}
  async read() {
    this.calls++;
    return this.layer;
  }
}

/** En LLM som läst samma kvitto. */
const receiptAnswer = (patch: Partial<LlmInvoice> = {}): LlmInvoice => {
  const f = (value: string) => ({ value, quote: value, page: 1 });
  return {
    docType: 'receipt', supplierName: f('Hörnets Järn & Färg AB'), supplierOrgnr: f('556720-4416'), buyerOrgnr: null,
    invoiceNo: f('88213'), creditForInvoiceNo: null, invoiceDate: f('2026-12-04'), dueDate: null, currency: 'SEK',
    net: f('279,20'), vat: f('69,80'), total: f('349,00'), vatRates: [25], bankgiro: null, ocr: null, notes: null, ...patch,
  };
};
class FakeLlm implements LlmExtractor {
  readonly name = 'llm';
  texts: Array<string | undefined> = [];
  constructor(private answer: LlmInvoice) {}
  async extract(input: { text?: string }) {
    this.texts.push(input.text);
    return this.answer;
  }
}

const photo = { mime: 'image/jpeg', bytes: Buffer.from('foto') };
const confOf = (r: Awaited<ReturnType<typeof extractDocument>>, name: string) => Math.min(...r.sources.filter((s) => s.name === name).map((s) => s.confidence));

describe('OCR i tolkningen', () => {
  it('foto med OCR och LLM som är eniga: två metoder, säkra fält med plats i bilden', async () => {
    const llm = new FakeLlm(receiptAnswer());
    const r = await extractDocument(photo, { clientOrgnr: CLIENT, ocr: new FakeOcr(wordsToLayer(skewedReceipt(), [{ w: 1200, h: 2400 }])), llm });
    expect(r.methods).toEqual(['ocr', 'llm']);
    expect(r).toMatchObject({ kind: 'invoice', docType: 'receipt' });
    expect(facts(r)).toMatchObject({ totalOre: 34900, vatOre: 6980, netOre: 27920 });
    for (const f of ['totalOre', 'vatOre', 'invoiceDate', 'supplierOrgnr']) expect(confOf(r, f)).toBeGreaterThanOrEqual(0.9);
    // LLM-svarets citat har hittats i OCR-lagret och fått plats i bilden.
    expect(r.sources.find((s) => s.name === 'totalOre' && s.method === 'llm')!.bbox).toBeDefined();
    expect(r.sources.find((s) => s.name === 'totalOre' && s.method === 'ocr')!.bbox).toBeDefined();
    expect(r.pageSizes).toEqual([{ width: 360, height: 720 }]);
    // OCR-texten skickas inte till LLM-steget: metoderna ska vara oberoende.
    expect(llm.texts).toEqual([undefined]);
  });

  it('OCR ensam räcker inte för automatik', async () => {
    const r = await extractDocument(photo, { clientOrgnr: CLIENT, ocr: new FakeOcr(wordsToLayer(skewedReceipt(), [{ w: 1200, h: 2400 }])) });
    expect(r.methods).toEqual(['ocr']);
    expect(facts(r)).toMatchObject({ totalOre: 34900 });
    expect(r.sources.every((s) => s.confidence <= 0.85)).toBe(true);
  });

  it('OCR och LLM oeniga om totalen: det noteras', async () => {
    const r = await extractDocument(photo, { clientOrgnr: CLIENT, ocr: new FakeOcr(wordsToLayer(skewedReceipt(), [{ w: 1200, h: 2400 }])), llm: new FakeLlm(receiptAnswer({ total: { value: '394,00', quote: '394,00', page: 1 } })) });
    expect(r.notes).toContain('Metoderna är oense om totalOre: ocr=34900, llm=39400');
  });

  it('filtyp som OCR inte kan läsa: en notering, LLM tar över', async () => {
    const r = await extractDocument({ mime: 'image/heic', bytes: Buffer.from('x') }, { clientOrgnr: CLIENT, ocr: new FakeOcr(null), llm: new FakeLlm(receiptAnswer()) });
    expect(r.methods).toEqual(['llm']);
    expect(r.notes).toContain('OCR kan inte läsa image/heic');
  });

  it('en PDF med textlager körs inte genom OCR', async () => {
    const ocr = new FakeOcr(null);
    await extractDocument({ mime: 'application/pdf', bytes: await receiptPdf() }, { clientOrgnr: CLIENT, ocr });
    expect(ocr.calls).toBe(0);
  });
});

describe.skipIf(!HAS_TESSERACT)('Tesseract på riktigt', () => {
  async function receiptImage(): Promise<{ png: Buffer; pdf: Buffer }> {
    const dir = await mkdtemp(join(tmpdir(), 'ocrtest-'));
    try {
      const pdf = await receiptPdf();
      await writeFile(join(dir, 'r.pdf'), pdf);
      await run('pdftoppm', ['-r', '200', '-png', '-singlefile', join(dir, 'r.pdf'), join(dir, 'r')]);
      return { png: await readFile(join(dir, 'r.png')), pdf };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('ett fotograferat kvitto', async () => {
    const { png } = await receiptImage();
    const r = await extractDocument({ mime: 'image/png', bytes: png }, { clientOrgnr: CLIENT, ocr: new TesseractOcr() });
    expect(r).toMatchObject({ kind: 'invoice', docType: 'receipt', methods: ['ocr'] });
    expect(facts(r)).toMatchObject({ totalOre: 34900, vatOre: 6980, netOre: 27920, supplierOrgnr: '556720-4416', invoiceDate: '2026-12-04' });
  }, 30_000);

  it('en inskannad PDF, med platser i sidans punkter', async () => {
    const { png, pdf } = await receiptImage();
    const size = (await PDFDocument.load(pdf)).getPage(0).getSize();
    const doc = await PDFDocument.create();
    const page = doc.addPage([size.width, size.height]);
    page.drawImage(await doc.embedPng(png), { x: 0, y: 0, width: size.width, height: size.height });
    const r = await extractDocument({ mime: 'application/pdf', bytes: Buffer.from(await doc.save()) }, { clientOrgnr: CLIENT, ocr: new TesseractOcr() });
    expect(r.methods).toEqual(['ocr']);
    expect(facts(r)).toMatchObject({ totalOre: 34900, vatOre: 6980 });
    expect(r.pageSizes[0]!.width).toBeCloseTo(size.width, 0);
    const total = r.sources.find((s) => s.name === 'totalOre')!;
    expect(total.bbox![2]).toBeLessThanOrEqual(size.width);
  }, 30_000);
});
