/**
 * Syntetiska fakturor som PDF, skapade i testet. Inga riktiga företag eller personer.
 */
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export interface InvoiceSpec {
  title?: string;
  seller?: string;
  sellerOrgnr?: string;
  buyer?: string;
  buyerOrgnr?: string;
  invoiceNo?: string;
  invoiceDate?: string;
  dueDate?: string;
  rows?: Array<[string, string]>;
  net?: string;
  vat?: Array<[string, string]>;
  total?: string;
  bankgiro?: string;
  ocr?: string;
  /** Etiketterna ovanför värdena i stället för bredvid. */
  stacked?: boolean;
  extra?: string[];
  creditFor?: string;
}

export const SPEC_4711: Required<Omit<InvoiceSpec, 'extra' | 'creditFor' | 'stacked'>> = {
  title: 'FAKTURA',
  seller: 'Nordisk Kontorsservice AB',
  sellerOrgnr: '556677-8899',
  buyer: 'Klient Alfa AB',
  buyerOrgnr: '559100-1001',
  invoiceNo: '4711',
  invoiceDate: '2026-11-03',
  dueDate: '2026-12-03',
  rows: [['Kontorsmaterial november', '6 400,00'], ['Kaffe och te, 4 kartonger', '1 600,00']],
  net: '8 000,00',
  vat: [['Moms 25 %', '2 000,00']],
  total: '10 000,00',
  bankgiro: '5555-1238',
  ocr: '47110012',
};

export async function invoicePdf(o: InvoiceSpec = {}): Promise<Buffer> {
  const s = { ...SPEC_4711, ...o };
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const b = await doc.embedFont(StandardFonts.HelveticaBold);
  const t = (text: string, x: number, y: number, size = 10, font = f) => page.drawText(text, { x, y, size, font, color: rgb(0.1, 0.1, 0.1) });

  t(s.seller, 50, 790, 16, b);
  t(s.title, 400, 790, 18, b);
  const meta: Array<[string, string | undefined]> = [
    ['Fakturanummer', s.invoiceNo], ['Fakturadatum', s.invoiceDate], ['Förfallodatum', s.dueDate],
    ...(o.creditFor ? [['Avser faktura', o.creditFor] as [string, string]] : []),
  ];
  let y = 755;
  for (const [label, value] of meta) {
    if (value == null) continue;
    if (o.stacked) {
      t(label, 400, y, 8);
      t(value, 400, y - 11, 10);
      y -= 28;
    } else {
      t(`${label}:`, 400, y);
      t(value, 490, y);
      y -= 16;
    }
  }
  t('Kund', 50, 740, 8);
  t(s.buyer, 50, 727);
  t(`Ert org.nr: ${s.buyerOrgnr}`, 50, 714);

  y = 640;
  t('Beskrivning', 50, y, 9, b);
  t('Belopp', 470, y, 9, b);
  for (const [d, a] of s.rows) {
    y -= 18;
    t(d, 50, y);
    t(a, 470, y);
  }
  y -= 36;
  if (s.net) { t('Summa exkl. moms', 330, y); t(s.net, 470, y); y -= 16; }
  for (const [label, a] of s.vat) { t(label, 330, y); t(a, 470, y); y -= 16; }
  if (s.total) { t('Att betala', 330, y, 11, b); t(`${s.total} kr`, 470, y, 11, b); y -= 30; }
  for (const line of o.extra ?? []) { t(line, 50, y, 8); y -= 12; }

  t('Bankgiro', 50, 120, 8);
  t(s.bankgiro, 50, 108);
  t('OCR-nummer', 200, 120, 8);
  t(s.ocr, 200, 108);
  t(`${s.seller}   Org.nr ${s.sellerOrgnr}   Momsreg.nr SE${s.sellerOrgnr.replace('-', '')}01   Innehar F-skattsedel`, 50, 60, 7);
  t('Vid försenad betalning debiteras dröjsmålsränta. Vid påminnelse tillkommer avgift 60 kr.', 50, 48, 7);
  return Buffer.from(await doc.save());
}

/** En "inskannad" PDF: bara grafik, inget textlager. */
export async function scannedPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  for (let i = 0; i < 30; i++) page.drawRectangle({ x: 50, y: 780 - i * 20, width: 200 + (i % 5) * 40, height: 8, color: rgb(0.2, 0.2, 0.2) });
  return Buffer.from(await doc.save());
}

export interface ReceiptSpec {
  seller?: string;
  sellerOrgnr?: string;
  receiptNo?: string | null;
  date?: string;
  rows?: Array<[string, string]>;
  total?: string;
  vat?: string;
  net?: string;
}

/** Ett kassakvitto: smal sida, inget fakturanummer, ingen köpare. Syntetiskt. */
export async function receiptPdf(o: ReceiptSpec = {}): Promise<Buffer> {
  const s = {
    seller: 'Hörnets Järn & Färg AB', sellerOrgnr: '556720-4416', receiptNo: '88213', date: '2026-12-04',
    rows: [['Skruv 4x40, 200 st', '149,00'], ['Silikon vit', '200,00']] as Array<[string, string]>,
    total: '349,00', vat: '69,80', net: '279,20', ...o,
  };
  const doc = await PDFDocument.create();
  const page = doc.addPage([226, 500]);
  const f = await doc.embedFont(StandardFonts.Courier);
  const b = await doc.embedFont(StandardFonts.CourierBold);
  const t = (text: string, x: number, y: number, size = 8, font = f) => page.drawText(text, { x, y, size, font, color: rgb(0.1, 0.1, 0.1) });
  t(s.seller, 14, 470, 10, b);
  t(`Org.nr ${s.sellerOrgnr}`, 14, 456);
  t('KVITTO', 80, 432, 13, b);
  if (s.receiptNo) t(`Kvittonr: ${s.receiptNo}`, 14, 412);
  t(`Datum: ${s.date}   14:32`, 14, 400);
  let y = 376;
  for (const [d, a] of s.rows) { t(d, 14, y); t(a, 170, y); y -= 12; }
  y -= 10;
  t('Totalt', 14, y, 10, b); t(s.total, 160, y, 10, b); y -= 14;
  t('Moms 25 %', 14, y); t(s.vat, 170, y); y -= 12;
  t('Netto', 14, y); t(s.net, 170, y); y -= 18;
  t('Kortköp  ****1234  Godkänt', 14, y);
  t('Tack för ditt köp!', 50, 30);
  return Buffer.from(await doc.save());
}

/** Kvittot som bild (PNG, 200 dpi), som ett foto skulle se ut utan brus. Kräver pdftoppm. */
export async function receiptPng(o: ReceiptSpec = {}): Promise<Buffer> {
  const { execFile } = await import('node:child_process');
  const { mkdtemp, readFile, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { promisify } = await import('node:util');
  const dir = await mkdtemp(join(tmpdir(), 'kvitto-'));
  try {
    await writeFile(join(dir, 'k.pdf'), await receiptPdf(o));
    await promisify(execFile)('pdftoppm', ['-r', '200', '-png', '-singlefile', join(dir, 'k.pdf'), join(dir, 'k')]);
    return await readFile(join(dir, 'k.png'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
