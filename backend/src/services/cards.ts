/**
 * Bolagets kort. Bankkortet är clients.company_card_account och dras från företagskontot.
 * Här läggs fler kort till, framför allt kreditkort: köpen krediteras kortets skuldkonto
 * (t.ex. 2890), kortets kontoutdrag läses in för sig, och när kortfakturan betalas från
 * företagskontot flyttas skulden till banken.
 */
import { z } from 'zod';
import { audit, withClients, type Db, type Tx } from '../db/pool.js';
import type { PaidWith } from '../domain/types.js';
import { ConflictError, NotAllowedError } from './invoices.js';

export const CardSchema = z.object({
  name: z.string().trim().min(1, 'Ge kortet ett namn').max(60),
  last4: z.string().regex(/^\d{4}$/, 'Fyra siffror').optional(),
  kind: z.enum(['debit', 'credit']),
  account: z.number().int().min(1000).max(2999),
  paymentPattern: z.string().trim().min(3, 'Minst tre tecken').max(60).optional(),
}).strict().superRefine((c, ctx) => {
  if (c.kind === 'credit' && c.account < 2000) ctx.addIssue({ code: 'custom', path: ['account'], message: 'Ett kreditkort bokförs på ett skuldkonto (2000–2999), t.ex. 2890' });
  if (c.kind === 'debit' && c.paymentPattern) ctx.addIssue({ code: 'custom', path: ['paymentPattern'], message: 'Ett bankkort har ingen kortfaktura' });
});
export type CardInput = z.infer<typeof CardSchema>;

export const CardUpdateSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  paymentPattern: z.string().trim().min(3).max(60).nullable().optional(),
  active: z.boolean().optional(),
  /** Gör kortet till standard för kvitton. */
  makeDefault: z.boolean().optional(),
}).strict();

export interface Card {
  id: string; name: string; last4: string | null; kind: 'debit' | 'credit'; account: number;
  payment_pattern: string | null; active: boolean; is_default: boolean;
}

export async function listCards(db: Db, clientId: string) {
  return withClients(db, [clientId], async (tx) => {
    const c = (await tx.query('SELECT company_card_account, bank_account, default_card_id FROM clients WHERE id = $1', [clientId])).rows[0];
    const cards = (await tx.query(
      `SELECT k.id, k.name, k.last4, k.kind, k.account, k.payment_pattern, k.active, k.id = $1 AS is_default,
              (SELECT count(*)::int FROM invoices i WHERE i.card_id = k.id) AS receipts,
              (SELECT count(*)::int FROM bank_transactions b WHERE b.card_id = k.id) AS statement_rows,
              (SELECT count(*)::int FROM bank_transactions b WHERE b.card_id = k.id AND b.status IN ('unmatched','awaiting_customer','awaiting_review')) AS open_rows
       FROM cards k ORDER BY k.active DESC, k.created_at`, [c.default_card_id],
    )).rows;
    return {
      /** Bankkortet: alltid med, standard om inget annat kort är valt. */
      bankCard: { account: c.company_card_account as number, onBank: c.company_card_account === c.bank_account, is_default: c.default_card_id == null },
      cards,
    };
  });
}

export async function createCard(db: Db, user: { name: string }, clientId: string, c: CardInput) {
  return withClients(db, [clientId], async (tx) => {
    const n = (await tx.query('SELECT count(*)::int AS n FROM cards WHERE active')).rows[0].n as number;
    if (n >= 20) throw new NotAllowedError('Högst 20 aktiva kort per bolag');
    const id = (await tx.query(
      `INSERT INTO cards (client_id, name, last4, kind, account, payment_pattern, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [clientId, c.name, c.last4 ?? null, c.kind, c.account, c.paymentPattern ?? null, user.name],
    )).rows[0].id as string;
    await audit(tx, { clientId, actor: user.name, entity: 'card', entityId: id, action: 'created', data: c });
    return { id };
  });
}

export async function updateCard(db: Db, user: { name: string }, clientId: string, id: string, u: z.infer<typeof CardUpdateSchema>) {
  return withClients(db, [clientId], async (tx) => {
    const before = (await tx.query('SELECT * FROM cards WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!before) throw new NotAllowedError('Kortet finns inte');
    if (u.paymentPattern && before.kind !== 'credit') throw new NotAllowedError('Ett bankkort har ingen kortfaktura');
    if (u.makeDefault && (u.active === false || !before.active)) throw new NotAllowedError('Ett inaktivt kort kan inte vara standard');
    await tx.query(
      `UPDATE cards SET name = coalesce($2, name), payment_pattern = CASE WHEN $3 THEN $4 ELSE payment_pattern END, active = coalesce($5, active) WHERE id = $1`,
      [id, u.name ?? null, u.paymentPattern !== undefined, u.paymentPattern ?? null, u.active ?? null],
    );
    if (u.makeDefault) await tx.query('UPDATE clients SET default_card_id = $2 WHERE id = $1', [clientId, id]);
    // Ett kort som inte används längre kan inte vara standard: bankkortet tar över.
    if (u.active === false) await tx.query('UPDATE clients SET default_card_id = NULL WHERE id = $1 AND default_card_id = $2', [clientId, id]);
    await audit(tx, { clientId, actor: user.name, entity: 'card', entityId: id, action: 'updated', data: { before: { name: before.name, payment_pattern: before.payment_pattern, active: before.active }, after: u } });
  });
}

/** Bankkortet blir standard igen. */
export async function useBankCardAsDefault(db: Db, user: { name: string }, clientId: string) {
  return withClients(db, [clientId], async (tx) => {
    await tx.query('UPDATE clients SET default_card_id = NULL WHERE id = $1', [clientId]);
    await audit(tx, { clientId, actor: user.name, entity: 'client', entityId: clientId, action: 'default_card', data: { cardId: null } });
  });
}

/** Ett aktivt kort i bolaget, eller fel. Null betyder bankkortet. */
export async function assertCard(tx: Tx, cardId: string | null | undefined, opts: { credit?: boolean } = {}) {
  if (!cardId) return null;
  const k = (await tx.query('SELECT id, kind, account, name FROM cards WHERE id = $1 AND active', [cardId])).rows[0];
  if (!k) throw new NotAllowedError('Kortet finns inte eller används inte längre');
  if (opts.credit && k.kind !== 'credit') throw new ConflictError('Kontoutdrag läses in för kreditkort. Ett bankkort syns på företagskontots utdrag.');
  return k as { id: string; kind: 'debit' | 'credit'; account: number; name: string };
}

/** Kontot som krediteras för ett kvitto: kortets konto, bankkortets eller utläggskontot. */
export async function receiptCreditAccount(tx: Tx, client: { company_card_account: number; own_money_account: number }, paidWith: PaidWith | null | undefined, cardId: string | null | undefined) {
  if (paidWith === 'own_money') return client.own_money_account;
  if (cardId) {
    const k = (await tx.query('SELECT account FROM cards WHERE id = $1', [cardId])).rows[0];
    if (k) return k.account as number;
  }
  return client.company_card_account;
}

export const cardLabel = (k: { name?: string; last4?: string | null }) => (k.last4 ? `${k.name} ····${k.last4}` : k.name);
