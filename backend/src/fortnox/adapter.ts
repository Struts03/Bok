import { SKIPPED_REFERENCE_TYPES, type HistoryInvoice, type HistoryVoucher } from '../domain/history.js';
import type { VoucherLine } from '../domain/types.js';
import {
  LedgerRejected,
  type FileToAttach,
  type InboxFile,
  type LedgerPort,
  type LedgerRef,
  type SupplierInvoicePayload,
  type SupplierPaymentPayload,
  type CustomerPaymentPayload,
  type CustomerInvoice,
  type LedgerPayable,
  type LedgerPaymentInfo,
  type LedgerAccount,
  type LedgerYear,
  type SupplierRef,
  type VoucherPayload,
} from '../ledger/port.js';
import { MARKER_FIELDS, PATHS } from './endpoints.js';
import type { FortnoxHttp } from './http.js';

interface FxInboxFolder {
  Id?: string;
  Name?: string;
  Files?: Array<{ Id?: string; Name?: string; Size?: number }>;
  Folders?: Array<{ Id?: string; Name?: string }>;
}
/** Inkorgens mappar som kan innehålla leverantörsfakturor och kvitton. VERIFIERA mot Fortnox. */
const INBOX_FOLDER_IDS = new Set(['inbox_s', 'inbox_v']);
const INBOX_FOLDER_NAMES = /leverant|verifikat|kvitto|utlägg/i;

/** Fortnox anger belopp i kronor med decimaler. Internt räknar vi i öre. */
const kr = (ore: number) => Math.round(ore) / 100;
const ore = (k: number | string) => Math.round(Number(k) * 100);
const digits = (s?: string | null) => (s ?? '').replace(/\D/g, '');

function rows(lines: VoucherLine[]) {
  return lines.map((l) => ({ Account: l.account, Debit: kr(l.debitOre), Credit: kr(l.creditOre) }));
}

interface FxSupplier { SupplierNumber: string; OrganisationNumber?: string; Name?: string }
interface FxRow { Account?: number | string; Debit?: number | string; Credit?: number | string; Removed?: boolean }
interface FxInvoice { DocumentNumber: string | number; CustomerName?: string; InvoiceDate?: string; DueDate?: string; Currency?: string; Total?: number | string; Balance?: number | string; Sent?: boolean; Cancelled?: boolean; FinalPayDate?: string | null; OCR?: string | null }
interface FxInvoicePayment { Number: string | number; InvoiceNumber?: string | number; Amount?: number | string; PaymentDate?: string; Booked?: boolean }
interface FxVoucherItem { VoucherSeries: string; VoucherNumber: number | string; Year: number | string; Description?: string; TransactionDate?: string; ReferenceType?: string; VoucherRows?: FxRow[] }
interface FxHistoryInvoice {
  GivenNumber: string | number; SupplierNumber: string | number; SupplierName?: string; InvoiceDate?: string;
  Currency?: string; Total?: number | string; VAT?: number | string; Booked?: boolean; Cancelled?: boolean; Credit?: boolean;
  SupplierInvoiceRows?: FxRow[];
}
interface FxSupplierInvoice {
  GivenNumber: string | number;
  SupplierNumber: string;
  SupplierName?: string;
  InvoiceNumber?: string;
  OCR?: string;
  InvoiceDate?: string;
  DueDate?: string;
  Currency?: string;
  Total?: number | string;
  Balance?: number | string;
  Booked?: boolean;
  Cancelled?: boolean;
  Comments?: string;
}
interface FxSupplierPayment { Number: string | number; InvoiceNumber: string | number; Amount?: number | string; PaymentDate?: string; Booked?: boolean; Information?: string }
interface FxVoucher { VoucherSeries: string; VoucherNumber: number; Year: number; Description?: string; TransactionDate?: string }

/**
 * LedgerPort mot Fortnox för ett klientbolag.
 * Format enligt Fortnox OpenAPI-specifikation, se endpoints.ts.
 */
export class FortnoxLedger implements LedgerPort {
  constructor(private http: FortnoxHttp) {}

  async ensureSupplier(s: SupplierRef): Promise<string> {
    if (s.ledgerSupplierNo) return s.ledgerSupplierNo;
    const found = await this.findSupplierByOrgnr(s.orgnr);
    if (found) return found;
    const r = await this.http.post<{ Supplier: FxSupplier }>(PATHS.suppliers, {
      Supplier: { Name: s.name, OrganisationNumber: s.orgnr, ...(s.bankgiro ? { BG: s.bankgiro } : {}) },
    });
    return r.Supplier.SupplierNumber;
  }

  private async findSupplierByOrgnr(orgnr: string): Promise<string | null> {
    // Fortnox filtrerar på organisationsnummer. Svaret kontrolleras ändå, eftersom
    // org.nr kan vara skrivet med eller utan bindestreck.
    for (const form of new Set([orgnr, digits(orgnr), digits(orgnr).replace(/^(\d{6})(\d{4})$/, '$1-$2')])) {
      const r = await this.http.get<{ Suppliers?: FxSupplier[] }>(`${PATHS.suppliers}?${new URLSearchParams({ organisationnumber: form, limit: '500' })}`);
      const hit = (r.Suppliers ?? []).find((x) => digits(x.OrganisationNumber) === digits(orgnr));
      if (hit) return hit.SupplierNumber;
    }
    // Om filtret inte träffar: bläddra igenom registret.
    for (let page = 1; page < 100; page++) {
      const r = await this.http.get<{ Suppliers?: FxSupplier[]; MetaInformation?: { '@TotalPages'?: number } }>(
        `${PATHS.suppliers}?limit=500&page=${page}`,
      );
      const hit = (r.Suppliers ?? []).find((x) => digits(x.OrganisationNumber) === digits(orgnr));
      if (hit) return hit.SupplierNumber;
      if (page >= Number(r.MetaInformation?.['@TotalPages'] ?? 1)) return null;
    }
    return null;
  }

  async createSupplierInvoice(p: SupplierInvoicePayload, supplierNo: string, marker: string): Promise<LedgerRef> {
    // VERIFIERA: om raderna för 2440 och 2641 ska skickas med eller skapas av Fortnox.
    const r = await this.http.post<{ SupplierInvoice: FxSupplierInvoice }>(PATHS.supplierInvoices, {
      SupplierInvoice: {
        SupplierNumber: supplierNo,
        InvoiceNumber: p.invoiceNo,
        InvoiceDate: p.invoiceDate,
        ...(p.dueDate ? { DueDate: p.dueDate } : {}),
        Currency: p.currency,
        Total: kr(p.totalOre),
        VAT: kr(p.vatOre),
        ...(p.ocr ? { OCR: p.ocr } : {}),
        [MARKER_FIELDS.supplierInvoice]: `ref ${marker}`,
        SupplierInvoiceRows: rows(p.lines),
      },
    });
    return { kind: 'supplier_invoice', givenNumber: String(r.SupplierInvoice.GivenNumber), supplierNo };
  }

  async findSupplierInvoice(p: SupplierInvoicePayload, supplierNo: string, marker: string): Promise<LedgerRef | null> {
    const q = new URLSearchParams({ suppliernumber: supplierNo, fromdate: p.invoiceDate, todate: p.invoiceDate, limit: '500' });
    const r = await this.http.get<{ SupplierInvoices?: FxSupplierInvoice[] }>(`${PATHS.supplierInvoices}?${q}`);
    const candidates = (r.SupplierInvoices ?? []).filter(
      (x) => String(x.SupplierNumber) === supplierNo && String(x.InvoiceNumber ?? '') === p.invoiceNo && !x.Cancelled,
    );
    for (const c of candidates) {
      const full = await this.http.get<{ SupplierInvoice: FxSupplierInvoice }>(PATHS.supplierInvoice(String(c.GivenNumber)));
      const comments = full.SupplierInvoice.Comments ?? '';
      // Samma leverantör och fakturanummer är en dubblett oavsett vem som skapade den.
      // Vår marker bekräftar att det är just vår bokning.
      if (comments.includes(marker) || ore(full.SupplierInvoice.Total ?? 0) === p.totalOre) {
        return { kind: 'supplier_invoice', givenNumber: String(c.GivenNumber), supplierNo };
      }
    }
    if (candidates.length > 0) {
      // Fakturanumret finns redan hos leverantören men med annat belopp och utan vår marker.
      // Det ska en människa titta på, inte ett nytt försök.
      throw new LedgerRejected(`Faktura ${p.invoiceNo} finns redan i Fortnox för leverantör ${supplierNo} med annat innehåll`);
    }
    return null;
  }

  async bookkeepSupplierInvoice(ref: LedgerRef): Promise<void> {
    if (ref.kind !== 'supplier_invoice') throw new Error('Fel typ av referens');
    const cur = await this.http.get<{ SupplierInvoice: FxSupplierInvoice }>(PATHS.supplierInvoice(ref.givenNumber));
    if (cur.SupplierInvoice.Booked) return;
    if (cur.SupplierInvoice.Cancelled) throw new LedgerRejected(`Leverantörsfaktura ${ref.givenNumber} är makulerad i Fortnox`);
    await this.http.put(PATHS.supplierInvoiceBookkeep(ref.givenNumber));
  }

  async createVoucher(p: VoucherPayload, marker: string): Promise<LedgerRef> {
    const r = await this.http.post<{ Voucher: FxVoucher }>(PATHS.vouchers, {
      Voucher: {
        VoucherSeries: p.series,
        TransactionDate: p.transactionDate,
        [MARKER_FIELDS.voucher]: `${p.description} · ref ${marker}`.slice(0, 200),
        VoucherRows: rows(p.lines),
      },
    });
    return { kind: 'voucher', series: r.Voucher.VoucherSeries, number: r.Voucher.VoucherNumber, year: r.Voucher.Year };
  }

  async findVoucher(p: VoucherPayload, marker: string): Promise<LedgerRef | null> {
    const q = new URLSearchParams({ fromdate: p.transactionDate, todate: p.transactionDate, limit: '500' });
    const r = await this.http.get<{ Vouchers?: FxVoucher[] }>(`${PATHS.vouchers}?${q}`);
    for (const v of (r.Vouchers ?? []).filter((x) => x.VoucherSeries === p.series)) {
      let desc = v.Description;
      if (desc === undefined) {
        const full = await this.http.get<{ Voucher: FxVoucher }>(PATHS.voucher(v.VoucherSeries, v.VoucherNumber, v.Year));
        desc = full.Voucher.Description;
      }
      if ((desc ?? '').includes(marker)) return { kind: 'voucher', series: v.VoucherSeries, number: v.VoucherNumber, year: v.Year };
    }
    return null;
  }

  private modes: Array<{ Code: string; AccountNumber?: string | number }> | null = null;

  /** Betalsättet i Fortnox som bokför på bankkontot. Kontot anges inte på betalningen. */
  private async modeOfPaymentFor(account: number): Promise<string> {
    this.modes ??= (await this.http.get<{ ModesOfPayments?: Array<{ Code: string; AccountNumber?: string | number }> }>(PATHS.modesOfPayments)).ModesOfPayments ?? [];
    const hit = this.modes.filter((m) => Number(m.AccountNumber) === account);
    if (hit.length === 0) throw new LedgerRejected(`Inget betalsätt i Fortnox bokför på konto ${account}. Lägg upp ett under Inställningar, Bokföring, Betalsätt.`);
    // Flera betalsätt på samma konto: föredra bankgiro, annars det första.
    return (hit.find((m) => m.Code.toUpperCase() === 'BG') ?? hit[0]!).Code;
  }

  async createSupplierPayment(p: SupplierPaymentPayload, marker: string): Promise<LedgerRef> {
    const mode = await this.modeOfPaymentFor(p.bankAccount);
    const r = await this.http.post<{ SupplierInvoicePayment: FxSupplierPayment }>(PATHS.supplierInvoicePayments, {
      SupplierInvoicePayment: {
        InvoiceNumber: p.invoiceRef,
        Amount: kr(p.amountOre),
        PaymentDate: p.paymentDate,
        ModeOfPayment: mode,
        [MARKER_FIELDS.supplierPayment]: `ref ${marker}`,
      },
    });
    return { kind: 'supplier_payment', number: String(r.SupplierInvoicePayment.Number), invoiceRef: p.invoiceRef };
  }

  async findSupplierPayment(p: SupplierPaymentPayload): Promise<LedgerRef | null> {
    // En faktura betalas i regel en gång, så samma
    // belopp och datum på samma faktura räknas som vår betalning oavsett vem som registrerade den.
    const q = new URLSearchParams({ invoicenumber: p.invoiceRef, limit: '500' });
    const r = await this.http.get<{ SupplierInvoicePayments?: FxSupplierPayment[] }>(`${PATHS.supplierInvoicePayments}?${q}`);
    const hit = (r.SupplierInvoicePayments ?? []).find(
      (x) => String(x.InvoiceNumber) === p.invoiceRef && ore(x.Amount ?? 0) === p.amountOre && (x.PaymentDate ?? '') === p.paymentDate,
    );
    return hit ? { kind: 'supplier_payment', number: String(hit.Number), invoiceRef: p.invoiceRef } : null;
  }

  async paymentsOn(kind: 'supplier' | 'customer', ref: string): Promise<LedgerPaymentInfo[]> {
    const q = new URLSearchParams({ invoicenumber: ref, limit: '500' });
    if (kind === 'supplier') {
      const r = await this.http.get<{ SupplierInvoicePayments?: FxSupplierPayment[] }>(`${PATHS.supplierInvoicePayments}?${q}`);
      return (r.SupplierInvoicePayments ?? []).filter((x) => String(x.InvoiceNumber) === ref)
        .map((x) => ({ number: String(x.Number), amountOre: ore(x.Amount ?? 0), date: x.PaymentDate ?? '', info: String((x as unknown as Record<string, unknown>)[MARKER_FIELDS.supplierPayment] ?? '') }));
    }
    const r = await this.http.get<{ InvoicePayments?: FxInvoicePayment[] }>(`${PATHS.invoicePayments}?${q}`);
    return (r.InvoicePayments ?? []).filter((x) => String(x.InvoiceNumber) === ref)
      .map((x) => ({ number: String(x.Number), amountOre: ore(x.Amount ?? 0), date: x.PaymentDate ?? '', info: '' }));
  }

  async bookkeepSupplierPayment(ref: LedgerRef): Promise<void> {
    if (ref.kind !== 'supplier_payment') throw new Error('Fel typ av referens');
    const cur = await this.http.get<{ SupplierInvoicePayment: FxSupplierPayment }>(PATHS.supplierInvoicePayment(ref.number));
    if (cur.SupplierInvoicePayment.Booked) return;
    await this.http.put(PATHS.supplierInvoicePaymentBookkeep(ref.number));
  }

  async createCustomerPayment(p: CustomerPaymentPayload): Promise<LedgerRef> {
    const mode = await this.modeOfPaymentFor(p.bankAccount);
    const r = await this.http.post<{ InvoicePayment: FxInvoicePayment }>(PATHS.invoicePayments, {
      InvoicePayment: { InvoiceNumber: Number(p.invoiceNumber), Amount: kr(p.amountOre), PaymentDate: p.paymentDate, ModeOfPayment: mode },
    });
    return { kind: 'customer_payment', number: String(r.InvoicePayment.Number), invoiceNumber: p.invoiceNumber };
  }

  async findCustomerPayment(p: CustomerPaymentPayload): Promise<LedgerRef | null> {
    // Som för leverantörsbetalningar: samma faktura, belopp och datum räknas som vår inbetalning.
    const q = new URLSearchParams({ invoicenumber: p.invoiceNumber, limit: '500' });
    const r = await this.http.get<{ InvoicePayments?: FxInvoicePayment[] }>(`${PATHS.invoicePayments}?${q}`);
    const hit = (r.InvoicePayments ?? []).find(
      (x) => String(x.InvoiceNumber) === p.invoiceNumber && ore(x.Amount ?? 0) === p.amountOre && (x.PaymentDate ?? '') === p.paymentDate,
    );
    return hit ? { kind: 'customer_payment', number: String(hit.Number), invoiceNumber: p.invoiceNumber } : null;
  }

  async bookkeepCustomerPayment(ref: LedgerRef): Promise<void> {
    if (ref.kind !== 'customer_payment') throw new Error('Fel typ av referens');
    const cur = await this.http.get<{ InvoicePayment: FxInvoicePayment }>(PATHS.invoicePayment(ref.number));
    if (cur.InvoicePayment.Booked) return;
    await this.http.put(PATHS.invoicePaymentBookkeep(ref.number));
  }

  async attachFile(ref: LedgerRef, file: FileToAttach): Promise<void> {
    if (ref.kind === 'supplier_payment' || ref.kind === 'customer_payment') return; // Betalningen har inget eget underlag; kontoutdraget räcker.
    const connect = (fileId: string) =>
      ref.kind === 'supplier_invoice'
        ? this.http.post(PATHS.supplierInvoiceFileConnections, { SupplierInvoiceFileConnection: { FileId: fileId, SupplierInvoiceNumber: ref.givenNumber } })
        : this.http.post(PATHS.voucherFileConnections, { VoucherFileConnection: { FileId: fileId, VoucherNumber: ref.number, VoucherSeries: ref.series, VoucherYear: ref.year } });
    if (file.ledgerFileId) {
      // Filen kom från inkorgen: koppla den, så att den lämnar inkorgen och inte finns två gånger.
      try {
        await connect(file.ledgerFileId);
        return;
      } catch (e) {
        // Borttagen eller flyttad i Fortnox sedan den hämtades: ladda upp Boks kopia i stället.
        if (!(e instanceof LedgerRejected)) throw e;
      }
    }
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(file.bytes)], { type: file.mime }), file.filename);
    const up = await this.http.upload<{ File: { Id: string } }>(PATHS.inbox, form);
    await connect(up.File.Id);
  }

  /**
   * Filer i inkorgen: roten och mapparna för leverantörsfakturor och verifikationer.
   * Kundfakturor, lön och andra mappar hoppas över. Fortnox flyttar en fil ur inkorgen när den kopplas,
   * så det som ligger kvar är inte bokfört med underlag.
   * VERIFIERA mappnamnen och id:na (inbox_s, inbox_v) mot Fortnox.
   */
  async inboxFiles(): Promise<InboxFile[]> {
    const root = await this.http.get<{ Folder?: FxInboxFolder }>(PATHS.inbox);
    const out: InboxFile[] = [];
    const take = (f: FxInboxFolder | undefined, name: string) => {
      for (const x of f?.Files ?? []) if (x.Id) out.push({ id: String(x.Id), name: String(x.Name ?? 'underlag'), size: Number(x.Size ?? 0), folder: name });
    };
    take(root.Folder, 'Inkorgen');
    for (const sub of root.Folder?.Folders ?? []) {
      const id = String(sub.Id ?? '');
      const name = String(sub.Name ?? id);
      if (!INBOX_FOLDER_IDS.has(id) && !INBOX_FOLDER_NAMES.test(name)) continue;
      const r = await this.http.get<{ Folder?: FxInboxFolder }>(PATHS.inboxItem(id));
      take(r.Folder, name);
    }
    return out;
  }

  async downloadInboxFile(id: string): Promise<Buffer> {
    return this.http.getBytes(PATHS.inboxItem(id));
  }

  async supplierInvoiceHistory(fromDate: string, onProgress?: (n: number) => void): Promise<HistoryInvoice[]> {
    // Leverantörernas org.nr: fakturan har bara leverantörsnumret.
    const sup = new Map<string, FxSupplier>();
    for (let page = 1; page < 200; page++) {
      const r = await this.http.get<{ Suppliers?: FxSupplier[]; MetaInformation?: { '@TotalPages'?: number } }>(`${PATHS.suppliers}?limit=500&page=${page}`);
      for (const x of r.Suppliers ?? []) sup.set(String(x.SupplierNumber), x);
      if (page >= Number(r.MetaInformation?.['@TotalPages'] ?? 1)) break;
    }
    const list: FxHistoryInvoice[] = [];
    for (let page = 1; page < 200; page++) {
      const q = new URLSearchParams({ fromdate: fromDate, limit: '500', page: String(page) });
      const r = await this.http.get<{ SupplierInvoices?: FxHistoryInvoice[]; MetaInformation?: { '@TotalPages'?: number } }>(`${PATHS.supplierInvoices}?${q}`);
      // Listan har inte alltid Booked med. Bara det som säkert är makulerat eller obokfört hoppas över här.
      list.push(...(r.SupplierInvoices ?? []).filter((x) => x.Booked !== false && x.Cancelled !== true));
      if (page >= Number(r.MetaInformation?.['@TotalPages'] ?? 1)) break;
    }
    const out: HistoryInvoice[] = [];
    for (const item of list) {
      // Listan har inte alltid raderna med. Då hämtas fakturan.
      const full = item.SupplierInvoiceRows?.length ? item
        : (await this.http.get<{ SupplierInvoice: FxHistoryInvoice }>(PATHS.supplierInvoice(String(item.GivenNumber)))).SupplierInvoice;
      if (full.Booked === false || full.Cancelled === true) continue;
      const s = sup.get(String(item.SupplierNumber));
      out.push({
        externalId: String(item.GivenNumber),
        supplierNo: String(item.SupplierNumber),
        supplierOrgnr: s?.OrganisationNumber || null,
        supplierName: s?.Name || item.SupplierName || `Leverantör ${item.SupplierNumber}`,
        date: String(full.InvoiceDate ?? item.InvoiceDate ?? fromDate),
        currency: String(full.Currency ?? 'SEK'),
        totalOre: full.Credit ? -Math.abs(ore(full.Total ?? 0)) : ore(full.Total ?? 0),
        vatOre: Math.abs(ore(full.VAT ?? 0)),
        rows: (full.SupplierInvoiceRows ?? []).map((r) => ({ account: Number(r.Account), debitOre: ore(r.Debit ?? 0), creditOre: ore(r.Credit ?? 0) })),
      });
      onProgress?.(out.length);
    }
    return out;
  }

  /** Verifikationer med rader i perioden. skip hoppar över verifikationer innan de hämtas en och en. */
  private async vouchersBetween(from: string, to: string | null, skip: (v: FxVoucherItem) => boolean, onProgress?: (n: number) => void, onlyYear?: string): Promise<HistoryVoucher[]> {
    const fy = await this.http.get<{ FinancialYears?: Array<{ Id: number | string; FromDate: string; ToDate: string }> }>(`${PATHS.financialYears}?limit=500`);
    const items: FxVoucherItem[] = [];
    for (const y of (fy.FinancialYears ?? []).filter((x) => x.ToDate >= from && (!to || x.FromDate <= to) && (!onlyYear || String(x.Id) === onlyYear))) {
      for (let page = 1; page < 200; page++) {
        const q = new URLSearchParams({ financialyear: String(y.Id), fromdate: from, ...(to ? { todate: to } : {}), limit: '500', page: String(page) });
        const r = await this.http.get<{ Vouchers?: FxVoucherItem[]; MetaInformation?: { '@TotalPages'?: number } }>(`${PATHS.vouchers}?${q}`);
        for (const v of r.Vouchers ?? []) {
          const d = v.TransactionDate ?? from;
          if (d < from || (to && d > to) || skip(v)) continue;
          items.push({ ...v, Year: v.Year ?? y.Id });
        }
        if (page >= Number(r.MetaInformation?.['@TotalPages'] ?? 1)) break;
      }
    }
    const out: HistoryVoucher[] = [];
    for (const v of items) {
      // Listan har inte raderna. Varje verifikation hämtas för sig.
      const full = v.VoucherRows?.length ? v
        : (await this.http.get<{ Voucher: FxVoucherItem }>(PATHS.voucher(v.VoucherSeries, Number(v.VoucherNumber), Number(v.Year)))).Voucher;
      out.push({
        externalId: `${v.Year}:${v.VoucherSeries}${v.VoucherNumber}`,
        date: String(full.TransactionDate ?? v.TransactionDate ?? from),
        description: String(full.Description ?? v.Description ?? ''),
        referenceType: full.ReferenceType ?? v.ReferenceType ?? null,
        rows: (full.VoucherRows ?? []).filter((r) => !r.Removed).map((r) => ({ account: Number(r.Account), debitOre: ore(r.Debit ?? 0), creditOre: ore(r.Credit ?? 0) })),
      });
      onProgress?.(out.length);
    }
    return out;
  }

  async voucherHistory(fromDate: string, onProgress?: (n: number) => void): Promise<HistoryVoucher[]> {
    return this.vouchersBetween(fromDate, null, (v) => !!v.ReferenceType && SKIPPED_REFERENCE_TYPES.has(v.ReferenceType), onProgress);
  }

  async periodRows(from: string, to: string, onProgress?: (n: number) => void) {
    return (await this.vouchersBetween(from, to, () => false, onProgress)).flatMap((v) => v.rows);
  }

  async financialYears(): Promise<LedgerYear[]> {
    const r = await this.http.get<{ FinancialYears?: Array<{ Id: number | string; FromDate: string; ToDate: string }> }>(`${PATHS.financialYears}?limit=500`);
    return (r.FinancialYears ?? []).map((y) => ({ id: String(y.Id), from: y.FromDate, to: y.ToDate }));
  }

  /** VERIFIERA i ett bolag: att listan har BalanceBroughtForward. Saknas den blir ingående balans null. */
  async accounts(yearId: string): Promise<LedgerAccount[]> {
    const out: LedgerAccount[] = [];
    for (let page = 1; page < 50; page++) {
      const r = await this.http.get<{ Accounts?: Array<{ Number: number | string; Description?: string; BalanceBroughtForward?: number | string | null; SRU?: number | string | null }>; MetaInformation?: { '@TotalPages'?: number } }>(
        `/accounts?${new URLSearchParams({ financialyear: yearId, limit: '500', page: String(page) })}`);
      for (const a of r.Accounts ?? []) {
        out.push({ number: Number(a.Number), name: a.Description ?? '', ibOre: a.BalanceBroughtForward == null ? null : ore(a.BalanceBroughtForward), sru: a.SRU ? String(a.SRU) : null });
      }
      if (page >= Number(r.MetaInformation?.['@TotalPages'] ?? 1)) break;
    }
    return out;
  }

  async yearVouchers(year: LedgerYear, known: Set<string>, onProgress?: (n: number) => void) {
    return this.vouchersBetween(year.from, year.to, (v) => known.has(`${v.Year ?? year.id}:${v.VoucherSeries}${v.VoucherNumber}`), onProgress, year.id);
  }

  async customerInvoices(paidSince: string) {
    const list = async (q: Record<string, string>, maxPages: number) => {
      const out: FxInvoice[] = [];
      for (let page = 1; page <= maxPages; page++) {
        const r = await this.http.get<{ Invoices?: FxInvoice[]; MetaInformation?: { '@TotalPages'?: number } }>(`${PATHS.invoices}?${new URLSearchParams({ ...q, limit: '500', page: String(page) })}`);
        out.push(...(r.Invoices ?? []).filter((x) => !x.Cancelled));
        if (page >= Number(r.MetaInformation?.['@TotalPages'] ?? 1)) break;
      }
      return out;
    };
    const map = (x: FxInvoice): CustomerInvoice => ({
      number: String(x.DocumentNumber), customer: x.CustomerName ?? '', date: String(x.InvoiceDate ?? ''), dueDate: String(x.DueDate ?? x.InvoiceDate ?? ''),
      currency: x.Currency ?? 'SEK', totalOre: ore(x.Total ?? 0), balanceOre: ore(x.Balance ?? 0), sent: !!x.Sent, paidDate: x.FinalPayDate || null, ocr: x.OCR || null,
    });
    const unpaid = (await list({ filter: 'unpaid' }, 20)).map(map);
    // Betalda: fakturadatum sedan paidSince räcker för betaltiden. Max 1000 st.
    const paid = (await list({ filter: 'fullypaid', fromdate: paidSince }, 2)).map(map);
    return { unpaid, paid };
  }

  async unpaidSupplierInvoices(): Promise<LedgerPayable[]> {
    const out: LedgerPayable[] = [];
    for (let page = 1; page <= 20; page++) {
      const q = new URLSearchParams({ filter: 'unpaid', limit: '500', page: String(page) });
      const r = await this.http.get<{ SupplierInvoices?: FxSupplierInvoice[]; MetaInformation?: { '@TotalPages'?: number } }>(`${PATHS.supplierInvoices}?${q}`);
      for (const x of r.SupplierInvoices ?? []) {
        if (x.Cancelled) continue;
        out.push({
          givenNumber: String(x.GivenNumber), supplierNo: String(x.SupplierNumber), supplierName: x.SupplierName ?? '', invoiceNo: String(x.InvoiceNumber ?? ''),
          ocr: x.OCR || null, date: String(x.InvoiceDate ?? ''), dueDate: String(x.DueDate ?? x.InvoiceDate ?? ''), currency: x.Currency ?? 'SEK',
          totalOre: ore(x.Total ?? 0), balanceOre: ore(x.Balance ?? 0), booked: x.Booked !== false,
        });
      }
      if (page >= Number(r.MetaInformation?.['@TotalPages'] ?? 1)) break;
    }
    return out;
  }

  async lockedThrough(): Promise<string | null> {
    const r = await this.http.get<{ LockedPeriod?: { EndDate?: string | null } }>(PATHS.lockedPeriod);
    return r.LockedPeriod?.EndDate || null;
  }
}
