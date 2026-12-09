/**
 * Underlag från Fortnox inkorg. Leverantörer som mejlar fakturor till Fortnox, eller filer som laddas upp där,
 * hämtas in i Bok och tolkas som andra underlag. Vid bokföring kopplas filen i inkorgen, så att den inte finns två gånger.
 *
 * Skydd mot dubbelbokning:
 * - Varje fil hämtas en gång (fortnox_inbox_files), och samma innehåll ger samma dokument (sha256).
 * - Försvinner en fil ur inkorgen innan Bok bokfört den har någon kopplat den i Fortnox, dvs. bokfört den där.
 *   Då stoppas underlaget i Bok.
 * - Utkorgen letar efter samma leverantörsfaktura i Fortnox innan den skapar en ny (se outbox/worker.ts).
 */
import { audit, withClients, type Db } from '../db/pool.js';
import type { LedgerPort } from '../ledger/port.js';
import type { DocumentStore } from '../storage/documents.js';
import { registerDocument } from './invoices.js';

const MIME: Record<string, string> = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png' };
const MAX_BYTES = 20 * 1024 * 1024;
const ACTOR = 'Fortnox inkorg';
/** Statusar där inget ännu skickats till Fortnox. */
const NOT_SENT = ['extracted', 'proposed', 'awaiting_review', 'awaiting_customer', 'blocked'];

export interface InboxResult {
  supported: boolean;
  inInbox: number;
  imported: number;
  skipped: Array<{ name: string; reason: string }>;
  /** Underlag som bokförts direkt i Fortnox och därför stoppats i Bok. */
  handledInFortnox: number;
}

export async function importFortnoxInbox(db: Db, store: DocumentStore, ledger: LedgerPort, clientId: string): Promise<InboxResult> {
  const res: InboxResult = { supported: false, inInbox: 0, imported: 0, skipped: [], handledInFortnox: 0 };
  if (!ledger.inboxFiles || !ledger.downloadInboxFile) return res;
  res.supported = true;
  try {
    return await runImport(db, store, ledger, clientId, res);
  } finally {
    // Även vid fel, så att ett trasigt läge inte försöks igen varje minut.
    await withClients(db, [clientId], (tx) => tx.query('UPDATE clients SET fortnox_inbox_checked_at = now() WHERE id = $1', [clientId]));
  }
}

async function runImport(db: Db, store: DocumentStore, ledger: LedgerPort, clientId: string, res: InboxResult): Promise<InboxResult> {
  const files = await ledger.inboxFiles!();
  res.inInbox = files.length;
  const seen = await withClients(db, [clientId], async (tx) =>
    (await tx.query('SELECT file_id, status, document_id, gone_at FROM fortnox_inbox_files WHERE client_id = $1', [clientId])).rows as Array<{ file_id: string; status: string; document_id: string | null; gone_at: Date | null }>,
  );
  const known = new Map(seen.map((s) => [s.file_id, s]));

  for (const f of files) {
    if (known.has(f.id)) continue;
    const ext = (f.name.split('.').pop() ?? '').toLowerCase();
    const mime = MIME[ext];
    const reason = !mime ? 'Bara PDF och bilder (JPG, PNG) läses in' : f.size > MAX_BYTES ? 'Filen är större än 20 MB' : null;
    if (reason) {
      await withClients(db, [clientId], (tx) =>
        tx.query("INSERT INTO fortnox_inbox_files (client_id, file_id, name, folder, status, reason) VALUES ($1,$2,$3,$4,'skipped',$5) ON CONFLICT DO NOTHING", [clientId, f.id, f.name, f.folder, reason]),
      );
      res.skipped.push({ name: f.name, reason });
      continue;
    }
    const bytes = await ledger.downloadInboxFile!(f.id);
    const reg = await registerDocument(db, store, clientId, { filename: f.name, mime: mime!, channel: 'fortnox', bytes }, ACTOR);
    await withClients(db, [clientId], async (tx) => {
      // Samma fil som redan kommit på annat sätt: koppla inkorgens fil vid bokföringen, så att den inte blir kvar där.
      await tx.query('UPDATE documents SET ledger_file_id = $2 WHERE id = $1 AND ledger_file_id IS NULL', [reg.documentId, f.id]);
      await tx.query(
        'INSERT INTO fortnox_inbox_files (client_id, file_id, name, folder, status, document_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
        [clientId, f.id, f.name, f.folder, reg.duplicate ? 'duplicate' : 'imported', reg.documentId],
      );
    });
    if (!reg.duplicate) res.imported++;
  }

  // Filer som lämnat inkorgen: kopplade i Fortnox. Det som inte skickats från Bok stoppas.
  const present = new Set(files.map((f) => f.id));
  for (const s of seen) {
    if (s.gone_at || present.has(s.file_id)) continue;
    res.handledInFortnox += await withClients(db, [clientId], async (tx) => {
      await tx.query('UPDATE fortnox_inbox_files SET gone_at = now() WHERE client_id = $1 AND file_id = $2', [clientId, s.file_id]);
      if (!s.document_id) return 0;
      // Har Bok själv kopplat filen (bokförd) gäller inget av detta.
      const mine = (await tx.query(
        "SELECT 1 FROM booking_intents b JOIN invoices i ON i.id = b.invoice_id WHERE i.document_id = $1 AND b.state <> 'failed' LIMIT 1", [s.document_id],
      )).rowCount;
      if (mine) return 0;
      const inv = await tx.query(
        `UPDATE invoices SET status = 'duplicate', version = version + 1 WHERE document_id = $1 AND status = ANY($2) RETURNING id`, [s.document_id, NOT_SENT],
      );
      const doc = await tx.query(
        "UPDATE documents SET extraction_status = 'done', extraction_note = 'Hanterad direkt i Fortnox', extraction_lease_until = NULL WHERE id = $1 AND extraction_status IN ('pending','needs_human','failed') RETURNING id",
        [s.document_id],
      );
      if (!inv.rowCount && !doc.rowCount) return 0;
      for (const r of inv.rows) await audit(tx, { clientId, actor: ACTOR, entity: 'invoice', entityId: r.id, action: 'handled_in_fortnox', data: { fileId: s.file_id } });
      await audit(tx, { clientId, actor: ACTOR, entity: 'document', entityId: s.document_id, action: 'handled_in_fortnox', data: { fileId: s.file_id } });
      return 1;
    });
  }
  return res;
}

/** Senaste kontroll och de filer som inte kunde läsas in, för sidan Underlag. */
export async function fortnoxInboxStatus(db: Db, clientId: string) {
  return withClients(db, [clientId], async (tx) => {
    const c = (await tx.query('SELECT fortnox_inbox_checked_at FROM clients WHERE id = $1', [clientId])).rows[0];
    const counts = (await tx.query("SELECT count(*) FILTER (WHERE status = 'imported')::int AS imported, count(*) FILTER (WHERE status = 'imported' AND gone_at IS NULL)::int AS waiting FROM fortnox_inbox_files WHERE client_id = $1", [clientId])).rows[0];
    const skipped = (await tx.query("SELECT name, reason, folder FROM fortnox_inbox_files WHERE client_id = $1 AND status = 'skipped' AND gone_at IS NULL ORDER BY seen_at DESC LIMIT 20", [clientId])).rows;
    return { checkedAt: c?.fortnox_inbox_checked_at ?? null, imported: counts.imported, skipped };
  });
}
