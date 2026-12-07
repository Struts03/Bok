/**
 * DEMO: en huvudbok i minnet, för att köra hela produkten lokalt utan Fortnox.
 * Används bara när LEDGER=memory. Allt försvinner när servern startas om.
 */
import type { FileToAttach, LedgerPort, LedgerRef, SupplierInvoicePayload, SupplierRef, VoucherPayload } from './port.js';

export class MemoryLedger implements LedgerPort {
  readonly invoices: Array<{ givenNumber: string; supplierNo: string; invoiceNo: string; totalOre: number; comments: string; booked: boolean; files: string[] }> = [];
  readonly vouchers: Array<{ series: string; number: number; description: string }> = [];
  private suppliers: Array<{ no: string; orgnr: string }> = [];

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
    return { kind: 'voucher', series: p.series, number, year: new Date().getFullYear() };
  }
  async findVoucher(p: VoucherPayload, marker: string) {
    const v = this.vouchers.find((x) => x.series === p.series && x.description.includes(marker));
    return v ? { kind: 'voucher' as const, series: v.series, number: v.number, year: new Date().getFullYear() } : null;
  }
  async attachFile(ref: LedgerRef, file: FileToAttach) {
    if (ref.kind === 'supplier_invoice') this.invoices.find((x) => x.givenNumber === ref.givenNumber)?.files.push(file.filename);
  }
  async lockedThrough() {
    return null;
  }
}
