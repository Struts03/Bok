import { audit, withClients, type Db } from '../db/pool.js';
import type { RuleMode } from '../domain/types.js';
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

/** Godkänner en version och sätter dess läge. Den som föreslog får inte godkänna. */
export async function approveRuleVersion(db: Db, user: User, clientId: string, ruleVersionId: string, mode: RuleMode) {
  return withClients(db, [clientId], async (tx) => {
    const cur = (await tx.query('SELECT proposed_by, approved_by FROM rule_versions WHERE id = $1 FOR UPDATE', [ruleVersionId])).rows[0];
    if (!cur) throw new Error('Regelversionen finns inte');
    if (cur.proposed_by === user.id) throw new NotAllowedError('Du föreslog regeln. En kollega måste godkänna den.');
    if (cur.approved_by) throw new NotAllowedError('Versionen är redan godkänd. Föreslå en ny version för att ändra den.');
    await tx.query('UPDATE rule_versions SET approved_by = $2, approved_at = now(), mode = $3 WHERE id = $1', [ruleVersionId, user.id, mode]);
    await audit(tx, { clientId, actor: user.name, entity: 'rule_version', entityId: ruleVersionId, action: 'approved', data: { mode } });
  });
}
