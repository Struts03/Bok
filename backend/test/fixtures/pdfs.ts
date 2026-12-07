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
