/**
 * Boks kopia av huvudboken. Hämtar räkenskapsår, kontoplan och nya verifikationer i bakgrunden,
 * och kör avstämningen på kopian. Fortnox läses, inget skrivs.
 */
import { withClients, type Db } from '../db/pool.js';
import { closingReview, type AccountInfo, type LedgerEntry } from '../domain/closing.js';
import type { VatPeriodKind } from '../domain/vat.js';
import type { LedgerPort } from '../ledger/port.js';
import { ConflictError, NotAllowedError } from './invoices.js';
import { receivables } from './receivables.js';
import { ledgerPayables, payablesOutstandingOre } from './payables.js';
import { loadYear } from './yearend.js';
import { bankBalanceCheck } from './bank.js';
import type { Check } from '../domain/closing.js';

/** Så många räkenskapsår bakåt som hålls i kopian: innevarande och två föregående, så att bokslut och årsredovisning har jämförelseår. */
const YEARS = 3;

export async function startLedgerSync(db: Db, ledger: LedgerPort, actor: string, clientId: string) {
  if (!ledger.financialYears || !ledger.accounts || !ledger.yearVouchers) throw new NotAllowedError('Huvudboken kan inte läsas i sin helhet');
  const id = await withClients(db, [clientId], async (tx) => {
    await tx.query("UPDATE ledger_syncs SET status = 'failed', error = 'Avbröts', finished_at = now() WHERE status = 'running' AND started_at < now() - interval '1 hour'");
    try {
      return (await tx.query("INSERT INTO ledger_syncs (client_id, status, started_by) VALUES ($1,'running',$2) RETURNING id", [clientId, actor])).rows[0].id as string;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new ConflictError('Bokföringen hämtas redan');
      throw e;
    }
  });
  const done = (async () => {
    let added = 0;
    try {
      const today = new Date().toISOString().slice(0, 10);
      const years = (await ledger.financialYears!()).filter((y) => y.from <= today).sort((a, b) => b.from.localeCompare(a.from)).slice(0, YEARS);
      for (const y of years) {
        const accounts = await ledger.accounts!(y.id);
        const known = await withClients(db, [clientId], async (tx) => {
          await tx.query(
            `INSERT INTO ledger_years (client_id, year_id, from_date, to_date) VALUES ($1,$2,$3,$4)
             ON CONFLICT (client_id, year_id) DO UPDATE SET from_date = EXCLUDED.from_date, to_date = EXCLUDED.to_date`, [clientId, y.id, y.from, y.to]);
          for (const a of accounts) {
            await tx.query(
              `INSERT INTO ledger_accounts (client_id, year_id, number, name, ib_ore, sru) VALUES ($1,$2,$3,$4,$5,$6)
               ON CONFLICT (client_id, year_id, number) DO UPDATE SET name = EXCLUDED.name, ib_ore = EXCLUDED.ib_ore, sru = EXCLUDED.sru`,
              [clientId, y.id, a.number, a.name, a.ibOre, a.sru]);
          }
          return new Set((await tx.query('SELECT external_id FROM ledger_vouchers WHERE year_id = $1', [y.id])).rows.map((r) => r.external_id as string));
        });
        const vouchers = await ledger.yearVouchers!(y, known, (n) => {
          if (n % 20) return;
          void withClients(db, [clientId], (tx) => tx.query('UPDATE ledger_syncs SET progress = $2 WHERE id = $1', [id, added + n])).catch(() => {});
        });
        // Varje verifikation sparas för sig, så att ett avbrott inte lämnar halva rader.
        for (const v of vouchers) {
          if (known.has(v.externalId)) continue;
          await withClients(db, [clientId], async (tx) => {
            const vid = (await tx.query(
              `INSERT INTO ledger_vouchers (client_id, year_id, external_id, voucher_date, description, reference_type) VALUES ($1,$2,$3,$4,$5,$6)
               ON CONFLICT (client_id, external_id) DO NOTHING RETURNING id`, [clientId, y.id, v.externalId, v.date, v.description, v.referenceType])).rows[0]?.id;
            if (!vid) return;
            for (const r of v.rows) {
              await tx.query('INSERT INTO ledger_rows (client_id, voucher_id, account, debit_ore, credit_ore) VALUES ($1,$2,$3,$4,$5)', [clientId, vid, r.account, r.debitOre, r.creditOre]);
            }
          });
          added++;
        }
      }
      await withClients(db, [clientId], (tx) => tx.query("UPDATE ledger_syncs SET status = 'done', new_vouchers = $2, progress = $2, finished_at = now() WHERE id = $1", [id, added]));
    } catch (e) {
      console.error(`${new Date().toISOString()} Hämtning av bokföringen misslyckades:`, e);
      await withClients(db, [clientId], (tx) => tx.query("UPDATE ledger_syncs SET status = 'failed', new_vouchers = $2, error = $3, finished_at = now() WHERE id = $1", [id, added, String((e as Error).message).slice(0, 500)]));
    }
  })();
  return { syncId: id, done };
}

/** Avstämningen för räkenskapsåret som innehåller dagens datum (eller det senaste i kopian). */
export async function closingStatus(db: Db, ledger: LedgerPort, clientId: string, today = new Date().toISOString().slice(0, 10)) {
  const data = await withClients(db, [clientId], async (tx) => {
    const sync = (await tx.query('SELECT status, progress, new_vouchers, error, started_at, finished_at FROM ledger_syncs ORDER BY started_at DESC LIMIT 1')).rows[0] ?? null;
    const lastDone = (await tx.query("SELECT max(finished_at) AS at FROM ledger_syncs WHERE status = 'done'")).rows[0].at ?? null;
    const year = (await tx.query(
      `SELECT year_id, to_char(from_date,'YYYY-MM-DD') AS from, to_char(to_date,'YYYY-MM-DD') AS to FROM ledger_years
       ORDER BY (from_date <= $1 AND to_date >= $1) DESC, from_date DESC LIMIT 1`, [today])).rows[0];
    const client = (await tx.query('SELECT vat_period, bank_account FROM clients WHERE id = $1', [clientId])).rows[0];
    if (!year) return { sync, lastDone, year: null, client };
    const accounts = (await tx.query('SELECT number, name, ib_ore FROM ledger_accounts WHERE year_id = $1', [year.year_id])).rows
      .map((a): AccountInfo => ({ number: a.number, name: a.name, ibOre: a.ib_ore == null ? null : Number(a.ib_ore) }));
    const rows = (await tx.query(
      `SELECT v.external_id, to_char(v.voucher_date,'YYYY-MM-DD') AS d, r.account, r.debit_ore, r.credit_ore
       FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id WHERE v.year_id = $1`, [year.year_id])).rows
      .map((r): LedgerEntry => ({ voucher: r.external_id, date: r.d, account: r.account, debitOre: Number(r.debit_ore), creditOre: Number(r.credit_ore) }));
    const vouchers = (await tx.query('SELECT count(*)::int AS n FROM ledger_vouchers WHERE year_id = $1', [year.year_id])).rows[0].n as number;
    // Året före, för att förklara ingående balanser som inte stämmer.
    const py = (await tx.query(
      `SELECT year_id, to_char(from_date,'YYYY-MM-DD') AS from, to_char(to_date,'YYYY-MM-DD') AS to FROM ledger_years
       WHERE to_date = $1::date - 1`, [year.from])).rows[0];
    const prev = py ? { from: py.from as string, to: py.to as string, ...(await loadYear(tx, py)) } : null;
    return { sync, lastDone, year, client, prev, accounts, rows, vouchers };
  });
  if (!data.year) return { sync: data.sync, lastDone: data.lastDone, year: null, review: null };
  // Kundreskontran används om den går att läsa. Annars hoppas den kontrollen över.
  const rc = await receivables(db, ledger, clientId).catch(() => null);
  const ap = payablesOutstandingOre(await ledgerPayables(ledger));
  const review = closingReview({
    year: { from: data.year.from, to: data.year.to }, accounts: data.accounts!, rows: data.rows!, today,
    vatKind: data.client.vat_period as VatPeriodKind, bankAccount: data.client.bank_account,
    receivablesOre: rc?.available ? rc.outstandingOre : null,
    prev: data.prev ?? null,
    // Bara för innevarande år: listan gäller i dag.
    payablesOre: data.year.to >= today ? ap : null,
  });
  const bal = await withClients(db, [clientId], (tx) => bankBalanceCheck(tx, data.client.bank_account));
  review.checks.push(bankCheck(bal, today));
  return { sync: data.sync, lastDone: data.lastDone, bankAccount: data.client.bank_account as number, year: { ...data.year, vouchers: data.vouchers }, review, bankBalance: bal };
}

const krf = (ore: number) => new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 }).format(Math.trunc(ore / 100));

/** Kontrollen av bankens saldo mot bankkontot, som en konsult gör varje månad. */
export function bankCheck(b: Awaited<ReturnType<typeof bankBalanceCheck>>, today: string): Check {
  if (!b) return { level: 'info', title: 'Bankens saldo är inte avstämt', detail: 'Läs in ett kontoutdrag med saldokolumn (eller camt.053) under Bank, så jämför Bok saldot med bokföringen.' };
  const old = (Date.parse(today) - Date.parse(b.date)) / 86_400_000 > 40;
  if (b.differenceOre == null) return { level: 'info', title: `Bokföringen för ${b.date} är inte hämtad`, detail: 'Hämta bokföringen så att saldot kan jämföras.' };
  if (b.differenceOre === 0) {
    return old ? { level: 'warn', title: `Banken stämde med ${b.account} den ${b.date}, men kontoutdraget är gammalt`, detail: 'Läs in ett nytt kontoutdrag.' }
      : { level: 'ok', title: `Bankens saldo stämmer med ${b.account} den ${b.date}` };
  }
  const parts = [
    b.unbooked.count ? `${b.unbooked.count} bankrader för ${krf(b.unbooked.ore)} kr är inte bokförda än` : '',
    b.notInCopy.count ? `${b.notInCopy.count} bokningar för ${krf(b.notInCopy.ore)} kr syns efter nästa hämtning` : '',
  ].filter(Boolean);
  const rest = b.unexplainedOre ?? 0;
  return {
    level: rest === 0 ? 'warn' : 'fail',
    title: `Banken visar ${krf(b.bankOre)} kr den ${b.date}, ${b.account} visar ${krf(b.ledgerOre!)} kr`,
    detail: [...parts, rest ? `${krf(rest)} kr förklaras inte av bankraderna. Leta efter en bokning på ${b.account} som inte finns i banken, eller en bankrad markerad Bokförs inte som saknas i bokföringen.` : 'Skillnaden förklaras av raderna ovan.'].join('. '),
  };
}
