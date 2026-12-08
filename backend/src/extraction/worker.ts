/**
 * Tolkar nya underlag i bakgrunden: textlager, regler och LLM, sedan registrering och beslut.
 * Ett dokument som inte går att tolka säkert hamnar i kön för en människa, aldrig i bokföringen.
 */
import { audit, withClients, type Db } from '../db/pool.js';
import type { LedgerPort } from '../ledger/port.js';
import { propose, registerInvoice } from '../services/invoices.js';
import type { DocumentStore } from '../storage/documents.js';
import type { LlmExtractor } from './llm.js';
import type { Ocr } from './ocr.js';
import { extractDocument, type ExtractionReport } from './pipeline.js';

export interface ExtractionOptions {
  llm?: LlmExtractor;
  ocr?: Ocr;
  /** Hur länge ett dokument är låst för en worker. */
  leaseMs: number;
  /** Väntan före nytt försök efter ett tillfälligt fel, gånger antal försök. */
  retryDelayMs: number;
  maxAttempts: number;
  requireTwoMethods: boolean;
  actor: string;
}
const DEFAULTS: ExtractionOptions = { leaseMs: 300_000, retryDelayMs: 30_000, maxAttempts: 3, requireTwoMethods: true, actor: 'tolkning' };

export type ProcessResult =
  | { status: 'skipped' }
  | { status: 'invoice'; invoiceId: string; duplicate: boolean; outcome?: string; reasons?: string[] }
  | { status: 'needs_human'; reason: string }
  | { status: 'retry' | 'failed'; error: string };

export class ExtractionWorker {
  private o: ExtractionOptions;
  constructor(
    private db: Db,
    private store: DocumentStore,
    private ledgerFor: (clientId: string) => LedgerPort,
    opts: Partial<ExtractionOptions> = {},
  ) {
    this.o = { ...DEFAULTS, ...opts };
  }

  async runOnce(max = 5): Promise<ProcessResult[]> {
    const due = (await this.db.query('SELECT * FROM pending_documents($1)', [max])).rows as Array<{ id: string; client_id: string }>;
    const out: ProcessResult[] = [];
    for (const d of due) out.push(await this.process(d.id, d.client_id));
    return out;
  }

  /** force: tolka om ett dokument som redan gått till granskning eller misslyckats. */
  async process(documentId: string, clientId: string, opts: { force?: boolean } = {}): Promise<ProcessResult> {
    const doc = await withClients(this.db, [clientId], async (tx) => {
      if (opts.force) {
        await tx.query("UPDATE documents SET extraction_status = 'pending', extraction_lease_until = NULL WHERE id = $1 AND extraction_status IN ('needs_human','failed')", [documentId]);
      }
      const r = await tx.query(
        `UPDATE documents SET extraction_lease_until = now() + ($2 || ' milliseconds')::interval, extraction_attempts = extraction_attempts + 1
         WHERE id = $1 AND extraction_status = 'pending' AND (extraction_lease_until IS NULL OR extraction_lease_until < now() OR $3)
         RETURNING id, storage_key, mime, channel, extraction_attempts`,
        [documentId, String(this.o.leaseMs), !!opts.force],
      );
      if (!r.rows[0]) return null;
      const c = (await tx.query('SELECT name, orgnr FROM clients WHERE id = $1', [clientId])).rows[0];
      // Konton bolaget redan använt, ur historiken och det Bok själv bokfört. Gör kontoförslagen konsekventa.
      const known = (await tx.query(
        `SELECT account, count(*)::int AS count, (array_agg(name ORDER BY at DESC))[1] AS example FROM (
           SELECT account, supplier_name AS name, doc_date::timestamptz AS at FROM ledger_history WHERE account IS NOT NULL
           UNION ALL
           SELECT (p.lines->0->>'account')::int, i.supplier_name, i.invoice_date::timestamptz FROM invoices i
             JOIN proposals p ON p.invoice_id = i.id WHERE i.status = 'booked' AND jsonb_array_length(p.lines) > 0
         ) x GROUP BY account ORDER BY count DESC LIMIT 30`,
      )).rows as Array<{ account: number; count: number; example: string }>;
      return { ...r.rows[0], clientName: c.name as string, clientOrgnr: c.orgnr as string, known };
    });
    if (!doc) return { status: 'skipped' };

    let report: ExtractionReport;
    try {
      const bytes = await this.store.get(doc.storage_key);
      report = await extractDocument({ mime: doc.mime, bytes }, {
        llm: this.o.llm, ocr: this.o.ocr, clientName: doc.clientName, clientOrgnr: doc.clientOrgnr, knownAccounts: doc.known, requireTwoMethods: this.o.requireTwoMethods,
      });
    } catch (e) {
      return this.fail(documentId, clientId, doc.extraction_attempts, e as Error);
    }

    const summary = { methods: report.methods, notes: report.notes, textChars: report.textChars };
    if (report.kind === 'needs_human') {
      await withClients(this.db, [clientId], async (tx) => {
        await tx.query(
          `UPDATE documents SET extraction_status = 'needs_human', extraction_lease_until = NULL, doc_type = COALESCE($2, doc_type),
             extraction_note = $3, extraction = $4, page_sizes = $5 WHERE id = $1`,
          [documentId, report.docType, report.reason, JSON.stringify({ ...summary, sources: report.sources }), JSON.stringify(report.pageSizes)],
        );
        await audit(tx, { clientId, actor: this.o.actor, entity: 'document', entityId: documentId, action: 'needs_human', data: { reason: report.reason, docType: report.docType, methods: report.methods } });
      });
      return { status: 'needs_human', reason: report.reason };
    }

    try {
      const reg = await registerInvoice(this.db, clientId, documentId, { ...report.facts, channel: doc.channel, fields: [] }, report.sources, this.o.actor);
      if (!reg.duplicate && report.account) {
        await withClients(this.db, [clientId], (tx) => tx.query('UPDATE invoices SET account_suggestion = $2 WHERE id = $1', [reg.invoiceId, JSON.stringify(report.account)]));
      }
      // Ett nytt försök efter ett fel i beslutssteget hittar sin egen faktura som "dubblett". Den ska beslutas, inte hoppas över.
      const own = await withClients(this.db, [clientId], async (tx) =>
        (await tx.query('SELECT document_id, status FROM invoices WHERE id = $1', [reg.invoiceId])).rows[0]);
      const decide = !reg.duplicate || (own.document_id === documentId && own.status === 'extracted');
      const p = decide ? await propose(this.db, this.ledgerFor(clientId), clientId, reg.invoiceId, this.o.actor) : null;
      await withClients(this.db, [clientId], async (tx) => {
        await tx.query(
          `UPDATE documents SET extraction_status = 'done', extraction_lease_until = NULL, extraction_note = $2, extraction = $3, page_sizes = $4 WHERE id = $1`,
          [documentId, reg.duplicate && !decide ? 'Samma faktura finns redan' : null, JSON.stringify(summary), JSON.stringify(report.pageSizes)],
        );
      });
      return { status: 'invoice', invoiceId: reg.invoiceId, duplicate: reg.duplicate && !decide, outcome: p?.decision.outcome, reasons: p?.decision.reasons };
    } catch (e) {
      return this.fail(documentId, clientId, doc.extraction_attempts, e as Error);
    }
  }

  private async fail(documentId: string, clientId: string, attempts: number, e: Error): Promise<ProcessResult> {
    const last = attempts >= this.o.maxAttempts;
    await withClients(this.db, [clientId], async (tx) => {
      await tx.query(
        `UPDATE documents SET extraction_status = $2, extraction_note = $3,
           extraction_lease_until = CASE WHEN $2 = 'failed' THEN NULL ELSE now() + ($4 || ' milliseconds')::interval END
         WHERE id = $1`,
        [documentId, last ? 'failed' : 'pending', e.message.slice(0, 500), String(this.o.retryDelayMs * attempts)],
      );
      await audit(tx, { clientId, actor: this.o.actor, entity: 'document', entityId: documentId, action: last ? 'extraction_failed' : 'extraction_retry', data: { attempts, error: e.message.slice(0, 500) } });
    });
    return { status: last ? 'failed' : 'retry', error: e.message };
  }
}
