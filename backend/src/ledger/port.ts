import type { Ore } from '../domain/money.js';
import type { HistoryInvoice, HistoryVoucher } from '../domain/history.js';
import type { VoucherLine } from '../domain/types.js';

/**
 * Gränssnittet mot huvudboken. Fortnox är den första implementationen.
 * Resten av systemet känner bara till det här gränssnittet, så att en annan
 * huvudbok (eller en egen) kan kopplas in senare utan att flödet byggs om.
 */

/** En kundfaktura i huvudboken. Belopp i öre. balanceOre är det som återstår att betala. */
export interface CustomerInvoice {
  number: string;
  customer: string;
  date: string;
  dueDate: string;
  currency: string;
  totalOre: number;
  balanceOre: number;
  sent: boolean;
  /** Dagen den blev helt betald, om den är det. */
  paidDate: string | null;
  /** OCR-numret kunden betalar med, om fakturan har ett. */
  ocr?: string | null;
}

export interface LedgerYear { id: string; from: string; to: string }
export interface LedgerAccount { number: number; name: string; ibOre: number | null; sru: string | null }

export interface SupplierRef {
  orgnr: string;
  name: string;
  bankgiro?: string | null;
  ledgerSupplierNo?: string | null;
}

export interface SupplierInvoicePayload {
  supplier: SupplierRef;
  invoiceNo: string;
  invoiceDate: string;
  dueDate?: string | null;
  currency: string;
  totalOre: Ore;
  vatOre: Ore;
  ocr?: string | null;
  lines: VoucherLine[];
}

export interface VoucherPayload {
  series: string;
  transactionDate: string;
  description: string;
  lines: VoucherLine[];
}

/** Betalning av en bokförd leverantörsfaktura från bankkontot. */
export interface SupplierPaymentPayload {
  /** Fakturans nummer i huvudboken (Fortnox GivenNumber). */
  invoiceRef: string;
  amountOre: Ore;
  paymentDate: string;
  /** Bokföringskontot för banken, t.ex. 1930. */
  bankAccount: number;
}

/** Obetald leverantörsfaktura i huvudboken. Belopp i fakturans valuta. */
export interface LedgerPayable {
  /** Fortnox GivenNumber, det som betalningar registreras på. */
  givenNumber: string;
  supplierNo: string;
  supplierName: string;
  invoiceNo: string;
  ocr: string | null;
  date: string;
  dueDate: string;
  currency: string;
  totalOre: Ore;
  balanceOre: Ore;
  booked: boolean;
}

/** Inbetalning från en kund på en kundfaktura i huvudboken, till bankkontot. */
export interface CustomerPaymentPayload {
  /** Kundfakturans nummer i huvudboken (Fortnox DocumentNumber). */
  invoiceNumber: string;
  amountOre: Ore;
  paymentDate: string;
  bankAccount: number;
}

/** En betalning i huvudboken, för att avgöra om en osäker skrivning redan finns. */
export interface LedgerPaymentInfo { number: string; amountOre: Ore; date: string; info: string }

export type LedgerRef =
  | { kind: 'supplier_invoice'; givenNumber: string; supplierNo: string }
  | { kind: 'voucher'; series: string; number: number; year: number }
  | { kind: 'supplier_payment'; number: string; invoiceRef: string }
  | { kind: 'customer_payment'; number: string; invoiceNumber: string };

export interface FileToAttach {
  filename: string;
  mime: string;
  bytes: Buffer;
  /** Filen ligger redan i huvudbokens inkorg: koppla den i stället för att ladda upp en kopia. */
  ledgerFileId?: string;
}

/** En fil i huvudbokens inkorg som ännu inte är kopplad till någon bokning. */
export interface InboxFile {
  id: string;
  name: string;
  size: number;
  /** Mappen i inkorgen, t.ex. Leverantörsfakturor. */
  folder: string;
}

/** Huvudboken sa tydligt nej. Inget skapades, så det är säkert att visa felet för en människa. */
export class LedgerRejected extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = 'LedgerRejected';
  }
}

/** Vi vet inte om anropet gick igenom (timeout, nätverksfel, 5xx). Får aldrig skickas om blint. */
export class LedgerUncertain extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerUncertain';
  }
}

export interface LedgerPort {
  /** Leverantörens nummer i huvudboken. Skapar leverantören om den saknas. */
  ensureSupplier(s: SupplierRef): Promise<string>;
  /** Skapar en leverantörsfaktura. Inte idempotent: får bara anropas en gång per marker. */
  createSupplierInvoice(p: SupplierInvoicePayload, supplierNo: string, marker: string): Promise<LedgerRef>;
  /** Letar efter en tidigare skapad leverantörsfaktura, t.ex. efter en timeout. */
  findSupplierInvoice(p: SupplierInvoicePayload, supplierNo: string, marker: string): Promise<LedgerRef | null>;
  /** Bokför leverantörsfakturan. Idempotent: gör inget om den redan är bokförd. */
  bookkeepSupplierInvoice(ref: LedgerRef): Promise<void>;
  createVoucher(p: VoucherPayload, marker: string): Promise<LedgerRef>;
  findVoucher(p: VoucherPayload, marker: string): Promise<LedgerRef | null>;
  /** Registrerar och bokför en betalning. Inte idempotent: får bara anropas en gång per marker. */
  createSupplierPayment(p: SupplierPaymentPayload, marker: string): Promise<LedgerRef>;
  /** Letar efter en tidigare registrerad betalning av fakturan med samma belopp och datum. */
  findSupplierPayment(p: SupplierPaymentPayload, marker: string): Promise<LedgerRef | null>;
  /** Bokför betalningen. Idempotent. */
  bookkeepSupplierPayment(ref: LedgerRef): Promise<void>;
  attachFile(ref: LedgerRef, file: FileToAttach): Promise<void>;
  /** Filer i inkorgen som kan vara leverantörsfakturor eller kvitton. */
  inboxFiles?(): Promise<InboxFile[]>;
  /** Filens innehåll. */
  downloadInboxFile?(id: string): Promise<Buffer>;
  /** Sista låsta datum (inklusive), eller null om inget är låst. */
  lockedThrough(): Promise<string | null>;
  /**
   * Bokförda leverantörsfakturor från och med datumet, med konteringsrader. Används bara för
   * att lära Bok hur leverantörerna brukar bokföras. Valfri: en huvudbok utan historik saknar den.
   */
  supplierInvoiceHistory?(fromDate: string, onProgress?: (n: number) => void): Promise<HistoryInvoice[]>;
  /** Verifikationer från och med datumet som inte skapats av reskontran, med rader. Valfri. */
  voucherHistory?(fromDate: string, onProgress?: (n: number) => void): Promise<HistoryVoucher[]>;
  /** Räkenskapsåren. Valfri, liksom de två nedan: tillsammans ger de Boks kopia av huvudboken. */
  financialYears?(): Promise<LedgerYear[]>;
  /** Kontoplanen för året med ingående balans. */
  accounts?(yearId: string): Promise<LedgerAccount[]>;
  /** Årets verifikationer med rader, utom de vars id (År:SerieNummer) redan finns. */
  yearVouchers?(year: LedgerYear, known: Set<string>, onProgress?: (n: number) => void): Promise<HistoryVoucher[]>;
  /** Obetalda kundfakturor och de som betalats sedan paidSince. Valfri. Kräver behörigheten invoice i Fortnox. */
  customerInvoices?(paidSince: string): Promise<{ unpaid: CustomerInvoice[]; paid: CustomerInvoice[] }>;
  /** Obetalda leverantörsfakturor i huvudboken, oavsett vem som registrerat dem. */
  unpaidSupplierInvoices?(): Promise<LedgerPayable[]>;
  /** Registrerar en inbetalning på en kundfaktura. Valfri, liksom de två nedan. Inte idempotent: en gång per marker. */
  createCustomerPayment?(p: CustomerPaymentPayload, marker: string): Promise<LedgerRef>;
  /** Letar efter en registrerad inbetalning på fakturan med samma belopp och datum. */
  findCustomerPayment?(p: CustomerPaymentPayload, marker: string): Promise<LedgerRef | null>;
  /** Alla betalningar som är registrerade på en leverantörsfaktura (GivenNumber) eller kundfaktura (DocumentNumber). */
  paymentsOn?(kind: 'supplier' | 'customer', ref: string): Promise<LedgerPaymentInfo[]>;
  /** Bokför inbetalningen. Idempotent. */
  bookkeepCustomerPayment?(ref: LedgerRef): Promise<void>;
  /** Alla verifikationsrader med transaktionsdatum i perioden, oavsett typ. Valfri. Används för momsen. */
  periodRows?(from: string, to: string, onProgress?: (n: number) => void): Promise<Array<{ account: number; debitOre: number; creditOre: number }>>;
}
