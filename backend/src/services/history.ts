/**
 * Lär Bok av hur bolaget bokfört tidigare: leverantörsfakturorna i huvudboken läses,
 * leverantörerna läggs upp med sitt nummer i huvudboken, och där historiken är entydig
 * föreslås en regel med konto, moms och beloppsgräns. Inget bokförs, och ingen regel blir
 * automatisk förrän den godkänts (i ensamläge av ägaren, eftersom historiken räcker som bevis).
 */
import { audit, withClients, type Db } from '../db/pool.js';
import { costAccount, learn, limitFor, nameKey, vatRate, voucherAsInvoice, voucherCost, type HistoryInvoice, type HistoryVoucher } from '../domain/history.js';
import { normOrgnr, orgnrValid } from '../extraction/swedish.js';
import type { LedgerPort } from '../ledger/port.js';
import { ConflictError, NotAllowedError } from './invoices.js';
import { approveRuleVersion, linkVoucherHistory } from './rules.js';

type User = { id: string; name: string };
const SOURCE = 'fortnox';
export const HISTORY_MONTHS = 24;

export interface HistorySummary {
  invoices: number;
  suppliers: number;
  proposed: number;
  alreadyHadRule: number;
  withoutOrgnr: number;
  notLearned: Array<{ name: string; invoices: number; why: string }>;
  /** Verifikationer med en enkel kostnad (kortköp, betalningar utan leverantörsfaktura). */
  vouchers?: number;
  /** Återkommande kostnader i verifikationerna som Bok känner igen när ett underlag kommer. */
  recurring?: Array<{ name: string; account: number; vatRate: number; count: number }>;
  /** Regler som föreslogs direkt ur verifikationerna, för leverantörer som redan fanns. */
  proposedFromVouchers?: number;
}

function monthsBack(months: number, today = new Date()) {
  const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - months, 1));
  return d.toISOString().slice(0, 10);
}

/** Startar en import i bakgrunden. done blir klar när importen är färdig (för tester). */
export async function startHistoryImport(db: Db, ledger: LedgerPort, user: User, clientId: string, months = HISTORY_MONTHS) {
  if (!ledger.supplierInvoiceHistory) throw new NotAllowedError('Huvudboken har ingen historik att läsa');
  const from = monthsBack(months);
  const id = await withClients(db, [clientId], async (tx) => {
    // En import som avbröts av en omstart blir aldrig klar. Efter en timme räknas den som misslyckad.
    await tx.query("UPDATE history_imports SET status = 'failed', error = 'Avbröts', finished_at = now() WHERE status = 'running' AND started_at < now() - interval '1 hour'");
    try {
      return (await tx.query(
        "INSERT INTO history_imports (client_id, status, from_date, started_by) VALUES ($1,'running',$2,$3) RETURNING id",
        [clientId, from, user.id],
      )).rows[0].id as string;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new ConflictError('Historiken läses redan');
      throw e;
    }
  });
  const done = (async () => {
    let last = 0;
    try {
      const invoices = await ledger.supplierInvoiceHistory!(from, (n) => {
        if (n - last < 20) return;
        last = n;
        void withClients(db, [clientId], (tx) => tx.query('UPDATE history_imports SET progress = $2 WHERE id = $1', [id, n])).catch(() => {});
      });
      const vouchers = ledger.voucherHistory
        ? await ledger.voucherHistory(from, (n) => {
          const t = invoices.length + n;
          if (t - last < 20) return;
          last = t;
          void withClients(db, [clientId], (tx) => tx.query('UPDATE history_imports SET progress = $2 WHERE id = $1', [id, t])).catch(() => {});
        })
        : [];
      const summary = await applyHistory(db, user, clientId, invoices, vouchers);
      await withClients(db, [clientId], (tx) =>
        tx.query("UPDATE history_imports SET status = 'done', progress = $2, summary = $3, finished_at = now() WHERE id = $1", [id, invoices.length + vouchers.length, JSON.stringify(summary)]));
    } catch (e) {
      console.error(`${new Date().toISOString()} Historik från huvudboken misslyckades:`, e);
      await withClients(db, [clientId], (tx) =>
        tx.query("UPDATE history_imports SET status = 'failed', error = $2, finished_at = now() WHERE id = $1", [id, String((e as Error).message).slice(0, 500)]));
    }
  })();
  return { importId: id, done };
}

/** Sparar historiken, lägger upp leverantörerna och föreslår regler. Kan köras igen: inget dubbleras. */
export async function applyHistory(db: Db, user: User, clientId: string, invoices: HistoryInvoice[], vouchers: HistoryVoucher[] = []): Promise<HistorySummary> {
  return withClients(db, [clientId], async (tx) => {
    const supplierIds = new Map<string, string>();
    let withoutOrgnr = 0;
    for (const i of invoices) {
      const orgnr = i.supplierOrgnr ? normOrgnr(i.supplierOrgnr) : null;
      let supplierId = supplierIds.get(i.supplierNo) ?? null;
      if (!supplierId && orgnr && orgnrValid(orgnr)) {
        supplierId = (await tx.query(
          `INSERT INTO suppliers (client_id, orgnr, name, ledger_supplier_no) VALUES ($1,$2,$3,$4)
           ON CONFLICT (client_id, orgnr) DO UPDATE SET ledger_supplier_no = coalesce(suppliers.ledger_supplier_no, EXCLUDED.ledger_supplier_no)
           RETURNING id`,
          [clientId, orgnr, i.supplierName, i.supplierNo],
        )).rows[0].id as string;
        await tx.query('UPDATE invoices SET supplier_id = $2 WHERE client_id = $1 AND supplier_orgnr = $3 AND supplier_id IS NULL', [clientId, supplierId, orgnr]);
        supplierIds.set(i.supplierNo, supplierId);
      }
      if (!supplierId) withoutOrgnr++;
    }
    const learned = learn(invoices);
    const byNo = new Map(learned.map((l) => [l.supplierNo, l]));
    for (const i of invoices) {
      const l = byNo.get(i.supplierNo);
      await tx.query(
        `INSERT INTO ledger_history (client_id, source, external_id, supplier_id, supplier_orgnr, supplier_name, doc_date, currency, total_ore, vat_ore, account, vat_rate)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (client_id, source, external_id) DO UPDATE SET supplier_id = coalesce(EXCLUDED.supplier_id, ledger_history.supplier_id), account = EXCLUDED.account, vat_rate = EXCLUDED.vat_rate,
           total_ore = EXCLUDED.total_ore, vat_ore = EXCLUDED.vat_ore, imported_at = now()`,
        [clientId, SOURCE, i.externalId, supplierIds.get(i.supplierNo) ?? null, l?.supplierOrgnr ?? null, i.supplierName, i.date, i.currency,
          i.totalOre, i.vatOre, costAccount(i.rows), i.currency === 'SEK' ? vatRate(i.totalOre, i.vatOre) : null],
      );
    }
    let proposed = 0;
    let alreadyHadRule = 0;
    const notLearned: HistorySummary['notLearned'] = [];
    for (const l of learned) {
      const supplierId = supplierIds.get(l.supplierNo);
      if (!supplierId) { notLearned.push({ name: l.supplierName, invoices: l.invoices, why: 'Saknar svenskt org.nr i Fortnox' }); continue; }
      if (l.account == null || l.vatRate == null) { notLearned.push({ name: l.supplierName, invoices: l.invoices, why: l.why }); continue; }
      if ((await tx.query('SELECT 1 FROM rules WHERE supplier_id = $1', [supplierId])).rowCount) { alreadyHadRule++; continue; }
      const rule = (await tx.query('INSERT INTO rules (client_id, supplier_id) VALUES ($1,$2) RETURNING id', [clientId, supplierId])).rows[0].id;
      const v = (await tx.query(
        `INSERT INTO rule_versions (client_id, rule_id, version, account, vat_rate, limit_ore, mode, proposed_by, learned_from)
         VALUES ($1,$2,1,$3,$4,$5,'suggest',$6,$7) RETURNING id`,
        [clientId, rule, l.account, l.vatRate, limitFor(l.maxTotalOre), user.id, SOURCE],
      )).rows[0].id as string;
      await audit(tx, { clientId, actor: user.name, entity: 'rule_version', entityId: v, action: 'suggested_from_ledger_history', data: { supplierId, account: l.account, vatRate: l.vatRate, why: l.why } });
      proposed++;
    }
    // Verifikationerna: bara de som är en enkel kostnad sparas. De kopplas till en leverantör när den dyker upp.
    const groups = new Map<string, HistoryInvoice[]>();
    let costVouchers = 0;
    for (const v of vouchers) {
      const c = voucherCost(v);
      if (!c) continue;
      costVouchers++;
      const key = nameKey(v.description);
      await tx.query(
        `INSERT INTO ledger_history (client_id, source, external_id, kind, supplier_name, name_key, doc_date, currency, total_ore, vat_ore, account, vat_rate)
         VALUES ($1,$2,$3,'voucher',$4,$5,$6,'SEK',$7,$8,$9,$10)
         ON CONFLICT (client_id, source, external_id) DO UPDATE SET name_key = EXCLUDED.name_key, account = EXCLUDED.account, vat_rate = EXCLUDED.vat_rate,
           total_ore = EXCLUDED.total_ore, vat_ore = EXCLUDED.vat_ore, imported_at = now()`,
        [clientId, SOURCE, `V${v.externalId}`, v.description || '(utan text)', key, v.date, c.totalOre, c.vatOre, c.account, c.vatRate],
      );
      const asInv = key ? voucherAsInvoice(v, key) : null;
      if (asInv) groups.set(key!, [...(groups.get(key!) ?? []), asInv]);
    }
    const recurring = learn([...groups.values()].flat())
      .filter((l) => l.account != null && l.vatRate != null)
      .map((l) => ({ name: groups.get(l.supplierNo)!.at(-1)!.supplierName, account: l.account!, vatRate: l.vatRate!, count: l.matching }));
    // Leverantörer som redan finns i Bok kan få sin regel direkt.
    let proposedFromVouchers = 0;
    if (costVouchers) {
      const sups = (await tx.query('SELECT s.id, s.name FROM suppliers s WHERE NOT EXISTS (SELECT 1 FROM rules r WHERE r.supplier_id = s.id)')).rows;
      for (const s of sups) if (await linkVoucherHistory(tx, clientId, s, user)) proposedFromVouchers++;
    }
    const summary: HistorySummary = {
      invoices: invoices.length, suppliers: learned.length, proposed, alreadyHadRule, withoutOrgnr, notLearned: notLearned.slice(0, 50),
      vouchers: costVouchers, recurring: recurring.slice(0, 40), proposedFromVouchers,
    };
    await audit(tx, { clientId, actor: user.name, entity: 'client', entityId: clientId, action: 'ledger_history_imported', data: { ...summary, notLearned: notLearned.length, recurring: recurring.length } });
    return summary;
  });
}

/** Godkänner alla regler som föreslagits ur historiken och väntar, som automatiska. */
export async function approveLearnedRules(db: Db, user: User, clientId: string) {
  const pending = await withClients(db, [clientId], async (tx) => (await tx.query(
    'SELECT v.id FROM rule_versions v WHERE v.learned_from IS NOT NULL AND v.approved_at IS NULL',
  )).rows.map((r) => r.id as string));
  let approved = 0;
  const failed: string[] = [];
  for (const id of pending) {
    try {
      await approveRuleVersion(db, user, clientId, id, 'auto');
      approved++;
    } catch (e) {
      if (!(e instanceof NotAllowedError)) throw e;
      failed.push(e.message);
    }
  }
  return { approved, failed: failed.length, reasons: [...new Set(failed)].slice(0, 5) };
}

export async function historyStatus(db: Db, clientId: string) {
  return withClients(db, [clientId], async (tx) => {
    const last = (await tx.query(
      `SELECT id, status, to_char(from_date,'YYYY-MM-DD') AS from_date, progress, summary, error, started_at, finished_at
       FROM history_imports ORDER BY started_at DESC LIMIT 1`,
    )).rows[0] ?? null;
    const pending = (await tx.query('SELECT count(*)::int AS n FROM rule_versions WHERE learned_from IS NOT NULL AND approved_at IS NULL')).rows[0].n as number;
    const c = (await tx.query('SELECT auto_limit_ore, solo_mode FROM clients WHERE id = $1', [clientId])).rows[0];
    return { last, pendingLearned: pending, autoLimitOre: Number(c.auto_limit_ore), soloMode: c.solo_mode as boolean };
  });
}
