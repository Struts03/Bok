import type { InvoiceFacts, RuleVersion, VoucherLine } from './types.js';

/** Konton enligt BAS. Kan göras klientunika senare. */
export const ACCOUNTS = {
  supplierPayables: 2440,
  inputVat: 2641,
  bank: 1930,
} as const;

/**
 * Bygger konteringen för en leverantörsfaktura eller kreditfaktura i SEK med en momssats.
 * Kostnadskontot kommer från regeln eller från konsulten.
 */
export function supplierInvoiceLines(f: Pick<InvoiceFacts, 'kind' | 'netOre' | 'vatOre' | 'totalOre'>, costAccount: number): VoucherLine[] {
  const lines: VoucherLine[] = [
    { account: costAccount, debitOre: f.netOre, creditOre: 0 },
    { account: ACCOUNTS.inputVat, debitOre: f.vatOre, creditOre: 0 },
    { account: ACCOUNTS.supplierPayables, debitOre: 0, creditOre: f.totalOre },
  ];
  // Kreditfaktura: beloppen är negativa och vänds till motsatt sida.
  return lines
    .map((l) => (l.debitOre < 0 || l.creditOre < 0 ? { account: l.account, debitOre: 0 - l.creditOre || 0, creditOre: 0 - l.debitOre || 0 } : l))
    .filter((l) => l.debitOre !== 0 || l.creditOre !== 0);
}

/** Kvitto: kostnad och ingående moms mot kontot det betalades från (företagskort eller utlägg). */
export function receiptLines(f: Pick<InvoiceFacts, 'netOre' | 'vatOre' | 'totalOre'>, costAccount: number, paymentAccount: number): VoucherLine[] {
  return [
    { account: costAccount, debitOre: f.netOre, creditOre: 0 },
    { account: ACCOUNTS.inputVat, debitOre: f.vatOre, creditOre: 0 },
    { account: paymentAccount, debitOre: 0, creditOre: f.totalOre },
  ].filter((l) => l.debitOre !== 0 || l.creditOre !== 0);
}

/** Kontering för en faktura eller ett kvitto med ett kostnadskonto. */
export function linesFor(f: Pick<InvoiceFacts, 'kind' | 'netOre' | 'vatOre' | 'totalOre'>, costAccount: number, receiptPaymentAccount: number): VoucherLine[] {
  return f.kind === 'receipt' ? receiptLines(f, costAccount, receiptPaymentAccount) : supplierInvoiceLines(f, costAccount);
}

export function linesFromRule(f: InvoiceFacts, rule: RuleVersion): VoucherLine[] {
  return supplierInvoiceLines(f, rule.account);
}

export function assertBalanced(lines: VoucherLine[]): void {
  if (lines.length < 2) throw new Error('En verifikation måste ha minst två rader');
  let d = 0;
  let k = 0;
  for (const l of lines) {
    if (!Number.isSafeInteger(l.debitOre) || !Number.isSafeInteger(l.creditOre)) throw new Error('Belopp måste vara heltal i öre');
    if (l.debitOre < 0 || l.creditOre < 0) throw new Error('Debet och kredit får inte vara negativa');
    if (l.debitOre > 0 && l.creditOre > 0) throw new Error('En rad kan inte ha både debet och kredit');
    if (!Number.isInteger(l.account) || l.account < 1000 || l.account > 8999) throw new Error(`Ogiltigt konto ${l.account}`);
    d += l.debitOre;
    k += l.creditOre;
  }
  if (d !== k) throw new Error(`Verifikationen balanserar inte: debet ${d} öre, kredit ${k} öre`);
}

/** Rättelse: vänder raderna i originalet och lägger in de rätta, som en ny verifikation. */
export function correctionLines(original: VoucherLine[], corrected: VoucherLine[]): VoucherLine[] {
  const reversed = original.map((l) => ({ account: l.account, debitOre: l.creditOre, creditOre: l.debitOre }));
  const net = new Map<number, number>();
  for (const l of [...reversed, ...corrected]) net.set(l.account, (net.get(l.account) ?? 0) + l.debitOre - l.creditOre);
  const lines = [...net.entries()]
    .filter(([, v]) => v !== 0)
    .map(([account, v]) => ({ account, debitOre: v > 0 ? v : 0, creditOre: v < 0 ? -v : 0 }));
  assertBalanced(lines);
  return lines;
}
