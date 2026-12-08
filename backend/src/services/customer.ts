/**
 * Kundens sida: frågor från byrån, svar och inbjudningar.
 * Kunden når bara det här och uppladdning, aldrig konteringar eller regler.
 */
import { audit, withClients, type Db, type Tx } from '../db/pool.js';
import { hashPassword, newSessionToken, tokenHash } from '../auth/passwords.js';
import type { Check } from '../domain/types.js';
import { ConflictError, NotAllowedError } from './invoices.js';

type Actor = { id: string; name: string };

export const INVITE_DAYS = 7;

/** Text till kunden när beslutet är "fråga kunden". Skriven för en företagare, inte en konsult. */
export function questionForChecks(checks: Check[]): string {
  const codes = new Set(checks.filter((c) => c.level === 'fail').map((c) => c.code));
  const parts: string[] = [];
  if (codes.has('MISSING_INVOICE_FIELDS')) {
    const missing = checks.find((c) => c.code === 'MISSING_INVOICE_FIELDS')?.message.replace(/^Saknar\s*/i, '');
    parts.push(`Underlaget saknar uppgifter som måste finnas på en faktura${missing ? ` (${missing})` : ''}. Kan du be säljaren om en komplett faktura och ladda upp den här?`);
  }
  if (codes.has('EXTRACTION_UNCERTAIN_PHOTO')) {
    parts.push('Bilden är svår att läsa. Kan du fota den igen i bra ljus, eller ladda upp PDF:en om du har den?');
  }
  return parts.join(' ') || 'Vi behöver veta mer om det här underlaget. Vad gäller köpet?';
}

/** Skapar frågan om det inte redan finns en obesvarad för fakturan. Körs i beslutets transaktion. */
export async function ensureQuestion(tx: Tx, clientId: string, invoiceId: string, documentId: string, text: string, actor: string) {
  const open = await tx.query('SELECT 1 FROM questions WHERE invoice_id = $1 AND answered_at IS NULL', [invoiceId]);
  if (open.rowCount) return null;
  const r = await tx.query(
    'INSERT INTO questions (client_id, invoice_id, document_id, text, asked_by) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [clientId, invoiceId, documentId, text, actor],
  );
  await audit(tx, { clientId, actor, entity: 'question', entityId: r.rows[0].id, action: 'asked', data: { invoiceId, text } });
  return r.rows[0].id as string;
}

/**
 * Konsulten frågar kunden. En faktura som väntar på granskning flyttas till "väntar på kund";
 * en blockerad faktura förblir blockerad, frågan löser inte blockeringen.
 */
export async function askCustomer(db: Db, user: Actor, clientId: string, q: { invoiceId?: string; documentId?: string; text: string; expectedVersion?: number }) {
  if (!q.invoiceId && !q.documentId) throw new NotAllowedError('Frågan måste gälla en faktura eller ett underlag');
  return withClients(db, [clientId], async (tx) => {
    let documentId = q.documentId ?? null;
    if (q.invoiceId) {
      const inv = (await tx.query('SELECT document_id, status, version FROM invoices WHERE id = $1 FOR UPDATE', [q.invoiceId])).rows[0];
      if (!inv) throw new NotAllowedError('Fakturan finns inte');
      if (q.expectedVersion !== undefined && inv.version !== q.expectedVersion) throw new ConflictError('Fakturan har ändrats av någon annan. Ladda om.');
      if (!['awaiting_review', 'awaiting_customer', 'blocked', 'extracted'].includes(inv.status)) throw new ConflictError('Fakturan är redan avgjord');
      documentId = inv.document_id;
      await tx.query(
        `UPDATE invoices SET status = CASE WHEN status = 'blocked' THEN status ELSE 'awaiting_customer' END, version = version + 1 WHERE id = $1`,
        [q.invoiceId],
      );
    } else {
      const d = (await tx.query('SELECT 1 FROM documents WHERE id = $1', [documentId])).rowCount;
      if (!d) throw new NotAllowedError('Underlaget finns inte');
    }
    try {
      const r = await tx.query(
        'INSERT INTO questions (client_id, invoice_id, document_id, text, asked_by, asked_by_user) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [clientId, q.invoiceId ?? null, documentId, q.text, user.name, user.id],
      );
      await audit(tx, { clientId, actor: user.name, entity: 'question', entityId: r.rows[0].id, action: 'asked', data: { invoiceId: q.invoiceId, documentId, text: q.text } });
      return { questionId: r.rows[0].id as string };
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new ConflictError('Det finns redan en obesvarad fråga om det här');
      throw e;
    }
  });
}

/** Kunden svarar med text, en ny fil eller båda. Fakturan går tillbaka till konsulten. */
export async function answerQuestion(db: Db, user: Actor, clientId: string, questionId: string, a: { text?: string; documentId?: string }) {
  const text = a.text?.trim() || null;
  if (!text && !a.documentId) throw new NotAllowedError('Skriv ett svar eller bifoga en fil');
  return withClients(db, [clientId], async (tx) => {
    if (a.documentId && !(await tx.query('SELECT 1 FROM documents WHERE id = $1', [a.documentId])).rowCount) throw new NotAllowedError('Filen finns inte');
    const r = await tx.query(
      `UPDATE questions SET answer = $2, answer_document_id = $3, answered_by = $4, answered_at = now()
       WHERE id = $1 AND answered_at IS NULL RETURNING invoice_id, bank_transaction_id`,
      [questionId, text, a.documentId ?? null, user.id],
    );
    if (!r.rows[0]) throw new ConflictError('Frågan är redan besvarad');
    const invoiceId = r.rows[0].invoice_id as string | null;
    if (invoiceId) {
      await tx.query(`UPDATE invoices SET status = 'awaiting_review', version = version + 1 WHERE id = $1 AND status = 'awaiting_customer'`, [invoiceId]);
    }
    // Saknat kvitto: med en fil väntar bankraden på att kvittot tolkas och matchas,
    // med bara text (t.ex. "privat köp") går den till konsulten.
    const bankTxId = r.rows[0].bank_transaction_id as string | null;
    if (bankTxId) {
      await tx.query(
        `UPDATE bank_transactions SET status = $2, note = coalesce($3, note), version = version + 1 WHERE id = $1 AND status = 'awaiting_customer'`,
        [bankTxId, a.documentId ? 'unmatched' : 'awaiting_review', text],
      );
    }
    await audit(tx, { clientId, actor: user.name, entity: 'question', entityId: questionId, action: 'answered', data: { invoiceId, bankTransactionId: bankTxId, text, documentId: a.documentId } });
    return { ok: true };
  });
}

/** Lägger upp en kundanvändare och ger en engångslänk för att välja lösenord. */
export async function inviteCustomer(db: Db, user: Actor, clientId: string, c: { name: string; email: string }) {
  const email = c.email.trim().toLowerCase();
  const token = newSessionToken();
  return withClients(db, [clientId], async (tx) => {
    const client = (await tx.query('SELECT firm_id FROM clients WHERE id = $1', [clientId])).rows[0];
    if (!client) throw new NotAllowedError('Klienten finns inte');
    if ((await tx.query('SELECT 1 FROM users WHERE lower(email) = $1', [email])).rowCount) throw new ConflictError('Det finns redan en användare med den e-postadressen');
    const u = (await tx.query('INSERT INTO users (firm_id, name, email) VALUES ($1,$2,$3) RETURNING id', [client.firm_id, c.name.trim(), email])).rows[0];
    await tx.query("INSERT INTO assignments (user_id, client_id, role) VALUES ($1,$2,'kund')", [u.id, clientId]);
    await tx.query(
      `INSERT INTO invites (token_hash, user_id, client_id, created_by, expires_at) VALUES ($1,$2,$3,$4, now() + interval '${INVITE_DAYS} days')`,
      [tokenHash(token), u.id, clientId, user.id],
    );
    await audit(tx, { clientId, actor: user.name, entity: 'user', entityId: u.id, action: 'customer_invited', data: { email } });
    return { userId: u.id as string, token };
  });
}

/** Ny länk till en kund som inte hunnit använda den förra. Gamla länkar slutar gälla. */
export async function reinviteCustomer(db: Db, user: Actor, clientId: string, userId: string) {
  const token = newSessionToken();
  return withClients(db, [clientId], async (tx) => {
    const ok = (await tx.query("SELECT 1 FROM assignments WHERE user_id = $1 AND client_id = $2 AND role = 'kund'", [userId, clientId])).rowCount;
    if (!ok) throw new NotAllowedError('Kunden finns inte');
    await tx.query('UPDATE invites SET expires_at = now() WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()', [userId]);
    await tx.query(
      `INSERT INTO invites (token_hash, user_id, client_id, created_by, expires_at) VALUES ($1,$2,$3,$4, now() + interval '${INVITE_DAYS} days')`,
      [tokenHash(token), userId, clientId, user.id],
    );
    await audit(tx, { clientId, actor: user.name, entity: 'user', entityId: userId, action: 'customer_reinvited' });
    return { token };
  });
}

export async function listCustomers(db: Db, clientId: string) {
  return (await db.query(
    `SELECT u.id, u.name, u.email, u.password_hash IS NOT NULL AS active,
            (SELECT max(expires_at) FROM invites i WHERE i.user_id = u.id AND i.used_at IS NULL) AS invite_expires_at
     FROM assignments a JOIN users u ON u.id = a.user_id
     WHERE a.client_id = $1 AND a.role = 'kund' AND u.disabled_at IS NULL ORDER BY u.name`,
    [clientId],
  )).rows;
}

export async function readInvite(db: Db, token: string) {
  const r = (await db.query(
    `SELECT i.user_id, i.client_id, u.name, u.email FROM invites i JOIN users u ON u.id = i.user_id
     WHERE i.token_hash = $1 AND i.used_at IS NULL AND i.expires_at > now() AND u.disabled_at IS NULL`,
    [tokenHash(token)],
  )).rows[0];
  if (!r) return null;
  // Klientnamnet ligger bakom RLS; länken ger rätt att läsa just den klientens namn.
  const clientName = await withClients(db, [r.client_id], async (tx) => (await tx.query('SELECT name FROM clients WHERE id = $1', [r.client_id])).rows[0]?.name);
  return { name: r.name as string, email: r.email as string, clientName: clientName as string };
}

/** Kunden väljer lösenord. Länken går bara att använda en gång. */
export async function acceptInvite(db: Db, token: string, password: string) {
  const hash = await hashPassword(password);
  const r = await db.query(
    `UPDATE invites SET used_at = now() WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id`,
    [tokenHash(token)],
  );
  const userId = r.rows[0]?.user_id as string | undefined;
  if (!userId) return null;
  await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, hash]);
  return userId;
}
