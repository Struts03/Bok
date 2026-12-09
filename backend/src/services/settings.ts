/** Bolagets inställningar: kvitton, bank, automatik och ensamläge. Varje ändring loggas med före och efter. */
import { z } from 'zod';
import { audit, withClients, type Db } from '../db/pool.js';

export const SettingsSchema = z.object({
  receipt_series: z.string().regex(/^[A-Z]{1,2}$/, 'Verifikationsserien är en eller två versaler').optional(),
  company_card_account: z.number().int().min(1000).max(2999).optional(),
  own_money_account: z.number().int().min(1000).max(2999).optional(),
  receipt_paid_with_default: z.enum(['company_card', 'own_money']).optional(),
  solo_mode: z.boolean().optional(),
  auto_limit_ore: z.number().int().min(0).max(100_000_000).optional(),
  bank_account: z.number().int().min(1000).max(1999).optional(),
  missing_receipt_days: z.number().int().min(0).max(60).optional(),
  vat_period: z.enum(['month', 'quarter', 'year']).optional(),
  write_approval: z.boolean().optional(),
}).strict();
export type Settings = z.infer<typeof SettingsSchema>;

/** Kolumnerna som får ändras. Namnen kommer härifrån, aldrig från anropet. */
const COLUMNS = ['receipt_series', 'company_card_account', 'own_money_account', 'receipt_paid_with_default', 'solo_mode', 'auto_limit_ore', 'bank_account', 'missing_receipt_days', 'vat_period', 'write_approval'] as const;

export async function readSettings(db: Db, clientId: string) {
  return withClients(db, [clientId], async (tx) => {
    const r = (await tx.query(`SELECT ${COLUMNS.join(', ')} FROM clients WHERE id = $1`, [clientId])).rows[0];
    return { ...r, auto_limit_ore: Number(r.auto_limit_ore) };
  });
}

export async function updateSettings(db: Db, user: { name: string }, clientId: string, b: Settings) {
  const cols = COLUMNS.filter((c) => b[c] !== undefined);
  if (!cols.length) return;
  await withClients(db, [clientId], async (tx) => {
    const before = (await tx.query(`SELECT ${cols.join(', ')} FROM clients WHERE id = $1`, [clientId])).rows[0];
    const set = cols.map((c, i) => `${c} = $${i + 2}`).join(', ');
    await tx.query(`UPDATE clients SET ${set} WHERE id = $1`, [clientId, ...cols.map((c) => b[c])]);
    await audit(tx, { clientId, actor: user.name, entity: 'client', entityId: clientId, action: 'settings_changed', data: { before, after: Object.fromEntries(cols.map((c) => [c, b[c]])) } });
  });
}
