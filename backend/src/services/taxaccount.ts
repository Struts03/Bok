/**
 * Skattekontot: läs in transaktioner från Skatteverket, stäm av mot 1630 i Boks kopia av
 * huvudboken, bokför det som saknas i Fortnox och visa vad som dras härnäst.
 */
import { withClients, type Db } from '../db/pool.js';
import { classify, entryLines, matchEntries, monthlyDue, parseTaxAccount } from '../domain/taxaccount.js';
import { deadlineFor, periodContaining, previousPeriod, type VatPeriodKind } from '../domain/vat.js';
import type { LedgerPort, LedgerRef } from '../ledger/port.js';
import { NotAllowedError } from './invoices.js';
import { yearEndState } from './yearend.js';

export async function importTaxAccount(db: Db, actor: string, clientId: string, text: string, dryRun = false) {
  if (text.length > 500_000) throw new NotAllowedError('Texten är för lång');
  const { entries, skipped } = parseTaxAccount(text);
  if (!entries.length) throw new NotAllowedError('Hittade inga rader med datum och belopp. Kopiera tabellen med transaktioner från skattekontot i Skatteverkets e-tjänst.');
  // Löpnummer bland likadana rader: två räntor samma dag med samma belopp är två rader.
  const seen = new Map<string, number>();
  const withFp = entries.map((e) => {
    const k = `${e.date}|${e.text.toLowerCase()}|${e.amountOre}`;
    const n = (seen.get(k) ?? 0) + 1;
    seen.set(k, n);
    return { ...e, fingerprint: `${k}|${n}` };
  });
  const last = [...entries].sort((a, b) => a.date.localeCompare(b.date)).filter((e) => e.balanceOre != null).at(-1) ?? null;
  const summary = { rows: entries.length, skipped: skipped.length, from: entries.reduce((m, e) => (e.date < m ? e.date : m), entries[0]!.date),
    to: entries.reduce((m, e) => (e.date > m ? e.date : m), entries[0]!.date), sumOre: entries.reduce((s, e) => s + e.amountOre, 0),
    balanceOre: last?.balanceOre ?? null, balanceDate: last?.date ?? null };
  if (dryRun) return { ...summary, added: null };
  const added = await withClients(db, [clientId], async (tx) => {
    const imp = (await tx.query('INSERT INTO tax_account_imports (client_id, balance_ore, balance_date, rows_new, imported_by) VALUES ($1,$2,$3,0,$4) RETURNING id',
      [clientId, summary.balanceOre, summary.balanceDate, actor])).rows[0].id;
    let n = 0;
    for (const e of withFp) {
      const r = await tx.query(
        `INSERT INTO tax_account_entries (client_id, import_id, entry_date, text, amount_ore, fingerprint) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (client_id, fingerprint) DO NOTHING`, [clientId, imp, e.date, e.text, e.amountOre, e.fingerprint]);
      n += r.rowCount ?? 0;
    }
    await tx.query('UPDATE tax_account_imports SET rows_new = $2 WHERE id = $1', [imp, n]);
    return n;
  });
  return { ...summary, added };
}

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export async function taxAccountStatus(db: Db, clientId: string, today = new Date().toISOString().slice(0, 10)) {
  return withClients(db, [clientId], async (tx) => {
    const client = (await tx.query('SELECT bank_account, vat_period FROM clients WHERE id = $1', [clientId])).rows[0];
    const entries = (await tx.query(
      `SELECT id, to_char(entry_date,'YYYY-MM-DD') AS date, text, amount_ore, status, voucher_ref, decided_by FROM tax_account_entries ORDER BY entry_date DESC, created_at`)).rows
      .map((e) => ({ id: e.id as string, date: e.date as string, text: e.text as string, amountOre: Number(e.amount_ore), status: e.status as string, voucherRef: e.voucher_ref as string | null, decidedBy: e.decided_by as string | null }));
    const lastImport = (await tx.query('SELECT balance_ore, to_char(balance_date,\'YYYY-MM-DD\') AS balance_date, created_at, imported_by FROM tax_account_imports ORDER BY created_at DESC LIMIT 1')).rows[0] ?? null;
    const balanceRow = (await tx.query("SELECT balance_ore, to_char(balance_date,'YYYY-MM-DD') AS d FROM tax_account_imports WHERE balance_ore IS NOT NULL ORDER BY balance_date DESC, created_at DESC LIMIT 1")).rows[0] ?? null;

    // Konto 1630 i kopian: rader och ingående balans per år.
    const years = (await tx.query(`SELECT year_id, to_char(from_date,'YYYY-MM-DD') AS from, to_char(to_date,'YYYY-MM-DD') AS to FROM ledger_years ORDER BY from_date`)).rows;
    const rows = (await tx.query(
      `SELECT to_char(v.voucher_date,'YYYY-MM-DD') AS d, r.debit_ore, r.credit_ore FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id WHERE r.account = 1630`)).rows
      .map((r) => ({ date: r.d as string, amountOre: Number(r.debit_ore) - Number(r.credit_ore) }));
    const ib = new Map((await tx.query('SELECT year_id, ib_ore FROM ledger_accounts WHERE number = 1630')).rows.map((r) => [r.year_id as string, Number(r.ib_ore ?? 0)]));
    const ledgerBalance = (d: string) => {
      const y = years.find((x) => x.from <= d && x.to >= d) ?? years.filter((x) => x.to < d).at(-1);
      if (!y) return null;
      return (ib.get(y.year_id) ?? 0) + rows.filter((r) => r.date >= y.from && r.date <= d).reduce((s, r) => s + r.amountOre, 0);
    };

    // Matchning: bokförda och ignorerade räknas inte. Bokföringens rader matchas mot de öppna.
    const open = entries.filter((e) => e.status === 'open');
    const matched = matchEntries(open, rows);
    const items = open.map((e, i) => {
      const c = classify(e.text, client.bank_account);
      return { ...e, inLedger: matched.has(i), suggestion: c ? { ...c, lines: entryLines(e.amountOre, c.account) } : null };
    });
    const missing = items.filter((x) => !x.inLedger);

    // Vad som dras härnäst, ur bokföringen.
    const cur = years.find((x) => x.from <= today && x.to >= today);
    const sumAcc = async (from: number, to: number, until = today) => {
      if (!cur) return 0;
      const ibs = (await tx.query('SELECT coalesce(sum(ib_ore),0)::bigint AS s FROM ledger_accounts WHERE year_id = $1 AND number BETWEEN $2 AND $3', [cur.year_id, from, to])).rows[0].s;
      const mv = (await tx.query(
        `SELECT coalesce(sum(r.debit_ore - r.credit_ore),0)::bigint AS s FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id
         WHERE v.year_id = $1 AND r.account BETWEEN $2 AND $3 AND v.voucher_date <= $4`, [cur.year_id, from, to, until])).rows[0].s;
      return Number(ibs) + Number(mv);
    };
    const upcoming: Array<{ what: string; due: string; ore: number; note?: string }> = [];
    const vatKind = client.vat_period as VatPeriodKind;
    // Moms: det som står på 2650 och momskontona för den senast avslutade perioden.
    const lastVat = previousPeriod(periodContaining(vatKind, today));
    const vatDue = deadlineFor(vatKind, lastVat.end);
    // Momsen för perioden: saldot på momskontona vid periodens slut, minus det som betalats från 2650 efter det.
    const paidAfter = cur ? Number((await tx.query(
      `SELECT coalesce(sum(r.debit_ore),0)::bigint AS s FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id
       WHERE v.year_id = $1 AND r.account = 2650 AND v.voucher_date > $2 AND v.voucher_date <= $3`, [cur.year_id, lastVat.end, today])).rows[0].s) : 0;
    const vat = -(await sumAcc(2610, 2650, lastVat.end)) - paidAfter;
    if (vat > 0 && vatDue >= today) upcoming.push({ what: `Moms ${lastVat.label}`, due: vatDue, ore: vat, note: 'enligt 2610–2650 i bokföringen' });
    const payroll = -(await sumAcc(2710, 2739));
    if (payroll > 0) upcoming.push({ what: 'Arbetsgivaravgifter och avdragen skatt', due: monthlyDue(today.slice(0, 7)), ore: payroll, note: 'enligt 2710–2739' });
    // F-skatt: snittet av de senaste tre månadernas debiterade preliminärskatt.
    const prelRows = cur ? (await tx.query(
      `SELECT to_char(v.voucher_date,'YYYY-MM') AS m, sum(r.debit_ore - r.credit_ore)::bigint AS s FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id
       WHERE r.account = 2518 AND v.voucher_date > $1::date - interval '100 days' AND v.voucher_date <= $1 GROUP BY 1 ORDER BY 1`, [today])).rows : [];
    const prelMonthly = prelRows.length ? Math.round(prelRows.reduce((s, r) => s + Number(r.s), 0) / prelRows.length) : 0;
    if (prelMonthly > 0) {
      const thisMonthDue = `${today.slice(0, 7)}-${['01', '08'].includes(today.slice(5, 7)) ? 17 : 12}`;
      upcoming.push({ what: 'Preliminärskatt (F-skatt)', due: thisMonthDue >= today ? thisMonthDue : monthlyDue(today.slice(0, 7)), ore: prelMonthly, note: 'snitt de senaste månaderna, 2518' });
    }
    upcoming.sort((a, b) => a.due.localeCompare(b.due));
    const within = upcoming.filter((u) => u.due <= addDays(today, 45));
    const dueSum = within.reduce((s, u) => s + u.ore, 0);
    const skvBalance = balanceRow ? Number(balanceRow.balance_ore) : null;
    const startBalance = skvBalance ?? ledgerBalance(today) ?? 0;
    const shortfall = Math.max(0, dueSum - startBalance);

    // Preliminärskatt i år mot beräknad bolagsskatt.
    let prelim = null;
    if (cur) {
      const debited = (await tx.query(
        `SELECT coalesce(sum(r.debit_ore - r.credit_ore),0)::bigint AS s FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id WHERE v.year_id = $1 AND r.account = 2518`, [cur.year_id])).rows[0].s;
      const ye = await yearEndState(tx, clientId, cur.year_id, today);
      if (ye) {
        const elapsed = Math.min(12, (Number(today.slice(0, 4)) - Number(cur.from.slice(0, 4))) * 12 + Number(today.slice(5, 7)) - Number(cur.from.slice(5, 7)) + 1);
        const estTax = elapsed >= 11 ? ye.result.figures.taxOre : Math.round((ye.result.figures.taxOre * 12) / Math.max(elapsed, 1));
        prelim = { yearId: cur.year_id, paidOre: Number(debited), estimatedTaxOre: estTax, diffOre: estTax - Number(debited), monthsElapsed: elapsed };
      }
    }

    const ledgerAtSkv = balanceRow ? ledgerBalance(balanceRow.d) : null;
    return {
      lastImport: lastImport && { at: lastImport.created_at, by: lastImport.imported_by },
      skatteverket: balanceRow ? { balanceOre: skvBalance, date: balanceRow.d } : null,
      ledger: { balanceOre: ledgerBalance(today), atSkvDateOre: ledgerAtSkv },
      differenceOre: balanceRow && ledgerAtSkv != null ? skvBalance! - ledgerAtSkv : null,
      missing, missingSumOre: missing.reduce((s, x) => s + x.amountOre, 0),
      matchedCount: items.length - missing.length,
      done: entries.filter((e) => e.status !== 'open').slice(0, 30),
      upcoming, dueSoonOre: dueSum, shortfallOre: shortfall, payBy: within[0]?.due ?? null,
      prelim, hasCopy: years.length > 0,
      syncing: (await tx.query("SELECT 1 FROM ledger_syncs WHERE status = 'running' LIMIT 1")).rowCount! > 0,
    };
  });
}

const refText = (r: LedgerRef) => (r.kind === 'voucher' ? `${r.series}${r.number}` : '');

/** Bokför valda rader i Fortnox. Varje rad får vårt id, så att ett nytt försök inte skapar en dubblett. */
export async function bookTaxEntries(db: Db, ledger: LedgerPort, actor: string, clientId: string, ids: string[]) {
  const { entries, series, bank } = await withClients(db, [clientId], async (tx) => {
    const c = (await tx.query('SELECT receipt_series, bank_account FROM clients WHERE id = $1', [clientId])).rows[0];
    const e = (await tx.query(`SELECT id, to_char(entry_date,'YYYY-MM-DD') AS date, text, amount_ore FROM tax_account_entries WHERE id = ANY($1::uuid[]) AND status = 'open'`, [ids])).rows;
    return { entries: e, series: c.receipt_series as string, bank: c.bank_account as number };
  });
  const locked = await ledger.lockedThrough();
  const results: Array<{ id: string; ref?: string; error?: string }> = [];
  for (const e of entries) {
    const c = classify(e.text, bank);
    if (!c) { results.push({ id: e.id, error: 'Ingen kontering. Bokför den för hand i Fortnox.' }); continue; }
    if (locked && e.date <= locked) { results.push({ id: e.id, error: `Perioden är låst till och med ${locked}` }); continue; }
    const p = { series, transactionDate: e.date, description: `Skattekonto: ${e.text}`.slice(0, 120), lines: entryLines(Number(e.amount_ore), c.account) };
    const marker = `skk-${String(e.id).slice(0, 8)}`;
    try {
      const ref = (await ledger.findVoucher(p, marker)) ?? (await ledger.createVoucher(p, marker));
      await withClients(db, [clientId], (tx) => tx.query("UPDATE tax_account_entries SET status = 'booked', voucher_ref = $2, decided_by = $3 WHERE id = $1", [e.id, refText(ref), actor]));
      results.push({ id: e.id, ref: refText(ref) });
    } catch (err) {
      results.push({ id: e.id, error: String((err as Error).message).slice(0, 200) });
    }
  }
  return { booked: results.filter((r) => r.ref).length, results };
}

export async function ignoreTaxEntry(db: Db, actor: string, clientId: string, id: string) {
  await withClients(db, [clientId], async (tx) => {
    const r = await tx.query("UPDATE tax_account_entries SET status = 'ignored', decided_by = $2 WHERE id = $1 AND status = 'open'", [id, actor]);
    if (!r.rowCount) throw new NotAllowedError('Raden finns inte eller är redan avgjord');
  });
}
