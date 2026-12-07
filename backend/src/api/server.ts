import { createHmac, timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { clientIdsForUser, withClients, type Db } from '../db/pool.js';
import type { TokenCipher } from '../fortnox/crypto.js';
import type { FortnoxOAuth } from '../fortnox/oauth.js';
import { saveConnection } from '../fortnox/tokens.js';
import type { LedgerPort } from '../ledger/port.js';
import { approve, ConflictError, confirmBankDetails, NotAllowedError, propose, registerDocument, registerInvoice } from '../services/invoices.js';
import { approveRuleVersion, createSupplier, proposeRuleVersion } from '../services/rules.js';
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
}

type User = { id: string; name: string; clientIds: string[] };

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const ore = z.number().int();
const FactsSchema = z.object({
  kind: z.enum(['invoice', 'credit_note']),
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

export function buildApp(deps: AppDeps) {
  const app = Fastify({ logger: false, bodyLimit: 25 * 1024 * 1024 });
  const { db } = deps;

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof z.ZodError) return reply.code(400).send({ error: 'Ogiltig begäran', details: err.issues });
    if (err instanceof ConflictError) return reply.code(409).send({ error: err.message });
    if (err instanceof NotAllowedError) return reply.code(422).send({ error: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: (err as Error).message });
    app.log.error(err);
    return reply.code(500).send({ error: 'Internt fel' });
  });

  /**
   * UTVECKLING: användaren anges i x-user-id. Ersätts av riktig inloggning (OIDC/SSO)
   * innan något körs mot riktiga klientdata.
   */
  async function user(req: FastifyRequest, reply: FastifyReply): Promise<User | null> {
    const id = req.headers['x-user-id'];
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) {
      reply.code(401).send({ error: 'Inte inloggad' });
      return null;
    }
    const u = (await db.query('SELECT id, name FROM users WHERE id = $1', [id])).rows[0];
    if (!u) {
      reply.code(401).send({ error: 'Inte inloggad' });
      return null;
    }
    return { id: u.id, name: u.name, clientIds: await clientIdsForUser(db, u.id) };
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

  // Konsultens kö över alla klienter användaren har behörighet till.
  app.get('/queue', async (req, reply) => {
    const u = await user(req, reply);
    if (!u) return;
    return withClients(db, u.clientIds, async (tx) => {
      const r = await tx.query(`
        SELECT i.id, i.client_id, c.name AS client_name, i.kind, i.supplier_name, i.invoice_no,
               to_char(i.invoice_date,'YYYY-MM-DD') AS invoice_date, i.total_ore, i.currency, i.status, i.version,
               p.id AS proposal_id, p.outcome, p.reasons, b.state AS booking_state, b.last_error
        FROM invoices i
        JOIN clients c ON c.id = i.client_id
        LEFT JOIN LATERAL (SELECT * FROM proposals WHERE invoice_id = i.id ORDER BY created_at DESC LIMIT 1) p ON true
        LEFT JOIN LATERAL (SELECT * FROM booking_intents WHERE invoice_id = i.id ORDER BY created_at DESC LIMIT 1) b ON true
        WHERE i.status IN ('awaiting_review','blocked','awaiting_customer') OR b.state IN ('needs_human','failed')
        ORDER BY CASE i.status WHEN 'blocked' THEN 0 ELSE 1 END, i.invoice_date`);
      // Underlag som tolkningen inte klarade säkert. De har ingen faktura än.
      const d = await tx.query(`
        SELECT d.id, d.client_id, c.name AS client_name, d.filename, d.doc_type, d.extraction_status, d.extraction_note, d.received_at
        FROM documents d JOIN clients c ON c.id = d.client_id
        WHERE d.extraction_status IN ('needs_human','failed')
        ORDER BY d.received_at`);
      return { items: r.rows.map((x) => ({ ...x, total_ore: Number(x.total_ore) })), documents: d.rows };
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
      const doc = await tx.query('SELECT id, filename, mime, sha256, channel, received_at FROM documents WHERE id = $1', [inv.document_id]);
      const fields = await tx.query('SELECT name, value, page, bbox, source_text, method, confidence FROM extracted_fields WHERE invoice_id = $1 ORDER BY id', [id]);
      const proposals = await tx.query('SELECT p.*, v.version AS rule_version, v.mode AS rule_mode FROM proposals p LEFT JOIN rule_versions v ON v.id = p.rule_version_id WHERE p.invoice_id = $1 ORDER BY p.created_at', [id]);
      const intents = await tx.query('SELECT id, marker, state, ledger_ref, last_error, approved_by, send_attempts, created_at, state_changed_at FROM booking_intents WHERE invoice_id = $1 ORDER BY created_at', [id]);
      const events = await tx.query("SELECT actor, entity, action, data, at FROM audit_events WHERE entity_id = $1 OR data->>'invoiceId' = $1 ORDER BY id", [id]);
      return { invoice: inv, document: doc.rows[0], fields: fields.rows, proposals: proposals.rows, bookings: intents.rows, log: events.rows };
    });
  });

  app.post('/clients/:clientId/documents', async (req, reply) => {
    const a = await forClient(req, reply);
    if (!a) return;
    const b = z.object({
      filename: z.string().min(1).max(255), mime: z.string().min(3), channel: z.enum(['email', 'upload', 'photo', 'peppol']),
      contentBase64: z.string().min(1),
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
    return d ?? reply.code(404).send({ error: 'Dokumentet finns inte' });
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
    const b = z.object({ expectedVersion: z.number().int(), account: z.number().int().min(1000).max(8999).optional() }).parse(req.body);
    return approve(db, a.u, a.clientId, (req.params as { id: string }).id, b);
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
    if (!deps.oauth || !deps.cipher) return reply.code(503).send({ error: 'Fortnox är inte konfigurerat' });
    const q = z.object({ code: z.string().optional(), state: z.string(), error: z.string().optional() }).parse(req.query);
    const st = verifyState(deps.stateSecret, q.state);
    if (!st) return reply.code(400).send({ error: 'Ogiltigt eller utgånget state' });
    if (q.error || !q.code) return reply.code(400).send({ error: `Fortnox nekade kopplingen: ${q.error ?? 'kod saknas'}` });
    const tokens = await deps.oauth.exchangeCode(q.code);
    await saveConnection(db, deps.cipher, st.c, tokens);
    await withClients(db, [st.c], (tx) =>
      tx.query("INSERT INTO audit_events (client_id, actor, entity, entity_id, action, data) VALUES ($1,$2,'ledger_connection',$1,'connected',$3)",
        [st.c, st.u, JSON.stringify({ scopes: tokens.scope })]),
    );
    return { ok: true, clientId: st.c };
  });

  return app;
}
