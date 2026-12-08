import { audit, withClients, type Db, type Tx } from '../db/pool.js';
import { learn, limitFor, nameKey, namesMatch } from '../domain/history.js';
import type { RuleMode } from '../domain/types.js';
import { normOrgnr, orgnrValid } from '../extraction/swedish.js';
import { NotAllowedError } from './invoices.js';

type User = { id: string; name: string };

export async function createSupplier(db: Db, user: User, clientId: string, s: { orgnr: string; name: string; bankgiro?: string }) {
  return withClients(db, [clientId], async (tx) => {
    const r = await tx.query(
      `INSERT INTO suppliers (client_id, orgnr, name, bankgiro, bank_details_verified_by, bank_details_verified_at)
       VALUES ($1,$2,$3,$4,$5, CASE WHEN $4::text IS NULL THEN NULL ELSE now() END) RETURNING id`,
      [clientId, s.orgnr, s.name, s.bankgiro ?? null, s.bankgiro ? user.id : null],
    );
    const id = r.rows[0].id as string;
    await tx.query('UPDATE invoices SET supplier_id = $2 WHERE client_id = $1 AND supplier_orgnr = $3 AND supplier_id IS NULL', [clientId, id, s.orgnr]);
    await audit(tx, { clientId, actor: user.name, entity: 'supplier', entityId: id, action: 'created', data: s });
    return id;
  });
}

/** Föreslår en ny version av leverantörens regel. Den börjar alltid utan godkännande. */
export async function proposeRuleVersion(db: Db, user: User, clientId: string, supplierId: string, v: { account: number; vatRate: number; limitOre?: number | null; mode: Exclude<RuleMode, 'auto'> }) {
  return withClients(db, [clientId], async (tx) => {
    const rule = await tx.query(
      `INSERT INTO rules (client_id, supplier_id) VALUES ($1,$2)
       ON CONFLICT (client_id, supplier_id) DO UPDATE SET supplier_id = EXCLUDED.supplier_id RETURNING id`,
      [clientId, supplierId],
    );
    const ruleId = rule.rows[0].id as string;
    const next = (await tx.query('SELECT coalesce(max(version), 0) + 1 AS n FROM rule_versions WHERE rule_id = $1', [ruleId])).rows[0].n;
    const r = await tx.query(
      `INSERT INTO rule_versions (client_id, rule_id, version, account, vat_rate, limit_ore, mode, proposed_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [clientId, ruleId, next, v.account, v.vatRate, v.limitOre ?? null, v.mode, user.id],
    );
    await audit(tx, { clientId, actor: user.name, entity: 'rule_version', entityId: r.rows[0].id, action: 'proposed', data: { ...v, version: next } });
    return { ruleVersionId: r.rows[0].id as string, version: Number(next) };
  });
}

/** Ensamläge: så många bokförda underlag med regelns konto krävs innan ägaren får godkänna sin egen regel. */
export const SOLO_MIN_HISTORY = 3;

/**
 * Bokförda underlag från leverantören där kostnaden hamnade på kontot. Det är beviset för att regeln stämmer.
 * Fakturor som bokförts i huvudboken innan Bok kopplades in (ledger_history) räknas också.
 */
export async function bookedWithAccount(tx: Tx, supplierId: string, account: number): Promise<number> {
  const r = await tx.query(
    `SELECT (SELECT count(DISTINCT i.id) FROM invoices i
             JOIN booking_intents b ON b.invoice_id = i.id AND b.state = 'booked'
             WHERE i.supplier_id = $1 AND jsonb_path_exists(b.payload, '$.**.lines[*] ? (@.account == $acct && @.debitOre > 0)', jsonb_build_object('acct', $2::int)))::int
          + (SELECT count(*) FROM ledger_history h WHERE h.supplier_id = $1 AND h.account = $2::int)::int AS n`,
    [supplierId, account],
  );
  return r.rows[0].n as number;
}

/**
 * Lärande: när samma leverantör har bokförts på samma konto SOLO_MIN_HISTORY gånger (den här
 * inräknad) och saknar regel, föreslås en. Förslaget gör inget automatiskt. Det måste godkännas
 * som vanligt, och gränsen sätts till det största belopp som hittills bokförts plus en fjärdedel.
 */
export async function suggestRuleFromHistory(tx: Tx, user: User, clientId: string, supplierId: string, account: number, vatRates: number[]) {
  if (vatRates.length !== 1) return null;
  if ((await tx.query('SELECT 1 FROM rules WHERE supplier_id = $1', [supplierId])).rowCount) return null;
  const booked = await bookedWithAccount(tx, supplierId, account);
  if (booked + 1 < SOLO_MIN_HISTORY) return null;
  const max = Number((await tx.query("SELECT max(abs(total_ore)) AS m FROM invoices WHERE supplier_id = $1 AND status IN ('booked','approved')", [supplierId])).rows[0]?.m ?? 0);
  const limitOre = Math.ceil((max * 1.25) / 10_000) * 10_000;
  const rule = (await tx.query('INSERT INTO rules (client_id, supplier_id) VALUES ($1,$2) RETURNING id', [clientId, supplierId])).rows[0].id;
  const v = (await tx.query(
    `INSERT INTO rule_versions (client_id, rule_id, version, account, vat_rate, limit_ore, mode, proposed_by) VALUES ($1,$2,1,$3,$4,$5,'suggest',$6) RETURNING id`,
    [clientId, rule, account, vatRates[0], limitOre || null, user.id],
  )).rows[0].id as string;
  await audit(tx, { clientId, actor: user.name, entity: 'rule_version', entityId: v, action: 'suggested_from_history', data: { supplierId, account, vatRate: vatRates[0], limitOre, booked: booked + 1 } });
  return v;
}

/**
 * Godkänner en version och sätter dess läge. Den som föreslog får inte godkänna,
 * utom i ensamläge: då får ägaren göra en regel automatisk om den har en beloppsgräns och
 * leverantören redan har SOLO_MIN_HISTORY bokförda underlag på samma konto.
 */
export async function approveRuleVersion(db: Db, user: User, clientId: string, ruleVersionId: string, mode: RuleMode) {
  return withClients(db, [clientId], async (tx) => {
    const cur = (await tx.query(
      `SELECT v.proposed_by, v.approved_by, v.account, v.limit_ore, r.supplier_id FROM rule_versions v JOIN rules r ON r.id = v.rule_id WHERE v.id = $1 FOR UPDATE OF v`,
      [ruleVersionId],
    )).rows[0];
    if (!cur) throw new Error('Regelversionen finns inte');
    if (cur.approved_by) throw new NotAllowedError('Versionen är redan godkänd. Föreslå en ny version för att ändra den.');
    let self = false;
    if (cur.proposed_by === user.id) {
      const solo = (await tx.query('SELECT solo_mode FROM clients WHERE id = $1', [clientId])).rows[0]?.solo_mode;
      if (!solo) throw new NotAllowedError('Du föreslog regeln. En kollega måste godkänna den.');
      if (mode !== 'auto') throw new NotAllowedError('I ensamläge godkänner man bara för automatik. Andra lägen behöver inget godkännande.');
      if (cur.limit_ore == null) throw new NotAllowedError('I ensamläge måste regeln ha en beloppsgräns för att bli automatisk.');
      const n = await bookedWithAccount(tx, cur.supplier_id, cur.account);
      if (n < SOLO_MIN_HISTORY) {
        throw new NotAllowedError(`I ensamläge krävs ${SOLO_MIN_HISTORY} bokförda underlag från leverantören på konto ${cur.account} innan regeln blir automatisk. Nu finns ${n}.`);
      }
      self = true;
    }
    await tx.query('UPDATE rule_versions SET approved_by = $2, approved_at = now(), mode = $3, self_approved = $4 WHERE id = $1', [ruleVersionId, user.id, mode, self]);
    await audit(tx, { clientId, actor: user.name, entity: 'rule_version', entityId: ruleVersionId, action: self ? 'self_approved' : 'approved', data: { mode } });
  });
}

/**
 * Lärande ur verifikationerna i huvudboken. De har ingen leverantör, bara en text som "Kortköp TELIA".
 * När texten hör till leverantören (namesMatch) och minst tre av dem, och nästan alla, ligger på samma
 * konto och moms, kopplas de till leverantören och en regel föreslås. Annars görs ingenting.
 * Returnerar regelversionens id eller null.
 */
export async function linkVoucherHistory(tx: Tx, clientId: string, supplier: { id: string; name: string }, proposedBy: { id: string; name: string }) {
  const sk = nameKey(supplier.name);
  if (!sk) return null;
  if ((await tx.query('SELECT 1 FROM rules WHERE supplier_id = $1', [supplier.id])).rowCount) return null;
  const keys = (await tx.query(
    "SELECT DISTINCT name_key FROM ledger_history WHERE client_id = $1 AND kind = 'voucher' AND supplier_id IS NULL AND name_key IS NOT NULL", [clientId],
  )).rows.map((r) => r.name_key as string).filter((k) => namesMatch(sk, k));
  if (!keys.length) return null;
  const rows = (await tx.query(
    `SELECT external_id, to_char(doc_date,'YYYY-MM-DD') AS d, total_ore, vat_ore, account, supplier_name FROM ledger_history
     WHERE client_id = $1 AND kind = 'voucher' AND supplier_id IS NULL AND name_key = ANY($2)`, [clientId, keys],
  )).rows;
  const [l] = learn(rows.map((r) => ({
    externalId: r.external_id, supplierNo: 'v', supplierOrgnr: null, supplierName: supplier.name, date: r.d, currency: 'SEK',
    totalOre: Number(r.total_ore), vatOre: Number(r.vat_ore), rows: [{ account: r.account, debitOre: Number(r.total_ore) - Number(r.vat_ore), creditOre: 0 }],
  })));
  if (!l || l.account == null || l.vatRate == null) return null;
  await tx.query(
    "UPDATE ledger_history SET supplier_id = $2 WHERE client_id = $1 AND kind = 'voucher' AND supplier_id IS NULL AND name_key = ANY($3)", [clientId, supplier.id, keys]);
  const rule = (await tx.query('INSERT INTO rules (client_id, supplier_id) VALUES ($1,$2) RETURNING id', [clientId, supplier.id])).rows[0].id;
  const v = (await tx.query(
    `INSERT INTO rule_versions (client_id, rule_id, version, account, vat_rate, limit_ore, mode, proposed_by, learned_from)
     VALUES ($1,$2,1,$3,$4,$5,'suggest',$6,'fortnox_voucher') RETURNING id`,
    [clientId, rule, l.account, l.vatRate, limitFor(l.maxTotalOre), proposedBy.id],
  )).rows[0].id as string;
  await audit(tx, { clientId, actor: proposedBy.name, entity: 'rule_version', entityId: v, action: 'suggested_from_ledger_vouchers',
    data: { supplierId: supplier.id, account: l.account, vatRate: l.vatRate, texts: keys, why: l.why } });
  return v;
}

/**
 * Ett underlag från en leverantör som saknar regel: finns verifikationer i historiken som hör till den?
 * Leverantören läggs då upp och får en föreslagen regel. Förslaget står i namnet på den som läste historiken.
 */
export async function ruleFromVoucherHistory(tx: Tx, clientId: string, orgnr: string | null, name: string | null) {
  const norm = orgnr ? normOrgnr(orgnr) : null;
  if (!orgnr || !name || !norm || !orgnrValid(norm)) return null;
  const by = (await tx.query(
    `SELECT u.id, u.name FROM history_imports h JOIN users u ON u.id = h.started_by
     WHERE h.client_id = $1 AND h.status = 'done' ORDER BY h.started_at DESC LIMIT 1`, [clientId],
  )).rows[0];
  if (!by) return null;
  if (!(await tx.query("SELECT 1 FROM ledger_history WHERE client_id = $1 AND kind = 'voucher' AND supplier_id IS NULL LIMIT 1", [clientId])).rowCount) return null;
  const existing = (await tx.query('SELECT id FROM suppliers WHERE client_id = $1 AND orgnr = $2', [clientId, orgnr])).rows[0];
  // Leverantören läggs bara upp om något faktiskt lärdes. Savepoint, så att inget blir kvar annars.
  await tx.query('SAVEPOINT voucher_rule');
  const id = existing?.id ?? (await tx.query('INSERT INTO suppliers (client_id, orgnr, name) VALUES ($1,$2,$3) RETURNING id', [clientId, orgnr, name])).rows[0].id;
  const v = await linkVoucherHistory(tx, clientId, { id, name }, by);
  await tx.query(v ? 'RELEASE SAVEPOINT voucher_rule' : 'ROLLBACK TO SAVEPOINT voucher_rule');
  return v ? { supplierId: id as string, ruleVersionId: v } : null;
}
