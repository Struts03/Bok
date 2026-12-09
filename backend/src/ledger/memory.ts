import type { HistoryInvoice, HistoryRow, HistoryVoucher } from '../domain/history.js';
/**
 * DEMO: en huvudbok i minnet, för att köra hela produkten lokalt utan Fortnox.
 * Används bara när LEDGER=memory. Allt försvinner när servern startas om.
 */
import { DEMO_ACCOUNT_NAMES, demoLedgerVouchers } from './demo-history.js';
import type { CustomerInvoice, FileToAttach, LedgerAccount, LedgerPort, LedgerRef, LedgerYear, SupplierInvoicePayload, SupplierPaymentPayload, SupplierRef, VoucherPayload, CustomerPaymentPayload } from './port.js';
import { LedgerRejected, type LedgerPayable, type LedgerPaymentInfo } from './port.js';

export class MemoryLedger implements LedgerPort {
  readonly invoices: Array<{ givenNumber: string; supplierNo: string; invoiceNo: string; totalOre: number; comments: string; booked: boolean; files: string[] }> = [];
  readonly vouchers: Array<{ series: string; number: number; description: string }> = [];
  readonly payments: Array<{ number: string; invoiceRef: string; amountOre: number; date: string; info: string; booked: boolean }> = [];
  private suppliers: Array<{ no: string; orgnr: string }> = [];
  /** Alla rader som bokförts här, med datum, för momsen. */
  readonly rows: Array<HistoryRow & { date: string }> = [];

  async ensureSupplier(s: SupplierRef) {
    if (s.ledgerSupplierNo) return s.ledgerSupplierNo;
    const hit = this.suppliers.find((x) => x.orgnr === s.orgnr);
    if (hit) return hit.no;
    const no = String(this.suppliers.length + 1);
    this.suppliers.push({ no, orgnr: s.orgnr });
    return no;
  }
  async createSupplierInvoice(p: SupplierInvoicePayload, supplierNo: string, marker: string): Promise<LedgerRef> {
    const givenNumber = String(this.invoices.length + 101);
    this.invoices.push({ givenNumber, supplierNo, invoiceNo: p.invoiceNo, totalOre: p.totalOre, comments: `ref ${marker}`, booked: false, files: [] });
    this.rows.push(...p.lines.map((l) => ({ account: l.account, debitOre: l.debitOre, creditOre: l.creditOre, date: p.invoiceDate })));
    return { kind: 'supplier_invoice', givenNumber, supplierNo };
  }
  async findSupplierInvoice(p: SupplierInvoicePayload, supplierNo: string, marker: string) {
    const hit = this.invoices.find((x) => x.supplierNo === supplierNo && x.invoiceNo === p.invoiceNo && x.comments.includes(marker));
    return hit ? { kind: 'supplier_invoice' as const, givenNumber: hit.givenNumber, supplierNo } : null;
  }
  async bookkeepSupplierInvoice(ref: LedgerRef) {
    if (ref.kind === 'supplier_invoice') this.invoices.find((x) => x.givenNumber === ref.givenNumber)!.booked = true;
  }
  async createVoucher(p: VoucherPayload, marker: string): Promise<LedgerRef> {
    const number = this.vouchers.filter((v) => v.series === p.series).length + 1;
    this.vouchers.push({ series: p.series, number, description: `${p.description} · ref ${marker}` });
    this.rows.push(...p.lines.map((l) => ({ account: l.account, debitOre: l.debitOre, creditOre: l.creditOre, date: p.transactionDate })));
    return { kind: 'voucher', series: p.series, number, year: new Date().getFullYear() };
  }
  async findVoucher(p: VoucherPayload, marker: string) {
    const v = this.vouchers.find((x) => x.series === p.series && x.description.includes(marker));
    return v ? { kind: 'voucher' as const, series: v.series, number: v.number, year: new Date().getFullYear() } : null;
  }
  async createSupplierPayment(p: SupplierPaymentPayload, marker: string): Promise<LedgerRef> {
    const number = String(this.payments.length + 1);
    this.payments.push({ number, invoiceRef: p.invoiceRef, amountOre: p.amountOre, date: p.paymentDate, info: `ref ${marker}`, booked: false });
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
    if (ref.kind === 'supplier_payment') this.payments.find((x) => x.number === ref.number)!.booked = true;
  }
  /** Inbetalningar på kundfakturor. */
  customerPayments: Array<{ number: string; invoiceNumber: string; amountOre: number; date: string; booked: boolean }> = [];
  async createCustomerPayment(p: CustomerPaymentPayload): Promise<LedgerRef> {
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
      this.rows.push({ account: 1930, debitOre: p.amountOre, creditOre: 0, date: p.date }, { account: 1510, debitOre: 0, creditOre: p.amountOre, date: p.date });
    }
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
    if (ref.kind === 'supplier_invoice') this.invoices.find((x) => x.givenNumber === ref.givenNumber)?.files.push(file.filename);
  }
  /** Leverantörsfakturor som bokförts innan Bok kopplades in. */
  history: HistoryInvoice[] = [];
  async supplierInvoiceHistory(fromDate: string, onProgress?: (n: number) => void) {
    const out = this.history.filter((h) => h.date >= fromDate);
    onProgress?.(out.length);
    return out;
  }
  /** Demo: innevarande och föregående kalenderår, med ingående balans på bank och eget kapital. */
  async financialYears(): Promise<LedgerYear[]> {
    const y = new Date().getUTCFullYear();
    return [y, y - 1].map((n) => ({ id: String(n), from: `${n}-01-01`, to: `${n}-12-31` }));
  }
  private allVouchers() {
    // Det Bok bokfört, en verifikation per dag. Varje verifikation går jämnt ut, så summan per dag gör det också.
    const byDate = new Map<string, typeof this.rows>();
    for (const r of this.rows) byDate.set(r.date, [...(byDate.get(r.date) ?? []), r]);
    const booked = [...byDate].map(([date, rows]) => ({ externalId: `BOK${date}`, date, description: 'Bokfört av Bok', referenceType: 'MANUAL', rows }));
    return demoLedgerVouchers(this.history, this.voucherHist, booked);
  }
  async accounts(yearId: string): Promise<LedgerAccount[]> {
    // Ingående balans: allt bokfört före året på balanskontona, plus aktiekapital och startkassa.
    const before = this.allVouchers().filter((v) => v.date < `${yearId}-01-01`).flatMap((v) => v.rows);
    const ib = new Map<number, number>([[1930, 25_000_00], [2081, -25_000_00]]);
    let result = 0;
    for (const r of before) {
      if (r.account < 3000) ib.set(r.account, (ib.get(r.account) ?? 0) + r.debitOre - r.creditOre);
      else result += r.debitOre - r.creditOre;
    }
    ib.set(2091, (ib.get(2091) ?? 0) + result);
    const numbers = new Set([...Object.keys(DEMO_ACCOUNT_NAMES).map(Number), ...ib.keys()]);
    return [...numbers].map((n) => ({ number: n, name: DEMO_ACCOUNT_NAMES[n] ?? (n >= 2111 && n <= 2149 ? `Periodiseringsfond ${2000 + n - 2100}` : `Konto ${n}`), ibOre: n < 3000 ? ib.get(n) ?? 0 : null, sru: null }));
  }
  async yearVouchers(year: LedgerYear, known: Set<string>) {
    return this.allVouchers()
      .filter((v) => v.date >= year.from && v.date <= year.to)
      .map((v) => ({ ...v, externalId: `${year.id}:${v.externalId}` }))
      .filter((v) => !known.has(v.externalId));
  }
  async periodRows(from: string, to: string) {
    const inside = (d: string) => d >= from && d <= to;
    return [
      ...this.rows.filter((r) => inside(r.date)),
      ...this.voucherHist.filter((v) => inside(v.date)).flatMap((v) => v.rows),
      ...this.history.filter((i) => inside(i.date) && i.currency === 'SEK').flatMap((i) => i.rows),
    ].map(({ account, debitOre, creditOre }) => ({ account, debitOre, creditOre }));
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

  async lockedThrough() {
    return null;
  }
}
