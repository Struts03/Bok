import type { BBox } from './textlayer.js';

export type DocType =
  | 'supplier_invoice' | 'credit_note' | 'reminder' | 'receipt' | 'customer_invoice'
  | 'statement' | 'contract' | 'not_accounting' | 'unreadable';

export const DOC_TYPES: DocType[] = ['supplier_invoice', 'credit_note', 'reminder', 'receipt', 'customer_invoice', 'statement', 'contract', 'not_accounting', 'unreadable'];

/** Fältnamnen är desamma som i InvoiceFacts. Belopp i öre, datum ÅÅÅÅ-MM-DD, org.nr NNNNNN-NNNN. */
export type FieldName =
  | 'supplierName' | 'supplierOrgnr' | 'buyerOrgnr' | 'invoiceNo' | 'creditForInvoiceNo'
  | 'invoiceDate' | 'dueDate' | 'currency' | 'netOre' | 'vatOre' | 'totalOre' | 'vatRates' | 'bankgiro' | 'ocr';

export interface Candidate {
  value: string;
  page?: number;
  bbox?: BBox;
  sourceText?: string;
  confidence: number;
}

/** Det en tolkningsmetod kom fram till. */
export interface MethodResult {
  method: string;
  docType: DocType | null;
  fields: Partial<Record<FieldName, Candidate>>;
  notes: string[];
}
