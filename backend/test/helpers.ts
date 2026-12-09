import type { HistoryInvoice, HistoryVoucher } from '../src/domain/history.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import { createPool, type Db } from '../src/db/pool.js';
import type { InvoiceFacts } from '../src/domain/types.js';
import {
  LedgerRejected,
  LedgerUncertain,
  type CustomerInvoice,
  type LedgerPayable,
  type LedgerPaymentInfo,
  type LedgerAccount,
  type LedgerYear,
  type FileToAttach,
  type LedgerPort,
  type LedgerRef,
  type SupplierInvoicePayload,
  type SupplierPaymentPayload,
  type CustomerPaymentPayload,
  type SupplierRef,
  type VoucherPayload,
} from '../src/ledger/port.js';
import { LocalDocumentStore } from '../src/storage/documents.js';
import type { FieldSource } from '../src/services/invoices.js';

export const OWNER_URL = process.env.TEST_DATABASE_URL_OWNER ?? 'postgres://app_owner:dev@localhost:5432/bokforing_test';
export const APP_URL = process.env.TEST_DATABASE_URL ?? 'postgres://app_user:dev@localhost:5432/bokforing_test';

export const IDS = {
  firm: '00000000-0000-0000-0000-000000000001',
  alfa: '00000000-0000-0000-0000-0000000000a1',
  beta: '00000000-0000-0000-0000-0000000000b1',
  erik: '00000000-0000-0000-0000-0000000000e1',
  sara: '00000000-0000-0000-0000-0000000000e2',
};
export const ERIK = { id: IDS.erik, name: 'Erik H.' };
export const SARA = { id: IDS.sara, name: 'Sara N.' };

/** Nollställer testdatabasen, kör migreringar och lägger in syntetisk grunddata. */
export async function resetDb(): Promise<{ db: Db; owner: pg.Client }> {
  const owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  await owner.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO app_user;');
  await migrate(OWNER_URL);
  await owner.query(`
    INSERT INTO firms (id, name) VALUES ('${IDS.firm}', 'Lestra Ekonomi (syntetisk)');
    INSERT INTO clients (id, firm_id, name, orgnr) VALUES
      ('${IDS.alfa}', '${IDS.firm}', 'Klient Alfa AB', '559100-1001'),
      ('${IDS.beta}', '${IDS.firm}', 'Beta Bygg & Montage AB', '559100-2002');
    INSERT INTO users (id, firm_id, name, email) VALUES
      ('${IDS.erik}', '${IDS.firm}', 'Erik H.', 'erik@example.test'),
      ('${IDS.sara}', '${IDS.firm}', 'Sara N.', 'sara@example.test');
    INSERT INTO assignments VALUES ('${IDS.erik}', '${IDS.alfa}', 'konsult'), ('${IDS.erik}', '${IDS.beta}', 'konsult'), ('${IDS.sara}', '${IDS.alfa}', 'granskare');
  `);
  return { db: createPool(APP_URL), owner };
}

export async function tempStore() {
  return new LocalDocumentStore(await mkdtemp(join(tmpdir(), 'underlag-')));
}

/** Fakturan 4711 från planen, som tolkningen skulle leverera den. */
export function facts4711(o: Partial<InvoiceFacts> = {}): InvoiceFacts {
  return {
    kind: 'invoice', supplierOrgnr: '556000-0001', supplierName: 'Nordisk Kontorsservice AB', invoiceNo: '4711',
    invoiceDate: '2026-11-03', dueDate: '2026-12-03', currency: 'SEK', netOre: 800000, vatOre: 200000, totalOre: 1000000,
    vatRates: [25], buyerOrgnr: '559100-1001', bankgiro: '5555-1234', ocr: '47110012', channel: 'email', fields: [],
    ...o,
  };
}

export function sources4711(f: InvoiceFacts = facts4711()): FieldSource[] {
  const v: Record<string, string> = {
    supplierOrgnr: f.supplierOrgnr, invoiceNo: f.invoiceNo, invoiceDate: f.invoiceDate,
    netOre: String(f.netOre), vatOre: String(f.vatOre), totalOre: String(f.totalOre),
  };
  return Object.entries(v).flatMap(([name, value], i) =>
    ['textlager', 'llm'].map((method) => ({ name, value, page: 1, bbox: [400, 100 + i * 20, 520, 114 + i * 20] as [number, number, number, number], method, confidence: 0.99 })),
  );
}

type Failure = 'timeout_after_create' | 'timeout_before_create' | 'reject';

/** En Fortnox i minnet som kan simulera timeout, krasch och avvisning. */
export class FakeLedger implements LedgerPort {
  invoices: Array<{ givenNumber: string; supplierNo: string; invoiceNo: string; totalOre: number; comments: string; booked: boolean; files: string[] }> = [];
  vouchers: Array<{ series: string; number: number; description: string }> = [];
  suppliers: Array<{ no: string; orgnr: string }> = [];
  failNextCreate: Failure | null = null;
  locked: string | null = null;
  createCalls = 0;
  payments: Array<{ number: string; invoiceRef: string; amountOre: number; date: string; bankAccount: number; booked: boolean }> = [];
  failNextPayment: Failure | null = null;
  paymentCalls = 0;
  /** Gör create långsam, för att testa samtidiga workers. */
  createDelayMs = 0;

  async ensureSupplier(s: SupplierRef) {
    if (s.ledgerSupplierNo) return s.ledgerSupplierNo;
    const hit = this.suppliers.find((x) => x.orgnr === s.orgnr);
    if (hit) return hit.no;
    const no = String(this.suppliers.length + 1);
    this.suppliers.push({ no, orgnr: s.orgnr });
    return no;
  }

  async createSupplierInvoice(p: SupplierInvoicePayload, supplierNo: string, marker: string): Promise<LedgerRef> {
    this.createCalls++;
    if (this.createDelayMs) await new Promise((r) => setTimeout(r, this.createDelayMs));
    const f = this.failNextCreate;
    this.failNextCreate = null;
    if (f === 'reject') throw new LedgerRejected('Kontot 9999 finns inte');
    if (f === 'timeout_before_create') throw new LedgerUncertain('Timeout');
    const givenNumber = String(this.invoices.length + 101);
    this.invoices.push({ givenNumber, supplierNo, invoiceNo: p.invoiceNo, totalOre: p.totalOre, comments: `ref ${marker}`, booked: false, files: [] });
    if (f === 'timeout_after_create') throw new LedgerUncertain('Timeout efter att fakturan skapats');
    return { kind: 'supplier_invoice', givenNumber, supplierNo };
  }

  async findSupplierInvoice(p: SupplierInvoicePayload, supplierNo: string, marker: string) {
    const hit = this.invoices.find((x) => x.supplierNo === supplierNo && x.invoiceNo === p.invoiceNo);
    if (!hit) return null;
    if (!hit.comments.includes(marker) && hit.totalOre !== p.totalOre) throw new LedgerRejected('Finns med annat innehåll');
    return { kind: 'supplier_invoice' as const, givenNumber: hit.givenNumber, supplierNo };
  }

  async bookkeepSupplierInvoice(ref: LedgerRef) {
    if (ref.kind !== 'supplier_invoice') throw new Error('fel typ');
    const inv = this.invoices.find((x) => x.givenNumber === ref.givenNumber)!;
    inv.booked = true;
  }

  /** Nästa verifikation skapas men svaret uteblir (timeout efter att den skapats). */
  failNextVoucher = false;
  async createVoucher(p: VoucherPayload, marker: string): Promise<LedgerRef> {
    const fail = this.failNextVoucher;
    this.failNextVoucher = false;
    const number = this.vouchers.filter((v) => v.series === p.series).length + 1;
    this.vouchers.push({ series: p.series, number, description: `${p.description} · ref ${marker}` });
    if (fail) throw new LedgerUncertain('Timeout efter att verifikationen skapats');
    return { kind: 'voucher', series: p.series, number, year: 2026 };
  }

  async findVoucher(p: VoucherPayload, marker: string) {
    const v = this.vouchers.find((x) => x.series === p.series && x.description.includes(marker));
    return v ? { kind: 'voucher' as const, series: v.series, number: v.number, year: 2026 } : null;
  }

  /** Inbetalningar på kundfakturor. */
  customerPayments: Array<{ number: string; invoiceNumber: string; amountOre: number; date: string; booked: boolean }> = [];
  failNextCustomerPayment = false;
  async createCustomerPayment(p: CustomerPaymentPayload): Promise<LedgerRef> {
    const fail = this.failNextCustomerPayment;
    this.failNextCustomerPayment = false;
    const number = String(this.customerPayments.length + 1);
    this.customerPayments.push({ number, invoiceNumber: p.invoiceNumber, amountOre: p.amountOre, date: p.paymentDate, booked: false });
    const inv = this.customers.unpaid.find((x) => x.number === p.invoiceNumber);
    if (inv) {
      inv.balanceOre -= p.amountOre;
      if (inv.balanceOre <= 0) {
        this.customers.unpaid.splice(this.customers.unpaid.indexOf(inv), 1);
        this.customers.paid.push({ ...inv, balanceOre: 0, paidDate: p.paymentDate });
      }
    }
    if (fail) throw new LedgerUncertain('Timeout efter att inbetalningen registrerats');
    return { kind: 'customer_payment', number, invoiceNumber: p.invoiceNumber };
  }
  async findCustomerPayment(p: CustomerPaymentPayload) {
    const hit = this.customerPayments.find((x) => x.invoiceNumber === p.invoiceNumber && x.amountOre === p.amountOre && x.date === p.paymentDate);
    return hit ? { kind: 'customer_payment' as const, number: hit.number, invoiceNumber: hit.invoiceNumber } : null;
  }
  async bookkeepCustomerPayment(ref: LedgerRef) {
    if (ref.kind !== 'customer_payment') throw new Error('fel typ');
    const p = this.customerPayments.find((x) => x.number === ref.number)!;
    if (!p.booked) {
      p.booked = true;
      
    }
  }

  async createSupplierPayment(p: SupplierPaymentPayload): Promise<LedgerRef> {
    this.paymentCalls++;
    const f = this.failNextPayment;
    this.failNextPayment = null;
    if (f === 'reject') throw new LedgerRejected('Fakturan är redan betald');
    if (f === 'timeout_before_create') throw new LedgerUncertain('Timeout');
    const number = String(this.payments.length + 1);
    this.payments.push({ number, invoiceRef: p.invoiceRef, amountOre: p.amountOre, date: p.paymentDate, bankAccount: p.bankAccount, booked: false });
    if (f === 'timeout_after_create') throw new LedgerUncertain('Timeout efter att betalningen registrerats');
    return { kind: 'supplier_payment', number, invoiceRef: p.invoiceRef };
  }

  async findSupplierPayment(p: SupplierPaymentPayload) {
    const hit = this.payments.find((x) => x.invoiceRef === p.invoiceRef && x.amountOre === p.amountOre && x.date === p.paymentDate);
    return hit ? { kind: 'supplier_payment' as const, number: hit.number, invoiceRef: hit.invoiceRef } : null;
  }

  async paymentsOn(kind: 'supplier' | 'customer', ref: string): Promise<LedgerPaymentInfo[]> {
    return kind === 'supplier'
      ? this.payments.filter((x) => x.invoiceRef === ref).map((x) => ({ number: x.number, amountOre: x.amountOre, date: x.date, info: (x as { info?: string }).info ?? '' }))
      : this.customerPayments.filter((x) => x.invoiceNumber === ref).map((x) => ({ number: x.number, amountOre: x.amountOre, date: x.date, info: '' }));
  }
  async bookkeepSupplierPayment(ref: LedgerRef) {
    if (ref.kind !== 'supplier_payment') throw new Error('fel typ');
    this.payments.find((x) => x.number === ref.number)!.booked = true;
  }

  /** Filer i inkorgen, med innehåll. Kopplas de försvinner de ur inkorgen, som i Fortnox. */
  inbox: Array<{ id: string; name: string; folder: string; bytes: Buffer }> = [];
  connectedFiles: string[] = [];
  async inboxFiles() {
    return this.inbox.map((f) => ({ id: f.id, name: f.name, size: f.bytes.length, folder: f.folder }));
  }
  async downloadInboxFile(id: string) {
    const f = this.inbox.find((x) => x.id === id);
    if (!f) throw new LedgerRejected('Filen finns inte i inkorgen');
    return f.bytes;
  }
  async attachFile(ref: LedgerRef, file: FileToAttach) {
    if (file.ledgerFileId && this.inbox.some((x) => x.id === file.ledgerFileId)) {
      this.inbox = this.inbox.filter((x) => x.id !== file.ledgerFileId);
      this.connectedFiles.push(file.ledgerFileId);
    }
    if (ref.kind === 'supplier_invoice') this.invoices.find((x) => x.givenNumber === ref.givenNumber)!.files.push(file.filename);
  }

  /** Leverantörsfakturor som bokförts innan Bok kopplades in. */
  history: HistoryInvoice[] = [];
  async supplierInvoiceHistory(fromDate: string, onProgress?: (n: number) => void) {
    const out = this.history.filter((h) => h.date >= fromDate);
    onProgress?.(out.length);
    return out;
  }
  /** Verifikationsrader med datum, för momsen. */
  ledgerRows: Array<{ account: number; debitOre: number; creditOre: number; date: string }> = [];
  async periodRows(from: string, to: string) {
    return this.ledgerRows.filter((r) => r.date >= from && r.date <= to).map(({ date: _d, ...r }) => r);
  }
  /** Kundfakturor: obetalda och betalda. */
  customers: { unpaid: CustomerInvoice[]; paid: CustomerInvoice[] } = { unpaid: [], paid: [] };
  /** Leverantörsfakturor som registrerats direkt i huvudboken, utanför Bok. */
  extraPayables: LedgerPayable[] = [];
  async unpaidSupplierInvoices(): Promise<LedgerPayable[]> {
    const paid = (ref: string) => this.payments.filter((x) => x.invoiceRef === ref).reduce((a, x) => a + x.amountOre, 0);
    const own = this.invoices.map((x) => ({
      givenNumber: x.givenNumber, supplierNo: x.supplierNo, supplierName: '', invoiceNo: x.invoiceNo, ocr: null, date: '', dueDate: '',
      currency: 'SEK', totalOre: x.totalOre, balanceOre: x.totalOre - paid(x.givenNumber), booked: x.booked,
    }));
    const extra = this.extraPayables.map((x) => ({ ...x, balanceOre: x.balanceOre - paid(x.givenNumber) }));
    return [...own, ...extra].filter((x) => x.balanceOre > 0);
  }
  async customerInvoices(paidSince: string) {
    return { unpaid: this.customers.unpaid, paid: this.customers.paid.filter((x) => x.date >= paidSince) };
  }
  /** Verifikationer (t.ex. kortköp) som bokförts innan Bok kopplades in. */
  voucherHist: HistoryVoucher[] = [];
  async voucherHistory(fromDate: string, onProgress?: (n: number) => void) {
    const out = this.voucherHist.filter((h) => h.date >= fromDate);
    onProgress?.(out.length);
    return out;
  }

  /** Hela huvudboken: räkenskapsår, kontoplan med ingående balanser och verifikationer. */
  years: LedgerYear[] = [];
  accountPlan: Record<string, LedgerAccount[]> = {};
  yearVoucherList: HistoryVoucher[] = [];
  yearVoucherCalls = 0;
  async financialYears() {
    return this.years;
  }
  async accounts(yearId: string) {
    return this.accountPlan[yearId] ?? [];
  }
  async yearVouchers(year: LedgerYear, known: Set<string>, onProgress?: (n: number) => void) {
    this.yearVoucherCalls++;
    const out = this.yearVoucherList.filter((v) => v.date >= year.from && v.date <= year.to && !known.has(v.externalId));
    onProgress?.(out.length);
    return out;
  }

  async lockedThrough() {
    return this.locked;
  }
}
