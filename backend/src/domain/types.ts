import type { Ore } from './money.js';

export type Outcome = 'auto' | 'ask_customer' | 'consultant' | 'block';

export type Channel = 'email' | 'upload' | 'photo' | 'peppol' | 'fortnox';

export type PaidWith = 'company_card' | 'own_money';

/** Fakta om en faktura eller ett kvitto som tolkningen har läst ut. Alla belopp i öre. */
export interface InvoiceFacts {
  /** receipt: kvitto, redan betalt. Bokförs som verifikation mot betalkontot. */
  kind: 'invoice' | 'credit_note' | 'receipt';
  supplierOrgnr: string;
  supplierName: string;
  invoiceNo: string;
  creditForInvoiceNo?: string;
  invoiceDate: string; // YYYY-MM-DD
  dueDate?: string;
  currency: string;
  netOre: Ore;
  vatOre: Ore;
  totalOre: Ore;
  /** Momssatser som förekommer på fakturan, i procent. */
  vatRates: number[];
  buyerOrgnr?: string;
  bankgiro?: string;
  ocr?: string;
  channel: Channel;
  /** Nyckelfält och om tolkningen kunde peka ut deras källa i underlaget. */
  fields: Array<{ name: string; hasSource: boolean; confidence: number; methodsAgree: boolean }>;
}

export type RuleMode = 'shadow' | 'suggest' | 'auto' | 'paused';

export interface RuleVersion {
  id: string;
  version: number;
  account: number;
  vatRate: number;
  limitOre?: Ore | null;
  mode: RuleMode;
}

export interface DecisionContext {
  client: { orgnr: string; autoLimitOre: Ore };
  /** Leverantören i klientens register, om den finns. */
  supplier?: { bankgiro?: string | null };
  rule?: RuleVersion;
  /** Sista låsta datum i huvudboken (inklusive), om något. */
  lockedThrough?: string | null;
  duplicate: 'certain' | 'possible' | 'none';
  /** Medianbelopp för leverantören, för att hitta ovanliga belopp. */
  supplierMedianOre?: Ore | null;
  /** Minsta konfidens för nyckelfält, per klient. */
  minFieldConfidence: number;
}

export interface Check {
  code: string;
  /** ok = godkänd, warn = information utan påverkan, fail = påverkar beslutet. */
  level: 'ok' | 'warn' | 'fail';
  message: string;
}

export interface Decision {
  outcome: Outcome;
  reasons: string[];
  checks: Check[];
}

export interface VoucherLine {
  account: number;
  debitOre: Ore;
  creditOre: Ore;
}
