import { createHmac, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit, clientIdsForUser, customerClientIds, withClients, type Db } from '../db/pool.js';
import type { TokenCipher } from '../fortnox/crypto.js';
import type { FortnoxOAuth } from '../fortnox/oauth.js';
import { saveConnection } from '../fortnox/tokens.js';
import { LedgerRejected, LedgerUncertain, type LedgerPort } from '../ledger/port.js';
import { approve, ConflictError, confirmBankDetails, NotAllowedError, propose, registerDocument, registerInvoice, rejectInvoice } from '../services/invoices.js';
import { createSession, login, logout, readCookie, SESSION_COOKIE, SESSION_HOURS, sessionUser, tooManyFailures } from '../auth/sessions.js';
import { acceptInvite, answerQuestion, askCustomer, INVITE_DAYS, inviteCustomer, listCustomers, readInvite, reinviteCustomer } from '../services/customer.js';
import { registerWeb } from './web.js';
import { CardSchema, CardUpdateSchema, createCard, listCards, updateCard, useBankCardAsDefault } from '../services/cards.js';
import { readSettings, SettingsSchema, updateSettings } from '../services/settings.js';
import { inbox, inboundAddress, newInboundAddress, receiveEmail } from '../services/email.js';
import { ERROR_KINDS, outcomeReport, reportAutoError } from '../services/report.js';
import { approveBankRule, bankOverview, decideBankTransaction, importStatement, matchCandidates, pauseBankRule, proposeBankRule } from '../services/bank.js';
import { approveRuleVersion, bookedWithAccount, createSupplier, proposeRuleVersion, SOLO_MIN_HISTORY } from '../services/rules.js';
import { approveLearnedRules, historyStatus, startHistoryImport } from '../services/history.js';
import { computeVat, vatOverview, vatPeriodDetail } from '../services/vat.js';
import { openReceivables, receivables } from '../services/receivables.js';
import { ledgerPayables } from '../services/payables.js';
import { defaultK10Year, k10Report, saveK10Dividend } from '../services/k10.js';
import { calendarClient, calendarIcs, calendarStatus, createCalendarFeed, revokeCalendarFeed } from '../services/calendar.js';
import { closingStatus, startLedgerSync } from '../services/ledger-copy.js';
import { postYearEnd, saveYearEndDraft, yearEndStatus } from '../services/yearend.js';
import { annualReport, saveAnnualDraft } from '../services/annual.js';
import { ownerAdvice, saveOwnerInputs } from '../services/owner.js';
import { bookTaxEntries, ignoreTaxEntry, importTaxAccount, taxAccountStatus } from '../services/taxaccount.js';
import { monthOverview } from '../services/overview.js';
import { closeDryRun } from '../services/closedryrun.js';
import { monthsFor, todoFor } from '../services/todo.js';
import { onboardingStatus, previewFacit, saveFacit } from '../services/onboarding.js';
import { pendingWrites, releaseWrite, resolveWrite, writeCandidates } from '../services/writegate.js';
import { defaultClosePeriod, monthCloseStatus } from '../services/monthclose.js';
import { fortnoxInboxStatus, importFortnoxInbox } from '../services/fortnox-inbox.js';
import { discardPayroll, EmployeeInput, markAgiFiled, payrollState, PayrollInput, postPayroll, saveEmployee } from '../services/payroll.js';
import type { DocumentStore } from '../storage/documents.js';
import type { ExtractionWorker } from '../extraction/worker.js';

export interface AppDeps {
  db: Db;
  store: DocumentStore;
  ledgerFor: (clientId: string) => LedgerPort;
  oauth?: FortnoxOAuth;
  cipher?: TokenCipher;
  stateSecret: string;
  /** Tolkningen. Utan den tas underlag emot men tolkas inte. */
  extraction?: ExtractionWorker;
  /** UTVECKLING OCH TEST: tillåt användare via rubriken x-user-id. Aldrig i drift. */
  devAuth?: boolean;
  /** Sätt Secure på sessionskakan (kräver https). */
  secureCookies?: boolean;
  /** Underlag via e-post: domänen för bolagens adresser och hemligheten som mottagningstjänsten skickar. */
  inbound?: { domain: string; secret: string };
}

/** clientIds: klienter som konsult. customerIds: egna bolag som kund. Mängderna hålls isär. */
type User = { id: string; name: string; clientIds: string[]; customerIds: string[] };

const PaidWithSchema = z.enum(['company_card', 'own_money']);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const ore = z.number().int();
const FactsSchema = z.object({
  kind: z.enum(['invoice', 'credit_note', 'receipt']),
  supplierOrgnr: z.string().min(1), supplierName: z.string().min(1), invoiceNo: z.string(),
  creditForInvoiceNo: z.string().optional(), invoiceDate: date, dueDate: date.optional(), currency: z.string().length(3),
  netOre: ore, vatOre: ore, totalOre: ore, vatRates: z.array(z.number()),
  buyerOrgnr: z.string().optional(), bankgiro: z.string().optional(), ocr: z.string().optional(),
});
const SourceSchema = z.object({
  name: z.string(), value: z.string(), page: z.number().int().optional(),
  bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
  sourceText: z.string().optional(), method: z.string(), confidence: z.number().min(0).max(1),
});

/** Signerat state för OAuth, så att callbacken inte kan kopplas till fel klient. */
export function signState(secret: string, data: { c: string; u: string }) {
  const body = Buffer.from(JSON.stringify({ ...data, t: Date.now() })).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}
export function verifyState(secret: string, state: string): { c: string; u: string } | null {
  const [body, sig] = state.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const d = JSON.parse(Buffer.from(body, 'base64url').toString()) as { c: string; u: string; t: number };
  if (Date.now() - d.t > 15 * 60_000) return null;
  return d;
}

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function buildApp(deps: AppDeps) {
  const app = Fastify({ logger: false, bodyLimit: 25 * 1024 * 1024 });
  const { db } = deps;

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: 'Ogiltig begäran', details: err.issues });
    if (err instanceof ConflictError) return reply.code(409).send({ error: err.message });
    if (err instanceof NotAllowedError) return reply.code(422).send({ error: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: (err as Error).message });
    console.error(`${new Date().toISOString()} ${_req.method} ${_req.url.split('?')[0]}:`, err);
    return reply.code(500).send({ error: 'Internt fel' });
  });

  /**
   * Inloggad användare från sessionskakan. I utveckling och test går det också att ange
   * användaren i x-user-id (devAuth). Ändrande anrop med kaka kräver rubriken x-bok: 1,
   * som en annan webbplats inte kan skicka (skydd mot CSRF).
   */
  async function user(req: FastifyRequest, reply: FastifyReply): Promise<User | null> {
    let u: { id: string; name: string } | null = null;
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (token) {
      u = await sessionUser(db, token);
      if (u && !['GET', 'HEAD'].includes(req.method) && req.headers['x-bok'] !== '1') {
        reply.code(403).send({ error: 'Saknar rubriken x-bok' });
        return null;
      }
    } else if (deps.devAuth) {
      const id = req.headers['x-user-id'];
      if (typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)) u = (await db.query('SELECT id, name FROM users WHERE id = $1', [id])).rows[0] ?? null;
    }
    if (!u) {
      reply.code(401).send({ error: 'Inte inloggad' });
      return null;
    }
    return { id: u.id, name: u.name, clientIds: await clientIdsForUser(db, u.id), customerIds: await customerClientIds(db, u.id) };
  }
  function cookieFor(token: string) {
    return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}${deps.secureCookies ? '; Secure' : ''}`;
  }
  /** Kundens egna bolag. En konsult kommer inte åt kundvyn och tvärtom. */
  async function forCustomer(req: FastifyRequest, reply: FastifyReply): Promise<{ u: User; clientId: string } | null> {
    const u = await user(req, reply);
    if (!u) return null;
    const clientId = (req.params as { clientId: string }).clientId;
    if (!u.customerIds.includes(clientId)) {
      reply.code(403).send({ error: 'Ingen behörighet till bolaget' });
      return null;
    }
    return { u, clientId };
  }
  async function forClient(req: FastifyRequest, reply: FastifyReply): Promise<{ u: User; clientId: string } | null> {
    const u = await user(req, reply);
    if (!u) return null;
    const clientId = (req.params as { clientId: string }).clientId;
    if (!u.clientIds.includes(clientId)) {
      reply.code(403).send({ error: 'Ingen behörighet till klienten' });
      return null;
    }
    return { u, clientId };
  }

  app.get('/health', async () => ({ ok: true }));

  // Underlag via e-post: rått mejl (message/rfc822) från mottagningstjänsten, t.ex. deploy/email-worker.js.
  // Ingen inloggning. Tjänsten visar hemligheten, och mottagaren avgör bolaget.
  app.addContentTypeParser('message/rfc822', { parseAs: 'buffer', bodyLimit: 40 * 1024 * 1024 }, (_req, body, done) => done(null, body));
  app.post('/inbound/email', { bodyLimit: 40 * 1024 * 1024 }, async (req, reply) => {
    if (!deps.inbound) return reply.code(404).send({ error: 'E-post är inte påslagen' });
    const given = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer /, ''));
    const want = Buffer.from(deps.inbound.secret);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return reply.code(401).send({ error: 'Fel hemlighet' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) return reply.code(415).send({ error: 'Skicka mejlet som message/rfc822' });
    const to = String(req.headers['x-bok-to'] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const r = await receiveEmail(db, deps.store, req.body, { to, domain: deps.inbound.domain });
    if (r.status === 'unknown_recipient') return reply.code(404).send({ error: 'Okänd adress' });
    return r;
  });
  registerWeb(app);

  app.post('/auth/login', async (req, reply) => {
    const b = z.object({ email: z.string().email().max(200), password: z.string().min(1).max(200) }).parse(req.body);
    if (tooManyFailures(b.email.trim().toLowerCase())) return reply.code(429).send({ error: 'För många försök. Vänta en kvart.' });
    const r = await login(db, b.email, b.password);
    if (!r) return reply.code(401).send({ error: 'Fel e-post eller lösenord' });
    return reply.header('set-cookie', cookieFor(r.token)).send({ user: r.user });
  });

  app.post('/auth/logout', async (req, reply) => {
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (token) await logout(db, token);
    return reply.header('set-cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`).send({ ok: true });
  });

  // Vem är inloggad, och vilka klienter hen har.
  app.get('/me', async (req, reply) => {
    const u = await user(req, reply);
    if (!u) return;
    const clients = await withClients(db, u.clientIds, async (tx) => (await tx.query(
      `SELECT c.id, c.name, c.orgnr,
              (SELECT count(*) FROM invoices i WHERE i.client_id = c.id AND i.status IN ('awaiting_review','blocked','awaiting_customer'))::int AS open_invoices,
              (SELECT count(*) FROM documents d WHERE d.client_id = c.id AND d.extraction_status IN ('needs_human','failed'))::int AS open_documents,
              (SELECT count(*) FROM bank_transactions b WHERE b.client_id = c.id AND b.status = 'awaiting_review')::int AS open_bank,
              EXISTS (SELECT 1 FROM ledger_connections l WHERE l.client_id = c.id) AS ledger_connected
       FROM clients c ORDER BY c.name`)).rows);
    const customerOf = u.customerIds.length
      ? await withClients(db, u.customerIds, async (tx) => (await tx.query('SELECT id, name, orgnr FROM clients ORDER BY name')).rows)
      : [];
    return { user: { id: u.id, name: u.name }, clients, customerOf };
  });

  // Inbjudan: kunden öppnar länken och väljer lösenord.
  app.get('/auth/invite/:token', async (req, reply) => {
    const r = await readInvite(db, (req.params as { token: string }).token);
    return r ?? reply.code(404).send({ error: 'Länken är använd eller har gått ut. Be byrån om en ny.' });
  });
  app.post('/auth/invite/:token', async (req, reply) => {
    const b = z.object({ password: z.string().min(10, 'Lösenordet måste ha minst 10 tecken').max(200) }).parse(req.body);
    const userId = await acceptInvite(db, (req.params as { token: string }).token, b.password);
    if (!userId) return reply.code(404).send({ error: 'Länken är använd eller har gått ut. Be byrån om en ny.' });
    return reply.header('set-cookie', cookieFor(await createSession(db, userId))).send({ ok: true });
  });

  /* ---------- Kundens sida ---------- */

  // Allt kunden ser: frågor från byrån, det senast inskickade och månadens läge.
  app.get('/kund/:clientId', async (req, reply) => {
    const a = await forCustomer(req, reply);
    if (!a) return;
    return withClients(db, [a.clientId], async (tx) => {
      const { inbound_token: token, ...client } = (await tx.query('SELECT c.id, c.name, c.orgnr, c.receipt_paid_with_default, c.inbound_token, f.name AS firm_name FROM clients c JOIN firms f ON f.id = c.firm_id WHERE c.id = $1', [a.clientId])).rows[0];
      client.inbound_address = inboundAddress(token, deps.inbound?.domain);
      // Korten kunden kan välja när ett kvitto skickas in. Bankkortet finns alltid.
      client.cards = (await tx.query('SELECT id, name, last4, kind FROM cards WHERE active ORDER BY created_at')).rows;
      client.default_card_id = (await tx.query('SELECT default_card_id FROM clients WHERE id = $1', [a.clientId])).rows[0].default_card_id;
      const questions = (await tx.query(`
        SELECT q.id, q.text, q.asked_by, q.created_at, q.answer, q.answered_at, q.document_id, q.answer_document_id,
               d.filename, i.supplier_name, i.invoice_no, i.total_ore, i.currency, to_char(i.invoice_date,'YYYY-MM-DD') AS invoice_date,
               ad.filename AS answer_filename,
               to_char(b.booking_date,'YYYY-MM-DD') AS bank_date, b.amount_ore AS bank_amount_ore, b.text AS bank_text, b.card_id AS bank_card_id
        FROM questions q
        LEFT JOIN bank_transactions b ON b.id = q.bank_transaction_id
        LEFT JOIN documents d ON d.id = q.document_id
        LEFT JOIN invoices i ON i.id = q.invoice_id
        LEFT JOIN documents ad ON ad.id = q.answer_document_id
        WHERE q.answered_at IS NULL OR q.answered_at > now() - interval '14 days'
        ORDER BY q.answered_at IS NULL DESC, q.created_at DESC LIMIT 50`)).rows;
      const documents = (await tx.query(`
        SELECT d.id, d.filename, d.mime, d.channel, d.doc_type, d.received_at, d.extraction_status,
               i.status AS invoice_status, i.supplier_name, i.total_ore, i.currency,
               EXISTS (SELECT 1 FROM questions q WHERE q.document_id = d.id AND q.answered_at IS NULL) AS has_question
        FROM documents d LEFT JOIN invoices i ON i.document_id = d.id
        ORDER BY d.received_at DESC LIMIT 30`)).rows;
      const month = (await tx.query(`
        SELECT (SELECT count(*) FROM documents WHERE received_at >= date_trunc('month', now()))::int AS documents,
               (SELECT count(*) FROM invoices i JOIN documents d ON d.id = i.document_id
                WHERE i.status = 'booked' AND d.received_at >= date_trunc('month', now()))::int AS booked`)).rows[0];
      const num = (x: { total_ore: unknown; bank_amount_ore?: unknown }) => ({
        ...x, total_ore: x.total_ore == null ? null : Number(x.total_ore),
        ...(x.bank_amount_ore != null ? { bank_amount_ore: Number(x.bank_amount_ore) } : {}),
      });
      return { client, questions: questions.map(num), documents: documents.map(num), month };
    });
  });

  // Kunden laddar upp eller fotar. Svaret kommer direkt; tolkningen sker strax efter.
  app.post('/kund/:clientId/documents', async (req, reply) => {
    const a = await forCustomer(req, reply);
    if (!a) return;
    const b = z.object({
      filename: z.string().min(1).max(255), mime: z.string().regex(/^(application\/pdf|image\/(jpeg|png|heic|heif|webp))$/, 'Bara PDF eller bild'),
      channel: z.enum(['upload', 'photo']), contentBase64: z.string().min(1), paidWith: PaidWithSchema.optional(), cardId: z.string().uuid().nullable().optional(),
    }).parse(req.body);
    const r = await registerDocument(db, deps.store, a.clientId, { ...b, bytes: Buffer.from(b.contentBase64, 'base64') }, a.u.name);
    if (!r.duplicate && deps.extraction) {
      deps.extraction.process(r.documentId, a.clientId).catch((e) => app.log.error(e));
    }
    return reply.code(r.duplicate ? 200 : 201).send(r);
  });

  app.get('/kund/:clientId/documents/:documentId/file', async (req, reply) => {
    const a = await forCustomer(req, reply);
    if (!a) return;
    const { documentId } = req.params as { documentId: string };
    const d = await withClients(db, [a.clientId], async (tx) => (await tx.query('SELECT storage_key, mime, filename FROM documents WHERE id = $1', [documentId])).rows[0]);
    if (!d) return reply.code(404).send({ error: 'Filen finns inte' });
    return reply.header('content-type', d.mime).header('content-disposition', `inline; filename="${encodeURIComponent(d.filename)}"`).send(await deps.store.get(d.storage_key));
  });

  app.post('/kund/:clientId/questions/:id/answer', async (req, reply) => {
    const a = await forCustomer(req, reply);
    if (!a) return;
    const b = z.object({ text: z.string().max(2000).optional(), documentId: z.string().uuid().optional() }).parse(req.body);
    return answerQuestion(db, a.u, a.clientId, (req.params as { id: string }).id, b);
  });

  /* ---------- Byråns sida av kundkontakten ---------- */

  app.post('/clients/:clientId/questions', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({
      invoiceId: z.string().uuid().optional(), documentId: z.string().uuid().optional(),
      text: z.string().trim().min(3).max(2000), expectedVersion: z.number().int().optional(),
    }).parse(req.body);
    return reply.code(201).send(await askCustomer(db, a.u, a.clientId, b));
  });

  app.get('/clients/:clientId/customers', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return { items: await listCustomers(db, a.clientId), inviteDays: INVITE_DAYS };
  });

  app.post('/clients/:clientId/customers', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ name: z.string().trim().min(1).max(200), email: z.string().trim().email().max(200) }).parse(req.body);
    const r = await inviteCustomer(db, a.u, a.clientId, b);
    return reply.code(201).send({ userId: r.userId, invitePath: `/#/inbjudan/${r.token}`, inviteDays: INVITE_DAYS });
  });

  app.post('/clients/:clientId/customers/:userId/invite', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const r = await reinviteCustomer(db, a.u, a.clientId, (req.params as { userId: string }).userId);
    return { invitePath: `/#/inbjudan/${r.token}`, inviteDays: INVITE_DAYS };
  });

  // Läget de senaste 30 dagarna: hur mycket som gick automatiskt.
  app.get('/overview', async (req, reply) => {
    const u = await user(req, reply);
    if (!u) return;
    return withClients(db, u.clientIds, async (tx) => {
      const r = (await tx.query(`
        SELECT count(*)::int AS invoices,
               count(*) FILTER (WHERE status = 'booked')::int AS booked,
               count(*) FILTER (WHERE status IN ('awaiting_review','blocked','awaiting_customer'))::int AS open,
               count(*) FILTER (WHERE status = 'blocked')::int AS blocked,
               coalesce(sum(abs(total_ore)) FILTER (WHERE status = 'booked'), 0)::bigint AS booked_ore
        FROM invoices WHERE created_at > now() - interval '30 days'`)).rows[0];
      const auto = (await tx.query(`
        SELECT count(DISTINCT p.invoice_id)::int AS n FROM proposals p
        WHERE p.outcome = 'auto' AND p.created_at > now() - interval '30 days'`)).rows[0].n;
      const docs = (await tx.query(`SELECT count(*)::int AS n FROM documents WHERE received_at > now() - interval '30 days'`)).rows[0].n;
      return { ...r, booked_ore: Number(r.booked_ore), auto, documents: docs };
    });
  });

  // Konsultens kö över alla klienter användaren har behörighet till.
  app.get('/queue', async (req, reply) => {
    const u = await user(req, reply);
    if (!u) return;
    return withClients(db, u.clientIds, async (tx) => {
      const r = await tx.query(`
        SELECT i.id, i.client_id, c.name AS client_name, i.kind, i.supplier_name, i.invoice_no,
               to_char(i.invoice_date,'YYYY-MM-DD') AS invoice_date, i.total_ore, i.currency, i.status, i.version,
               p.id AS proposal_id, p.outcome, p.reasons, b.state AS booking_state, b.last_error,
               q.answered_at AS question_answered_at, q.answer AS question_answer
        FROM invoices i
        JOIN clients c ON c.id = i.client_id
        LEFT JOIN LATERAL (SELECT * FROM proposals WHERE invoice_id = i.id ORDER BY created_at DESC LIMIT 1) p ON true
        LEFT JOIN LATERAL (SELECT * FROM booking_intents WHERE invoice_id = i.id ORDER BY created_at DESC LIMIT 1) b ON true
        LEFT JOIN LATERAL (SELECT * FROM questions WHERE invoice_id = i.id ORDER BY created_at DESC LIMIT 1) q ON true
        WHERE i.status IN ('awaiting_review','blocked','awaiting_customer') OR b.state IN ('needs_human','failed')
        ORDER BY CASE i.status WHEN 'blocked' THEN 0 ELSE 1 END, i.invoice_date`);
      // Underlag som tolkningen inte klarade säkert. De har ingen faktura än.
      const d = await tx.query(`
        SELECT d.id, d.client_id, c.name AS client_name, d.filename, d.doc_type, d.extraction_status, d.extraction_note, d.received_at,
               q.answered_at AS question_answered_at, q.answer AS question_answer, q.id AS question_id
        FROM documents d JOIN clients c ON c.id = d.client_id
        LEFT JOIN LATERAL (SELECT * FROM questions WHERE document_id = d.id AND invoice_id IS NULL ORDER BY created_at DESC LIMIT 1) q ON true
        WHERE d.extraction_status IN ('needs_human','failed')
        ORDER BY d.received_at`);
      return { items: r.rows.map((x) => ({ ...x, total_ore: Number(x.total_ore) })), documents: d.rows, writes: await pendingWrites(tx) };
    });
  });

  // Allt om en faktura: utlästa fält med källa, förslag, bokningar och logg (spårvyn).
  app.get('/clients/:clientId/invoices/:id', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const { id } = req.params as { id: string };
    return withClients(db, [a.clientId], async (tx) => {
      const inv = (await tx.query("SELECT *, to_char(invoice_date,'YYYY-MM-DD') AS invoice_date, to_char(due_date,'YYYY-MM-DD') AS due_date FROM invoices WHERE id = $1", [id])).rows[0];
      if (!inv) return reply.code(404).send({ error: 'Fakturan finns inte' });
      // En transaktion kan bara köra en fråga åt gången, så frågorna körs i följd.
      const doc = await tx.query('SELECT id, filename, mime, sha256, channel, received_at, page_sizes FROM documents WHERE id = $1', [inv.document_id]);
      const fields = await tx.query('SELECT name, value, page, bbox, source_text, method, confidence FROM extracted_fields WHERE invoice_id = $1 ORDER BY id', [id]);
      const proposals = await tx.query('SELECT p.*, v.version AS rule_version, v.mode AS rule_mode FROM proposals p LEFT JOIN rule_versions v ON v.id = p.rule_version_id WHERE p.invoice_id = $1 ORDER BY p.created_at', [id]);
      const intents = await tx.query('SELECT id, marker, state, ledger_ref, last_error, approved_by, send_attempts, created_at, state_changed_at FROM booking_intents WHERE invoice_id = $1 ORDER BY created_at', [id]);
      const events = await tx.query("SELECT actor, entity, action, data, at FROM audit_events WHERE entity_id = $1 OR data->>'invoiceId' = $1 ORDER BY id", [id]);
      const questions = await tx.query(`SELECT q.id, q.text, q.asked_by, q.created_at, q.answer, q.answered_at, q.answer_document_id, u.name AS answered_by_name
        FROM questions q LEFT JOIN users u ON u.id = q.answered_by WHERE q.invoice_id = $1 ORDER BY q.created_at`, [id]);
      const autoError = (await tx.query('SELECT e.kind, e.note, e.created_at, u.name AS reported_by FROM auto_errors e JOIN users u ON u.id = e.reported_by WHERE e.invoice_id = $1', [id])).rows[0] ?? null;
      return { invoice: inv, document: doc.rows[0], fields: fields.rows, proposals: proposals.rows, bookings: intents.rows, log: events.rows, questions: questions.rows, autoError };
    });
  });

  app.post('/clients/:clientId/documents', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({
      filename: z.string().min(1).max(255), mime: z.string().min(3), channel: z.enum(['email', 'upload', 'photo', 'peppol']),
      contentBase64: z.string().min(1), paidWith: PaidWithSchema.optional(), cardId: z.string().uuid().nullable().optional(),
    }).parse(req.body);
    const r = await registerDocument(db, deps.store, a.clientId, { ...b, bytes: Buffer.from(b.contentBase64, 'base64') }, a.u.name);
    // ?extract=now tolkar direkt i stället för att vänta på workern (för uppladdning i gränssnittet).
    const now = (req.query as { extract?: string }).extract === 'now';
    const extraction = now && deps.extraction && !r.duplicate ? await deps.extraction.process(r.documentId, a.clientId) : undefined;
    return reply.code(r.duplicate ? 200 : 201).send({ ...r, extraction });
  });

  // Tolka om ett underlag, t.ex. efter att LLM-steget slagits på.
  app.post('/clients/:clientId/documents/:documentId/extract', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    if (!deps.extraction) return reply.code(503).send({ error: 'Tolkningen är inte igång' });
    const { documentId } = req.params as { documentId: string };
    const r = await deps.extraction.process(documentId, a.clientId, { force: true });
    if (r.status === 'skipped') return reply.code(409).send({ error: 'Dokumentet är redan tolkat eller tolkas just nu' });
    return r;
  });

  app.get('/clients/:clientId/documents/:documentId', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const { documentId } = req.params as { documentId: string };
    const d = await withClients(db, [a.clientId], async (tx) => (await tx.query(
      `SELECT d.id, d.filename, d.mime, d.sha256, d.channel, d.doc_type, d.received_at, d.extraction_status, d.extraction_attempts,
              d.extraction_note, d.extraction, d.page_sizes, (SELECT id FROM invoices i WHERE i.document_id = d.id LIMIT 1) AS invoice_id
       FROM documents d WHERE d.id = $1`, [documentId])).rows[0]);
    if (!d) return reply.code(404).send({ error: 'Dokumentet finns inte' });
    const questions = await withClients(db, [a.clientId], async (tx) => (await tx.query(
      `SELECT q.id, q.text, q.asked_by, q.created_at, q.answer, q.answered_at, q.answer_document_id, u.name AS answered_by_name
       FROM questions q LEFT JOIN users u ON u.id = q.answered_by WHERE q.document_id = $1 AND q.invoice_id IS NULL ORDER BY q.created_at`, [documentId])).rows);
    return { ...d, questions };
  });

  // Originalfilen, för att visa var ett fält stod.
  app.get('/clients/:clientId/documents/:documentId/file', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const { documentId } = req.params as { documentId: string };
    const d = await withClients(db, [a.clientId], async (tx) => (await tx.query('SELECT storage_key, mime, filename FROM documents WHERE id = $1', [documentId])).rows[0]);
    if (!d) return reply.code(404).send({ error: 'Dokumentet finns inte' });
    return reply.header('content-type', d.mime).header('content-disposition', `inline; filename="${encodeURIComponent(d.filename)}"`).send(await deps.store.get(d.storage_key));
  });

  // Tar emot det tolkningen läst ut och kör beslutet. Tolkningstjänsten kopplas in här.
  app.post('/clients/:clientId/documents/:documentId/invoice', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const { documentId } = req.params as { documentId: string };
    const b = z.object({ facts: FactsSchema, sources: z.array(SourceSchema) }).parse(req.body);
    const channel = await withClients(db, [a.clientId], async (tx) => (await tx.query('SELECT channel FROM documents WHERE id = $1', [documentId])).rows[0]?.channel);
    if (!channel) return reply.code(404).send({ error: 'Dokumentet finns inte' });
    const reg = await registerInvoice(db, a.clientId, documentId, { ...b.facts, channel, fields: [] }, b.sources, a.u.name);
    if (reg.duplicate) return reply.code(200).send({ invoiceId: reg.invoiceId, duplicate: true });
    const p = await propose(db, deps.ledgerFor(a.clientId), a.clientId, reg.invoiceId, 'regelmotor');
    return reply.code(201).send({ invoiceId: reg.invoiceId, proposalId: p.proposalId, outcome: p.decision.outcome, reasons: p.decision.reasons, checks: p.decision.checks });
  });

  app.post('/clients/:clientId/proposals/:id/approve', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ expectedVersion: z.number().int(), account: z.number().int().min(1000).max(8999).optional(), paidWith: PaidWithSchema.optional(), cardId: z.string().uuid().nullable().optional() }).parse(req.body);
    return approve(db, a.u, a.clientId, (req.params as { id: string }).id, b);
  });

  // Bolagets inställningar för kvitton, automatik och ensamläge.
  /* ---------- Banken ---------- */

  // Låst period behövs för bankbokningar. Är Fortnox inte kopplat än stoppar Fortnox själv en bokning i låst period.
  const receivablesFor = (clientId: string) => openReceivables(db, deps.ledgerFor(clientId), clientId);
  const lockedOrNull = async (clientId: string) => {
    try {
      return await deps.ledgerFor(clientId).lockedThrough();
    } catch {
      return null;
    }
  };

  app.get('/clients/:clientId/bank', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const { filter, source } = z.object({
      filter: z.enum(['open', 'all']).default('open'),
      source: z.union([z.literal('all'), z.literal('bank'), z.string().uuid()]).default('all'),
    }).parse(req.query);
    return bankOverview(db, a.clientId, filter, source);
  });

  app.post('/clients/:clientId/bank/import', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ filename: z.string().min(1).max(255), contentBase64: z.string().min(1), cardId: z.string().uuid().optional() }).parse(req.body);
    const bytes = Buffer.from(b.contentBase64, 'base64');
    if (bytes.length > 10 * 1024 * 1024) throw new NotAllowedError('Kontoutdraget är större än 10 MB');
    return reply.code(201).send(await importStatement(db, a.u, a.clientId, { filename: b.filename, bytes }, { lockedThrough: await lockedOrNull(a.clientId), cardId: b.cardId, receivables: b.cardId ? [] : await receivablesFor(a.clientId), payables: b.cardId ? null : await ledgerPayables(deps.ledgerFor(a.clientId)) }));
  });

  app.get('/clients/:clientId/bank/:id/candidates', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return matchCandidates(db, a.clientId, (req.params as { id: string }).id, await receivablesFor(a.clientId), await ledgerPayables(deps.ledgerFor(a.clientId)));
  });

  app.post('/clients/:clientId/bank/:id/decide', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ expectedVersion: z.number().int() }).and(z.discriminatedUnion('action', [
      z.object({ action: z.literal('book'), account: z.number().int().min(1000).max(8999), vatRate: z.union([z.literal(0), z.literal(6), z.literal(12), z.literal(25)]), note: z.string().max(500).optional() }),
      z.object({ action: z.literal('match'), invoiceId: z.string().uuid() }),
      z.object({ action: z.literal('customer_payment'), invoiceNumber: z.string().min(1).max(30) }),
      z.object({ action: z.literal('ledger_payment'), givenNumber: z.string().regex(/^\d{1,12}$/) }),
      z.object({ action: z.literal('ignore'), note: z.string().trim().min(3, 'Skriv varför raden inte ska bokföras').max(500) }),
    ])).parse(req.body);
    const { expectedVersion, ...d } = b;
    return decideBankTransaction(db, a.u, a.clientId, (req.params as { id: string }).id, expectedVersion, d, { lockedThrough: await lockedOrNull(a.clientId), receivables: d.action === 'customer_payment' ? await receivablesFor(a.clientId) : [], payables: d.action === 'ledger_payment' ? await ledgerPayables(deps.ledgerFor(a.clientId)) : null });
  });

  app.post('/clients/:clientId/bank-rules', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({
      pattern: z.string().min(3).max(60), direction: z.enum(['in', 'out']), account: z.number().int().min(1000).max(8999),
      vatRate: z.union([z.literal(0), z.literal(6), z.literal(12), z.literal(25)]),
    }).parse(req.body);
    return reply.code(201).send(await proposeBankRule(db, a.u, a.clientId, b));
  });

  app.post('/clients/:clientId/bank-rules/:id/approve', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    await approveBankRule(db, a.u, a.clientId, (req.params as { id: string }).id);
    return { ok: true };
  });

  app.post('/clients/:clientId/bank-rules/:id/pause', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    await pauseBankRule(db, a.u, a.clientId, (req.params as { id: string }).id);
    return { ok: true };
  });

  // Utfallet: hur ofta förslagen stämde, vad som gick automatiskt och vad som blev fel.
  app.get('/clients/:clientId/report', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const { days } = z.object({ days: z.coerce.number().int().refine((d) => [7, 30, 90].includes(d), 'days är 7, 30 eller 90').default(30) }).parse(req.query);
    return outcomeReport(db, a.clientId, { days });
  });
  app.post('/clients/:clientId/invoices/:id/auto-error', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ kind: z.enum(ERROR_KINDS), note: z.string().max(500).optional() }).parse(req.body);
    return reportAutoError(db, a.u, a.clientId, (req.params as { id: string }).id, b);
  });

  app.get('/clients/:clientId/inbox', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return inbox(db, a.clientId, deps.inbound?.domain);
  });
  app.post('/clients/:clientId/inbox/new-address', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return newInboundAddress(db, a.u, a.clientId, deps.inbound?.domain);
  });

  app.get('/clients/:clientId/settings', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return readSettings(db, a.clientId);
  });
  app.patch('/clients/:clientId/settings', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = SettingsSchema.parse(req.body);
    if (!Object.keys(b).length) return reply.code(400).send({ error: 'Inget att ändra' });
    await updateSettings(db, a.u, a.clientId, b);
    return readSettings(db, a.clientId);
  });

  /* ---------- Kort ---------- */

  app.get('/clients/:clientId/cards', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return listCards(db, a.clientId);
  });
  app.post('/clients/:clientId/cards', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return reply.code(201).send(await createCard(db, a.u, a.clientId, CardSchema.parse(req.body)));
  });
  app.patch('/clients/:clientId/cards/:id', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    await updateCard(db, a.u, a.clientId, (req.params as { id: string }).id, CardUpdateSchema.parse(req.body));
    return listCards(db, a.clientId);
  });
  app.post('/clients/:clientId/cards/bank-card-default', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    await useBankCardAsDefault(db, a.u, a.clientId);
    return listCards(db, a.clientId);
  });

  app.post('/clients/:clientId/suppliers', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ orgnr: z.string().min(1), name: z.string().min(1), bankgiro: z.string().optional() }).parse(req.body);
    return reply.code(201).send({ supplierId: await createSupplier(db, a.u, a.clientId, b) });
  });

  app.post('/clients/:clientId/suppliers/:id/confirm-bank-details', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ bankgiro: z.string().min(1), invoiceId: z.string().uuid().optional() }).parse(req.body);
    await confirmBankDetails(db, a.u, a.clientId, (req.params as { id: string }).id, b.bankgiro);
    if (!b.invoiceId) return { ok: true };
    const p = await propose(db, deps.ledgerFor(a.clientId), a.clientId, b.invoiceId, 'regelmotor');
    return { ok: true, outcome: p.decision.outcome, reasons: p.decision.reasons };
  });

  app.post('/clients/:clientId/suppliers/:id/rule-versions', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({
      account: z.number().int().min(1000).max(8999), vatRate: z.number().min(0).max(25),
      limitOre: z.number().int().positive().nullable().optional(), mode: z.enum(['shadow', 'suggest', 'paused']),
    }).parse(req.body);
    return reply.code(201).send(await proposeRuleVersion(db, a.u, a.clientId, (req.params as { id: string }).id, b));
  });

  app.post('/clients/:clientId/rule-versions/:id/approve', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ mode: z.enum(['shadow', 'suggest', 'auto', 'paused']) }).parse(req.body);
    await approveRuleVersion(db, a.u, a.clientId, (req.params as { id: string }).id, b.mode);
    return { ok: true };
  });

  app.post('/clients/:clientId/invoices/:id/reject', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ expectedVersion: z.number().int(), reason: z.string().min(1).max(500) }).parse(req.body);
    await rejectInvoice(db, a.u, a.clientId, (req.params as { id: string }).id, b);
    return { ok: true };
  });

  // Kör beslutet igen, t.ex. efter att en regel eller leverantör lagts till.
  app.post('/clients/:clientId/invoices/:id/redecide', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const { id } = req.params as { id: string };
    const status = await withClients(db, [a.clientId], async (tx) => (await tx.query('SELECT status FROM invoices WHERE id = $1', [id])).rows[0]?.status);
    if (!status) return reply.code(404).send({ error: 'Fakturan finns inte' });
    if (!['awaiting_review', 'awaiting_customer', 'blocked', 'extracted'].includes(status)) return reply.code(409).send({ error: `Fakturan är redan ${status}` });
    const p = await propose(db, deps.ledgerFor(a.clientId), a.clientId, id, a.u.name);
    return { proposalId: p.proposalId, outcome: p.decision.outcome, reasons: p.decision.reasons };
  });

  // Underlag för en klient, senaste först.
  app.get('/clients/:clientId/documents', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return withClients(db, [a.clientId], async (tx) => ({ items: (await tx.query(
      `SELECT d.id, d.filename, d.mime, d.channel, d.doc_type, d.received_at, d.extraction_status, d.extraction_note,
              i.id AS invoice_id, i.status AS invoice_status, i.supplier_name, i.invoice_no, i.total_ore
       FROM documents d LEFT JOIN invoices i ON i.document_id = d.id
       ORDER BY d.received_at DESC LIMIT 200`)).rows.map((x) => ({ ...x, total_ore: x.total_ore == null ? null : Number(x.total_ore) })) }));
  });

  // Historiken i huvudboken: läs hur leverantörerna bokförts och föreslå regler.
  app.get('/clients/:clientId/history', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return historyStatus(db, a.clientId);
  });

  app.post('/clients/:clientId/history/import', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const connected = await withClients(db, [a.clientId], async (tx) => (await tx.query('SELECT 1 FROM ledger_connections WHERE client_id = $1', [a.clientId])).rowCount);
    if (!connected && !deps.devAuth) throw new NotAllowedError('Koppla Fortnox först');
    const { importId } = await startHistoryImport(db, deps.ledgerFor(a.clientId), a.u, a.clientId);
    return reply.code(202).send({ importId });
  });

  app.post('/clients/:clientId/history/approve', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return approveLearnedRules(db, a.u, a.clientId);
  });

  // Moms: perioder och deadlines, kontrollista per period, och rutorna räknade ur huvudboken.
  const periodStart = (req: { params: unknown }) => {
    const { start } = req.params as { start: string };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) throw new NotAllowedError('Ogiltigt datum');
    return start;
  };
  app.get('/clients/:clientId/vat', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return vatOverview(db, a.clientId);
  });
  app.get('/clients/:clientId/vat/:start', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return vatPeriodDetail(db, deps.ledgerFor(a.clientId), a.clientId, periodStart(req));
  });
  app.post('/clients/:clientId/vat/:start/compute', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return computeVat(db, deps.ledgerFor(a.clientId), a.u, a.clientId, periodStart(req));
  });

  // Kundfakturor från huvudboken: obetalda, förfallna och betaltider. ?fresh=1 läser om direkt.
  app.get('/clients/:clientId/customer-invoices', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return receivables(db, deps.ledgerFor(a.clientId), a.clientId, { fresh: (req.query as { fresh?: string }).fresh === '1' });
  });

  // Avstämning på Boks kopia av huvudboken, och hämtning av kopian.
  // Stängning av en månad: vad som är kontrollerat, på vilka data, och vad som återstår. Läser bara.
  app.get('/clients/:clientId/close/:period', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const { period } = req.params as { period: string };
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) return reply.code(400).send({ error: 'Perioden anges som ÅÅÅÅ-MM' });
    return monthCloseStatus(db, a.clientId, period);
  });
  // Skrivspärren: godkänn, kontrollera eller släng skrivningar till Fortnox.
  app.post('/clients/:clientId/writes/:intentId/release', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return releaseWrite(db, a.u, a.clientId, (req.params as { intentId: string }).intentId);
  });
  app.post('/clients/:clientId/writes/:intentId/resolve', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ action: z.enum(['ours', 'resend', 'discard']), number: z.string().max(40).optional(), note: z.string().max(500).optional() }).parse(req.body);
    return resolveWrite(db, deps.ledgerFor(a.clientId), a.u, a.clientId, (req.params as { intentId: string }).intentId, b);
  });
  app.get('/clients/:clientId/writes/:intentId/candidates', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return { payments: await writeCandidates(db, deps.ledgerFor(a.clientId), a.clientId, (req.params as { intentId: string }).intentId) };
  });
  // Att göra för ett bolag, och månaderna i år.
  app.get('/clients/:clientId/todo', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return todoFor(db, a.clientId);
  });
  app.get('/clients/:clientId/months', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return monthsFor(db, a.clientId);
  });
  // Kom igång: stegen till att Bok har allt, och balansräkningen per förra bokslutet som facit.
  app.get('/clients/:clientId/onboarding', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return onboardingStatus(db, a.clientId);
  });
  app.post('/clients/:clientId/opening-facit/preview', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ filename: z.string().min(1).max(255), contentBase64: z.string().min(1), asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
    const bytes = Buffer.from(b.contentBase64, 'base64');
    if (bytes.length > 10 * 1024 * 1024) throw new NotAllowedError('Filen är större än 10 MB');
    return previewFacit(db, a.clientId, { filename: b.filename, bytes, asOf: b.asOf });
  });
  app.post('/clients/:clientId/opening-facit', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), filename: z.string().min(1).max(255), source: z.enum(['sie', 'text']),
      accounts: z.array(z.object({ account: z.number().int().min(1000).max(2999), name: z.string().max(200), ore: z.number().int() })).min(1).max(2000) }).parse(req.body);
    return saveFacit(db, a.u, a.clientId, b);
  });
  // Facitkörning: ett kontoutdrag för en redan bokförd månad jämförs med Fortnox. Skriver ingenting.
  app.post('/clients/:clientId/close-dry-run', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), filename: z.string().min(1).max(255), contentBase64: z.string().min(1) }).parse(req.body);
    const bytes = Buffer.from(b.contentBase64, 'base64');
    if (bytes.length > 10 * 1024 * 1024) throw new NotAllowedError('Kontoutdraget är större än 10 MB');
    const r = await closeDryRun(db, a.clientId, b.period, bytes);
    if (!r) return reply.code(404).send({ error: 'Bolaget finns inte' });
    return r;
  });
  // Senast avslutade månaden för varje bolag, till Att göra.
  app.get('/close-summary', async (req, reply) => {
    const u = await user(req, reply);
    if (!u) return;
    const period = defaultClosePeriod(new Date().toISOString().slice(0, 10));
    const out = [];
    for (const clientId of u.clientIds) {
      const r = await monthCloseStatus(db, clientId, period);
      out.push({ clientId, period: r.period, label: r.label, ready: r.ready, blocking: r.blocking, toExplain: r.toExplain,
        findings: r.findings.filter((f) => f.level === 'block' || f.level === 'explain') });
    }
    return { period, clients: out };
  });
  app.get('/clients/:clientId/closing', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return closingStatus(db, deps.ledgerFor(a.clientId), a.clientId);
  });
  app.post('/clients/:clientId/ledger/sync', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const { syncId } = await startLedgerSync(db, deps.ledgerFor(a.clientId), a.u.name, a.clientId);
    return reply.code(202).send({ syncId });
  });

  // Bokslutet: förslag, utkast och bokföring i Fortnox.
  app.get('/clients/:clientId/year-end', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return yearEndStatus(db, a.clientId, (req.query as { year?: string }).year || undefined);
  });
  app.put('/clients/:clientId/year-end/:yearId', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    await saveYearEndDraft(db, a.u.name, a.clientId, (req.params as { yearId: string }).yearId, req.body);
    return yearEndStatus(db, a.clientId, (req.params as { yearId: string }).yearId);
  });
  app.post('/clients/:clientId/year-end/:yearId/post', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const ledger = deps.ledgerFor(a.clientId);
    const r = await postYearEnd(db, ledger, a.u.name, a.clientId, (req.params as { yearId: string }).yearId);
    // Läs in de nya verifikationerna, så att avstämningen och bokslutet visar läget i Fortnox.
    if (r.status === 'done') startLedgerSync(db, ledger, a.u.name, a.clientId).then((x) => x.done).catch(() => {});
    return r;
  });

  // Årsredovisning och underlag till INK2.
  app.get('/clients/:clientId/annual-report', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return annualReport(db, a.clientId, (req.query as { year?: string }).year || undefined);
  });
  app.put('/clients/:clientId/annual-report/:yearId', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const { yearId } = req.params as { yearId: string };
    await saveAnnualDraft(db, a.u.name, a.clientId, yearId, req.body);
    return annualReport(db, a.clientId, yearId);
  });

  // Lön eller utdelning (3:12).
  app.get('/clients/:clientId/owner', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return ownerAdvice(db, a.clientId);
  });
  // K10 för ett inkomstår.
  app.get('/clients/:clientId/k10', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const q = z.object({ year: z.coerce.number().int().min(2000).max(2100).optional() }).parse(req.query);
    return k10Report(db, a.clientId, q.year ?? defaultK10Year(new Date().toISOString().slice(0, 10)));
  });
  app.put('/clients/:clientId/k10/:year', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const year = z.coerce.number().int().min(2000).max(2100).parse((req.params as { year: string }).year);
    const b = z.object({ dividendOre: z.number().int().min(0).max(100_000_000_000).nullable() }).parse(req.body);
    await saveK10Dividend(db, a.clientId, year, b.dividendOre, a.u.name);
    return k10Report(db, a.clientId, year);
  });
  app.put('/clients/:clientId/owner', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    await saveOwnerInputs(db, a.u.name, a.clientId, req.body);
    return ownerAdvice(db, a.clientId);
  });

  // Skattekontot.
  app.get('/clients/:clientId/tax-account', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return taxAccountStatus(db, a.clientId);
  });
  app.post('/clients/:clientId/tax-account/import', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ text: z.string().min(1), dryRun: z.boolean().optional() }).parse(req.body);
    return importTaxAccount(db, a.u.name, a.clientId, b.text, b.dryRun ?? false);
  });
  app.post('/clients/:clientId/tax-account/book', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }).parse(req.body);
    const r = await bookTaxEntries(db, deps.ledgerFor(a.clientId), a.u.name, a.clientId, b.ids);
    if (r.booked) startLedgerSync(db, deps.ledgerFor(a.clientId), a.u.name, a.clientId).then((x) => x.done).catch(() => {});
    return r;
  });
  app.post('/clients/:clientId/tax-account/:entryId/ignore', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    await ignoreTaxEntry(db, a.u.name, a.clientId, (req.params as { entryId: string }).entryId);
    return { ok: true };
  });

  // Månadsöversikten: allt som behöver göras för bolaget, med sista dag.
  app.get('/clients/:clientId/overview', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return monthOverview(db, deps.ledgerFor(a.clientId), a.clientId);
  });

  // Kalenderprenumeration med tidsgränserna. Länken är hemlig och visas bara när den skapas.
  const origin = (req: FastifyRequest) => `${String(req.headers['x-forwarded-proto'] ?? req.protocol).split(',')[0]}://${req.headers['x-forwarded-host'] ?? req.headers.host}`;
  app.get('/clients/:clientId/calendar', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return calendarStatus(db, a.clientId);
  });
  app.post('/clients/:clientId/calendar', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const { token } = await createCalendarFeed(db, a.clientId, a.u.name);
    calendarCache.delete(a.clientId);
    const url = `${origin(req)}/cal/${token}.ics`;
    return { url, webcal: url.replace(/^https?:/, 'webcal:') };
  });
  app.delete('/clients/:clientId/calendar', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    await revokeCalendarFeed(db, a.clientId);
    calendarCache.delete(a.clientId);
    return { ok: true };
  });
  // Hämtas av kalenderappen utan inloggning. Svaret sparas en halvtimme, så att Fortnox inte frågas vid varje hämtning.
  const calendarCache = new Map<string, { at: number; ics: string }>();
  app.get('/cal/:file', async (req, reply) => {
    const token = (req.params as { file: string }).file.replace(/\.ics$/, '');
    const clientId = await calendarClient(db, token);
    if (!clientId) return reply.code(404).send('Kalendern finns inte. Skapa en ny länk i Bok.');
    let hit = calendarCache.get(clientId);
    if (!hit || Date.now() - hit.at > 30 * 60_000) {
      hit = { at: Date.now(), ics: await calendarIcs(db, deps.ledgerFor(clientId), clientId, origin(req)) };
      calendarCache.set(clientId, hit);
    }
    return reply.header('content-type', 'text/calendar; charset=utf-8').header('cache-control', 'private, max-age=900').send(hit.ics);
  });

  // Underlag i Fortnox inkorg: senaste kontroll, och hämtning på begäran.
  app.get('/clients/:clientId/fortnox-inbox', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return fortnoxInboxStatus(db, a.clientId);
  });
  app.post('/clients/:clientId/fortnox-inbox/import', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    try {
      return await importFortnoxInbox(db, deps.store, deps.ledgerFor(a.clientId), a.clientId);
    } catch (e) {
      if (e instanceof LedgerRejected || e instanceof LedgerUncertain) {
        return reply.code(502).send({ error: `Fortnox inkorg gick inte att läsa: ${e.message}` });
      }
      throw e;
    }
  });

  // Lön och arbetsgivardeklaration.
  app.get('/clients/:clientId/payroll', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return payrollState(db, a.clientId);
  });
  app.post('/clients/:clientId/payroll/employees', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return saveEmployee(db, a.u.name, a.clientId, EmployeeInput.parse(req.body));
  });
  app.post('/clients/:clientId/payroll/runs', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const ledger = deps.ledgerFor(a.clientId);
    const r = await postPayroll(db, ledger, a.u.name, a.clientId, PayrollInput.parse(req.body));
    if (r.status === 'done') startLedgerSync(db, ledger, a.u.name, a.clientId).then((x) => x.done).catch(() => {});
    return r;
  });
  app.delete('/clients/:clientId/payroll/runs/:runId', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    await discardPayroll(db, deps.ledgerFor(a.clientId), a.clientId, z.string().uuid().parse((req.params as { runId: string }).runId));
    return { ok: true };
  });
  app.post('/clients/:clientId/payroll/runs/:runId/agi-filed', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    await markAgiFiled(db, a.u.name, a.clientId, z.string().uuid().parse((req.params as { runId: string }).runId));
    return { ok: true };
  });

  // Leverantörer med regelversioner. Versioner som väntar på godkännande syns för alla utom den som föreslog.
  app.get('/clients/:clientId/suppliers', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    return withClients(db, [a.clientId], async (tx) => {
      const sup = (await tx.query(`
        SELECT s.id, s.orgnr, s.name, s.bankgiro, s.bank_details_verified_at,
               (SELECT count(*) FROM invoices i WHERE i.supplier_id = s.id AND i.status = 'booked')::int AS booked,
               (SELECT count(*) FROM ledger_history h WHERE h.supplier_id = s.id)::int AS in_ledger
        FROM suppliers s ORDER BY s.name`)).rows;
      const versions = (await tx.query(`
        SELECT v.id, r.supplier_id, v.version, v.account, v.vat_rate, v.limit_ore, v.mode, v.created_at, v.approved_at,
               pu.name AS proposed_by_name, v.proposed_by, au.name AS approved_by_name
        FROM rule_versions v JOIN rules r ON r.id = v.rule_id
        JOIN users pu ON pu.id = v.proposed_by LEFT JOIN users au ON au.id = v.approved_by
        ORDER BY v.version DESC`)).rows;
      const solo = (await tx.query('SELECT solo_mode FROM clients WHERE id = $1', [a.clientId])).rows[0]?.solo_mode as boolean;
      const items = [];
      for (const s of sup) {
        const vs = versions.filter((v) => v.supplier_id === s.id).map((v) => ({ ...v, vat_rate: Number(v.vat_rate), limit_ore: v.limit_ore == null ? null : Number(v.limit_ore) }));
        // I ensamläge visas hur mycket historik den väntande versionen har.
        const pending = vs.find((v) => !v.approved_at);
        items.push({ ...s, versions: vs, history: solo && pending ? await bookedWithAccount(tx, s.id, pending.account) : null });
      }
      return { items, soloMode: solo, soloMinHistory: SOLO_MIN_HISTORY };
    });
  });

  // Koppla ett klientbolag till Fortnox.
  app.get('/oauth/fortnox/start', async (req, reply) => {
    const u = await user(req, reply);
    if (!u) return;
    if (!deps.oauth) return reply.code(503).send({ error: 'Fortnox är inte konfigurerat' });
    const { clientId } = z.object({ clientId: z.string().uuid() }).parse(req.query);
    if (!u.clientIds.includes(clientId)) return reply.code(403).send({ error: 'Ingen behörighet till klienten' });
    return reply.redirect(deps.oauth.authorizeUrl(signState(deps.stateSecret, { c: clientId, u: u.id })));
  });

  app.get('/oauth/fortnox/callback', async (req, reply) => {
    // Sidan öppnas i webbläsaren efter Fortnox inloggning: svara med en läsbar sida, inte JSON.
    const page = (status: number, title: string, text: string, back = '/') =>
      reply.code(status).type('text/html; charset=utf-8').send(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>` +
        `<body style="font:16px system-ui;background:#FAF9F7;color:#141414;display:grid;place-items:center;min-height:90vh">` +
        `<div style="max-width:520px;background:#fff;border:1px solid #ECEAE6;border-radius:14px;padding:28px">` +
        `<h1 style="font-size:20px;margin:0 0 10px">${esc(title)}</h1><p style="color:#555;line-height:1.5">${esc(text)}</p>` +
        `<a href="${esc(back)}" style="display:inline-block;margin-top:8px;background:#141414;color:#fff;border-radius:999px;padding:9px 18px;text-decoration:none">Tillbaka till Bok</a></div>`,
      );
    if (!deps.oauth || !deps.cipher) return page(503, 'Fortnox är inte inställt', 'Kör bok fortnox på servern och försök igen.');
    const q = z.object({ code: z.string().optional(), state: z.string().optional(), error: z.string().optional(), error_description: z.string().optional() }).parse(req.query);
    const st = q.state ? verifyState(deps.stateSecret, q.state) : null;
    if (!st) return page(400, 'Länken har gått ut', 'Gå tillbaka till Bok och klicka Koppla Fortnox igen.');
    const back = `/#/k/${st.c}/underlag`;
    if (q.error || !q.code) return page(400, 'Fortnox nekade kopplingen', q.error_description ?? q.error ?? 'Ingen kod kom tillbaka från Fortnox.', back);
    try {
      const tokens = await deps.oauth.exchangeCode(q.code, q.state!);
      await saveConnection(db, deps.cipher, st.c, tokens);
      await withClients(db, [st.c], async (tx) => {
        const who = (await tx.query('SELECT name FROM users WHERE id = $1', [st.u])).rows[0]?.name ?? st.u;
        await audit(tx, { clientId: st.c, actor: who, entity: 'ledger_connection', entityId: st.c, action: 'connected', data: { scopes: tokens.scope } });
      });
    } catch (e) {
      console.error(`${new Date().toISOString()} Fortnox-koppling misslyckades:`, e);
      return page(502, 'Kopplingen till Fortnox misslyckades', (e as Error).message, back);
    }
    return reply.redirect(back);
  });

  return app;
}
