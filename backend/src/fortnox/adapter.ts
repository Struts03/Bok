import type { VoucherLine } from '../domain/types.js';
import {
  LedgerRejected,
  type FileToAttach,
  type LedgerPort,
  type LedgerRef,
  type SupplierInvoicePayload,
  type SupplierPaymentPayload,
  type SupplierRef,
  type VoucherPayload,
} from '../ledger/port.js';
import { MARKER_FIELDS, PATHS } from './endpoints.js';
import type { FortnoxHttp } from './http.js';

/** Fortnox anger belopp i kronor med decimaler. Internt räknar vi i öre. */
const kr = (ore: number) => Math.round(ore) / 100;
const ore = (k: number | string) => Math.round(Number(k) * 100);
const digits = (s?: string | null) => (s ?? '').replace(/\D/g, '');

function rows(lines: VoucherLine[]) {
  return lines.map((l) => ({ Account: l.account, Debit: kr(l.debitOre), Credit: kr(l.creditOre) }));
}

interface FxSupplier { SupplierNumber: string; OrganisationNumber?: string; Name?: string }
interface FxSupplierInvoice {
  GivenNumber: string | number;
  SupplierNumber: string;
  InvoiceNumber?: string;
  Total?: number | string;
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

  async bookkeepSupplierPayment(ref: LedgerRef): Promise<void> {
    if (ref.kind !== 'supplier_payment') throw new Error('Fel typ av referens');
    const cur = await this.http.get<{ SupplierInvoicePayment: FxSupplierPayment }>(PATHS.supplierInvoicePayment(ref.number));
    if (cur.SupplierInvoicePayment.Booked) return;
    await this.http.put(PATHS.supplierInvoicePaymentBookkeep(ref.number));
  }

  async attachFile(ref: LedgerRef, file: FileToAttach): Promise<void> {
    if (ref.kind === 'supplier_payment') return; // Betalningen har inget eget underlag; kontoutdraget räcker.
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(file.bytes)], { type: file.mime }), file.filename);
    const up = await this.http.upload<{ File: { Id: string } }>(PATHS.inbox, form);
    if (ref.kind === 'supplier_invoice') {
      await this.http.post(PATHS.supplierInvoiceFileConnections, {
        SupplierInvoiceFileConnection: { FileId: up.File.Id, SupplierInvoiceNumber: ref.givenNumber },
      });
    } else {
      await this.http.post(PATHS.voucherFileConnections, {
        VoucherFileConnection: { FileId: up.File.Id, VoucherNumber: ref.number, VoucherSeries: ref.series, VoucherYear: ref.year },
      });
    }
  }

  async lockedThrough(): Promise<string | null> {
    const r = await this.http.get<{ LockedPeriod?: { EndDate?: string | null } }>(PATHS.lockedPeriod);
    return r.LockedPeriod?.EndDate || null;
  }
}
