/** Utfallsrapporten per bolag, och markering av automatiska bokningar som blev fel. */
import { audit, withClients, type Db } from '../db/pool.js';
import { advise, summarize, weekly, type BankCounts, type DocCounts, type OutcomeRow } from '../domain/report.js';
import { NotAllowedError } from './invoices.js';

export const WEEKS = 8;

export async function outcomeReport(db: Db, clientId: string, opts: { days: number; now?: Date }) {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - opts.days * 86_400_000);
  const weeksSince = new Date(now.getTime() - WEEKS * 7 * 86_400_000);
  return withClients(db, [clientId], async (tx) => {
    const raw = (await tx.query(
      `SELECT i.id, i.created_at, i.status, i.total_ore, i.supplier_id, i.supplier_name,
              p.outcome, coalesce(p.reasons, '{}') AS reasons, (p.lines->0->>'account')::int AS proposed_account, v.mode AS rule_mode,
              CASE WHEN bi.id IS NULL THEN NULL ELSE bi.approved_by IS NOT NULL END AS approved_by_human,
              EXISTS (SELECT 1 FROM audit_events a WHERE a.entity = 'rule_signal' AND a.action = 'account_overridden' AND a.data->>'proposalId' = p.id::text) AS account_changed,
              EXISTS (SELECT 1 FROM auto_errors e WHERE e.invoice_id = i.id) AS auto_error
       FROM invoices i
       LEFT JOIN LATERAL (SELECT * FROM proposals WHERE invoice_id = i.id ORDER BY created_at DESC LIMIT 1) p ON true
       LEFT JOIN rule_versions v ON v.id = p.rule_version_id
       LEFT JOIN LATERAL (SELECT * FROM booking_intents WHERE invoice_id = i.id AND state <> 'failed' ORDER BY created_at DESC LIMIT 1) bi ON true
       WHERE i.created_at >= $1 AND i.status <> 'duplicate'`,
      [weeksSince < since ? weeksSince : since],
    )).rows;
    const all: OutcomeRow[] = raw.map((r) => ({
      id: r.id, createdAt: new Date(r.created_at).toISOString(), status: r.status, totalOre: Number(r.total_ore),
      supplierId: r.supplier_id, supplierName: r.supplier_name, outcome: r.outcome, reasons: r.reasons,
      proposedAccount: r.proposed_account, ruleMode: r.rule_mode, approvedByHuman: r.approved_by_human,
      accountChanged: r.account_changed, autoError: r.auto_error,
    }));
    const rows = all.filter((r) => new Date(r.createdAt) >= since);

    const docRows = (await tx.query(
      `SELECT d.channel, d.extraction_status, EXISTS (SELECT 1 FROM invoices i WHERE i.document_id = d.id) AS has_invoice
       FROM documents d WHERE d.received_at >= $1`, [since],
    )).rows;
    const docs: DocCounts = { total: docRows.length, byChannel: {}, readWithoutHelp: 0, needsHuman: 0 };
    for (const d of docRows) {
      docs.byChannel[d.channel] = (docs.byChannel[d.channel] ?? 0) + 1;
      if (d.has_invoice) docs.readWithoutHelp++;
      if (d.extraction_status === 'needs_human') docs.needsHuman++;
    }

    const bankRows = (await tx.query('SELECT status, decided_by IS NOT NULL AS human FROM bank_transactions WHERE created_at >= $1', [since])).rows;
    const bank: BankCounts = { total: bankRows.length, auto: 0, human: 0, customer: 0, open: 0 };
    for (const b of bankRows) {
      if (b.human) bank.human++;
      else if (['matched', 'planned', 'booked'].includes(b.status)) bank.auto++;
      else if (b.status === 'awaiting_customer') bank.customer++;
      else bank.open++;
    }

    const client = (await tx.query('SELECT auto_limit_ore FROM clients WHERE id = $1', [clientId])).rows[0];
    const summary = summarize(rows);
    return {
      days: opts.days,
      summary,
      weeks: weekly(all, WEEKS, now),
      documents: docs,
      bank,
      autoLimitOre: Number(client.auto_limit_ore),
      advice: advise(summary, rows, { autoLimitOre: Number(client.auto_limit_ore), days: opts.days }),
      errors: (await tx.query(
        `SELECT e.invoice_id, e.kind, e.note, e.created_at, u.name AS reported_by, i.supplier_name, i.total_ore
         FROM auto_errors e JOIN users u ON u.id = e.reported_by JOIN invoices i ON i.id = e.invoice_id
         WHERE e.created_at >= $1 ORDER BY e.created_at DESC`, [since],
      )).rows.map((e) => ({ ...e, total_ore: Number(e.total_ore) })),
    };
  });
}

export const ERROR_KINDS = ['account', 'amount', 'vat', 'date', 'supplier', 'not_accounting', 'duplicate', 'other'] as const;

/**
 * En automatisk bokning var fel. Rättelsen görs i Fortnox. Här sparas felet, och leverantörens
 * regel sätts på förslag igen så att samma sak inte bokas automatiskt en gång till.
 */
export async function reportAutoError(db: Db, user: { id: string; name: string }, clientId: string, invoiceId: string, b: { kind: (typeof ERROR_KINDS)[number]; note?: string }) {
  return withClients(db, [clientId], async (tx) => {
    const inv = (await tx.query('SELECT id, supplier_id, status FROM invoices WHERE id = $1 FOR UPDATE', [invoiceId])).rows[0];
    if (!inv) throw new NotAllowedError('Fakturan finns inte');
    const intent = (await tx.query("SELECT id, approved_by FROM booking_intents WHERE invoice_id = $1 AND state <> 'failed' ORDER BY created_at DESC LIMIT 1", [invoiceId])).rows[0];
    if (!intent || intent.approved_by) throw new NotAllowedError('Bara en automatisk bokning kan markeras som fel. En godkänd bokning rättas i Fortnox.');
    if ((await tx.query('SELECT 1 FROM auto_errors WHERE invoice_id = $1', [invoiceId])).rowCount) throw new NotAllowedError('Bokningen är redan markerad som fel');

    // Leverantörens regel tillbaka till förslag: en ny version med samma konto, moms och gräns.
    let ruleVersionId: string | null = null;
    if (inv.supplier_id) {
      const v = (await tx.query(
        `SELECT v.* FROM rule_versions v JOIN rules r ON r.id = v.rule_id WHERE r.supplier_id = $1 ORDER BY v.version DESC LIMIT 1`, [inv.supplier_id],
      )).rows[0];
      if (v?.mode === 'auto') {
        const r = await tx.query(
          `INSERT INTO rule_versions (client_id, rule_id, version, account, vat_rate, limit_ore, mode, proposed_by)
           VALUES ($1,$2,$3,$4,$5,$6,'suggest',$7) RETURNING id`,
          [clientId, v.rule_id, v.version + 1, v.account, v.vat_rate, v.limit_ore, user.id],
        );
        ruleVersionId = r.rows[0].id;
        await audit(tx, { clientId, actor: user.name, entity: 'rule_version', entityId: ruleVersionId!, action: 'set_to_suggest_after_error', data: { invoiceId, from: v.version } });
      }
    }
    await tx.query(
      'INSERT INTO auto_errors (client_id, invoice_id, intent_id, kind, note, reported_by, rule_version_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [clientId, invoiceId, intent.id, b.kind, b.note?.trim() || null, user.id, ruleVersionId],
    );
    await audit(tx, { clientId, actor: user.name, entity: 'invoice', entityId: invoiceId, action: 'auto_booking_wrong', data: { kind: b.kind, note: b.note ?? null } });
    return { rulePaused: !!ruleVersionId };
  });
}
