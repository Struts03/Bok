/**
 * Facitkörning: vad Bok hade gjort med ett kontoutdrag, jämfört med det som redan är bokfört i Fortnox.
 * Rena funktioner. Inget här skriver.
 */
import { LEDGER_MATCH_DAYS, matchLedgerRows, type LedgerBankEntry } from './bank.js';

/** Boks förslag för en bankrad: vilka motkonton den hade bokfört på, eller null om Bok hade frågat. */
export interface Proposal { kind: string; label: string; accounts: number[] | null; sure: boolean; why: string }

export interface DryLine { idx: number; date: string; amountOre: number; text: string; proposal: Proposal }
export interface DryEntry extends LedgerBankEntry { text: string; /** Motkonton på verifikationen, utom bankkontot. */ counter: number[] }

/**
 * same: Fortnox har samma motkonto som Bok föreslog.
 * different: Bok hade bokfört på ett annat konto.
 * review: Bok hade frågat dig (ingen träff, eller osäker träff).
 * missing_in_ledger: raden finns i banken men inte på bankkontot i Fortnox.
 */
export type DryOutcome = 'same' | 'different' | 'review' | 'missing_in_ledger';

export interface DryRow extends DryLine { outcome: DryOutcome; voucher: { id: string; date: string; text: string; counter: number[] } | null }

export function compareWithLedger(lines: DryLine[], entries: DryEntry[], period: { from: string; to: string }) {
  const pairs = matchLedgerRows(lines.map((l) => ({ id: String(l.idx), date: l.date, amountOre: l.amountOre, resolved: false })), entries);
  const byVoucher = new Map(entries.map((e) => [e.voucher, e]));
  const used = new Set<string>();
  const rows: DryRow[] = lines.map((l) => {
    const p = pairs.get(String(l.idx));
    const e = p ? byVoucher.get(p.voucher)! : null;
    if (e) used.add(e.voucher);
    const voucher = e ? { id: e.voucher, date: e.date, text: e.text, counter: e.counter } : null;
    let outcome: DryOutcome;
    if (!e) outcome = 'missing_in_ledger';
    else if (!l.proposal.accounts || !l.proposal.sure) outcome = 'review';
    else outcome = l.proposal.accounts.some((a) => e.counter.includes(a)) ? 'same' : 'different';
    return { ...l, outcome, voucher };
  });
  // Bokningar på bankkontot i månaden som inte har någon rad i kontoutdraget.
  const missingInBank = entries.filter((e) => !used.has(e.voucher) && e.date >= period.from && e.date <= period.to);
  const count = (o: DryOutcome) => rows.filter((r) => r.outcome === o).length;
  return {
    rows, missingInBank,
    counts: { lines: rows.length, same: count('same'), different: count('different'), review: count('review'), missingInLedger: count('missing_in_ledger'), missingInBank: missingInBank.length },
    matchDays: LEDGER_MATCH_DAYS,
  };
}
