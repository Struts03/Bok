/**
 * Kundfakturor: vad som är obetalt, vad som är förfallet och hur fort kunderna brukar betala.
 * Läses direkt från huvudboken och sparas en kort stund, så att startsidan inte belastar Fortnox.
 * Inbetalningar från banken prickas av via bankmatchningen (openReceivables nedan).
 */
import { withClients, type Db } from '../db/pool.js';
import { LedgerRejected, type CustomerInvoice, type LedgerPort } from '../ledger/port.js';

const DAY = 86_400_000;
const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);
const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; value: Receivables }>();

export interface CustomerStats { customer: string; paid: number; avgDaysLate: number }
export type Receivables =
  | { available: false; reason: string; needsScope?: boolean }
  | {
    available: true;
    fetchedAt: string;
    unpaid: Array<CustomerInvoice & { daysOverdue: number; usuallyLate: number | null }>;
    recentlyPaid: Array<CustomerInvoice & { daysLate: number }>;
    outstandingOre: number;
    overdueOre: number;
    overdueCount: number;
    dueSoonOre: number;
    foreignCount: number;
    avgDaysToPay: number | null;
    slowPayers: CustomerStats[];
  };

/** Räknar fram översikten. Ren funktion: allt kommer in som argument. */
export function summarize(data: { unpaid: CustomerInvoice[]; paid: CustomerInvoice[] }, today: string): Extract<Receivables, { available: true }> {
  const paid = data.paid.filter((x) => x.paidDate);
  const byCustomer = new Map<string, number[]>();
  for (const x of paid) byCustomer.set(x.customer, [...(byCustomer.get(x.customer) ?? []), days(x.dueDate, x.paidDate!)]);
  const avg = (a: number[]) => Math.round(a.reduce((s, n) => s + n, 0) / a.length);
  const late = (c: string) => { const a = byCustomer.get(c); return a && a.length >= 2 ? avg(a) : null; };

  const sek = data.unpaid.filter((x) => x.currency === 'SEK');
  const unpaid = data.unpaid
    .map((x) => ({ ...x, daysOverdue: Math.max(0, days(x.dueDate, today)), usuallyLate: late(x.customer) }))
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const overdue = sek.filter((x) => x.dueDate < today);
  const soonLimit = new Date(Date.parse(today) + 7 * DAY).toISOString().slice(0, 10);
  return {
    available: true,
    fetchedAt: new Date().toISOString(),
    unpaid,
    recentlyPaid: paid.map((x) => ({ ...x, daysLate: days(x.dueDate, x.paidDate!) })).sort((a, b) => b.paidDate!.localeCompare(a.paidDate!)).slice(0, 15),
    outstandingOre: sek.reduce((s, x) => s + x.balanceOre, 0),
    overdueOre: overdue.reduce((s, x) => s + x.balanceOre, 0),
    overdueCount: overdue.length,
    dueSoonOre: sek.filter((x) => x.dueDate >= today && x.dueDate <= soonLimit).reduce((s, x) => s + x.balanceOre, 0),
    foreignCount: data.unpaid.length - sek.length,
    avgDaysToPay: paid.length ? avg(paid.map((x) => days(x.date, x.paidDate!))) : null,
    slowPayers: [...byCustomer].filter(([, a]) => a.length >= 2 && avg(a) > 5)
      .map(([customer, a]) => ({ customer, paid: a.length, avgDaysLate: avg(a) })).sort((a, b) => b.avgDaysLate - a.avgDaysLate).slice(0, 5),
  };
}

export async function receivables(db: Db, ledger: LedgerPort, clientId: string, opts: { fresh?: boolean; today?: string } = {}): Promise<Receivables> {
  const hit = cache.get(clientId);
  if (!opts.fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  if (!ledger.customerInvoices) return { available: false, reason: 'Huvudboken har inga kundfakturor att läsa.' };
  const scopes = await withClients(db, [clientId], async (tx) => (await tx.query('SELECT scopes FROM ledger_connections WHERE client_id = $1', [clientId])).rows[0]?.scopes as string | null | undefined);
  const noScope: Receivables = { available: false, needsScope: true, reason: 'Kopplingen till Fortnox saknar behörighet till kundfakturor. Koppla om Fortnox, så ber Bok om den.' };
  if (scopes && !scopes.split(/[\s,]+/).includes('invoice')) return noScope;
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const since = new Date(Date.parse(today) - 180 * DAY).toISOString().slice(0, 10);
  let value: Receivables;
  try {
    value = summarize(await ledger.customerInvoices(since), today);
  } catch (e) {
    if (e instanceof LedgerRejected && /\b403\b|behörighet|scope/i.test(e.message)) return noScope;
    throw e;
  }
  cache.set(clientId, { at: Date.now(), value });
  return value;
}

/**
 * Obetalda kundfakturor i kronor, för bankmatchningen. Läses färskt varje gång, så att en faktura
 * som redan prickats av i Fortnox inte matchas igen. Utan behörighet eller vid fel: ingen lista.
 */
export async function openReceivables(db: Db, ledger: LedgerPort, clientId: string): Promise<import('../domain/bank.js').OpenReceivable[]> {
  if (!ledger.customerInvoices || !ledger.createCustomerPayment) return [];
  const scopes = await withClients(db, [clientId], async (tx) => (await tx.query('SELECT scopes FROM ledger_connections WHERE client_id = $1', [clientId])).rows[0]?.scopes as string | null | undefined);
  if (scopes && !scopes.split(/[\s,]+/).includes('invoice')) return [];
  try {
    const { unpaid } = await ledger.customerInvoices(new Date().toISOString().slice(0, 10));
    return unpaid.filter((x) => x.currency === 'SEK' && x.balanceOre > 0)
      .map((x) => ({ number: x.number, customer: x.customer, ocr: x.ocr ?? null, balanceOre: x.balanceOre, dueDate: x.dueDate }));
  } catch {
    return [];
  }
}
