/**
 * Underlag via e-post. Mejlet kommer som rå MIME (RFC 5322) från en mottagningstjänst,
 * t.ex. Cloudflare Email Routing (se deploy/email-worker.js). Bilagor som är PDF eller bild
 * blir underlag och tolkas som vanligt. Ett mejl utan bilaga som ser ut som ett kvitto
 * (t.ex. ett digitalt kvitto i mejlets text) görs om till en PDF med texten.
 * Själva mejlet sparas som original.
 */
import he from 'he';
import { simpleParser, type Attachment, type ParsedMail } from 'mailparser';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { audit, withClients, type Db } from '../db/pool.js';
import type { DocumentStore } from '../storage/documents.js';
import { registerDocument } from './invoices.js';

export const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Inklistrade bilder under den här storleken är logotyper och signaturer, inte kvitton. */
const MIN_INLINE_IMAGE_BYTES = 20_000;

const BY_EXT: Record<string, string> = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif', webp: 'image/webp' };
const ACCEPTED = new Set(Object.values(BY_EXT));

export function inboundAddress(token: string, domain?: string): string | null {
  return domain ? `${token}@${domain}` : null;
}

/** Adressens lokala del för den första mottagaren på vår domän. */
export function tokenFromRecipients(recipients: string[], domain?: string): string | null {
  for (const r of recipients) {
    const m = /<?([^<>\s@]+)@([^<>\s@]+?)>?$/.exec(r.trim());
    if (!m) continue;
    if (domain && m[2]!.toLowerCase() !== domain.toLowerCase()) continue;
    return m[1]!.toLowerCase();
  }
  return null;
}

function mimeOf(a: Attachment): string | null {
  const ct = (a.contentType || '').toLowerCase();
  if (ACCEPTED.has(ct)) return ct === 'image/jpg' ? 'image/jpeg' : ct;
  const ext = /\.([a-z0-9]+)$/i.exec(a.filename ?? '')?.[1]?.toLowerCase();
  return ext && BY_EXT[ext] ? BY_EXT[ext]! : null;
}

interface FileOut { filename: string; mime: string; bytes: Buffer }

/** Bilagor som kan vara underlag. Ett vidarebefordrat mejl som bilaga (.eml) öppnas en nivå. */
export async function collectFiles(mail: ParsedMail, depth = 0): Promise<{ files: FileOut[]; skipped: string[] }> {
  const files: FileOut[] = [];
  const skipped: string[] = [];
  for (const a of mail.attachments) {
    const name = a.filename || 'bilaga';
    if (a.contentType === 'message/rfc822' && depth === 0) {
      const inner = await collectFiles(await simpleParser(a.content), 1);
      files.push(...inner.files);
      skipped.push(...inner.skipped);
      continue;
    }
    const mime = mimeOf(a);
    if (!mime) {
      skipped.push(`${name}: filtypen ${a.contentType} tas inte emot`);
      continue;
    }
    // Bilder som hör till mejlets layout (logotyper, signaturer) hoppas över tyst.
    if (mime.startsWith('image/') && (a.related || (a.contentDisposition === 'inline' && a.size < MIN_INLINE_IMAGE_BYTES))) continue;
    if (a.size > MAX_ATTACHMENT_BYTES) {
      skipped.push(`${name}: större än 20 MB`);
      continue;
    }
    files.push({ filename: name, mime, bytes: a.content });
  }
  if (files.length > MAX_ATTACHMENTS) {
    skipped.push(`${files.length - MAX_ATTACHMENTS} bilagor till: högst ${MAX_ATTACHMENTS} per mejl`);
    files.length = MAX_ATTACHMENTS;
  }
  return { files, skipped };
}

/** Ser texten ut som ett kvitto eller en faktura: ett belopp och ett ord som totalt, summa eller moms. */
export function looksLikeReceipt(text: string): boolean {
  return /\b(totalt|total|summa|att betala|moms|belopp)\b/i.test(text) && /\d[\d ]*[,.]\d{2}\b/.test(text);
}

/**
 * HTML till text där tabellrader blir rader och celler blir kolumner med fyra mellanslag emellan.
 * Digitala kvitton är nästan alltid tabeller, och då hamnar "Totalt" och beloppet på samma rad.
 */
export function htmlToText(html: string): string {
  const COL = '\u0001';
  const s = html
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|h[1-6]|li|table|section|header|footer)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, COL)
    .replace(/<[^>]+>/g, '');
  return he.decode(s)
    .split('\n')
    .map((l) => l.split(COL).map((c) => c.replace(/[\s\u00a0]+/g, ' ').trim()).filter(Boolean).join('    '))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Mejlets text som en enkel PDF, så att den kan tolkas och sparas som underlag. */
export async function textAsPdf(subject: string, text: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  // Standardtypsnittet kan bara WinAnsi. Annat (t.ex. emoji) blir frågetecken.
  const clean = (s: string) => s.replace(/\t/g, '    ').replace(/[^\x20-\x7E\xA0-\xFF€–—’‘“”•…]/g, '?');
  const lines = [...text.replace(/\r/g, '').split('\n').flatMap((l) => wrap(clean(l.trimEnd()), 90))];
  const size = 9, lead = 12, top = 800, bottom = 40;
  let page = doc.addPage([595, 842]);
  let y = top;
  if (subject.trim()) {
    page.drawText(clean(subject.trim()).slice(0, 70), { x: 40, y, size: 12, font: bold });
    y -= 24;
  }
  for (const l of lines) {
    if (y < bottom) {
      page = doc.addPage([595, 842]);
      y = top;
    }
    // Kolumner (två eller fler mellanslag emellan) ritas som egna textbitar på sin plats, som på
    // ett tryckt kvitto. Då läser fältreglerna "Totalt" och beloppet bredvid som etikett och värde.
    for (const m of l.matchAll(/\S+(?: \S+)*/g)) page.drawText(m[0], { x: 40 + m.index * size * 0.6, y, size, font });
    y -= lead;
  }
  return Buffer.from(await doc.save());
}

function wrap(s: string, width: number): string[] {
  if (s.length <= width) return [s];
  const out: string[] = [];
  let rest = s;
  while (rest.length > width) {
    const cut = rest.lastIndexOf(' ', width) > width / 2 ? rest.lastIndexOf(' ', width) : width;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  out.push(rest);
  return out;
}

export type ReceiveResult =
  | { status: 'unknown_recipient' }
  | { status: 'duplicate'; clientId: string; emailId: string }
  | { status: 'received'; clientId: string; emailId: string; documents: Array<{ documentId: string; filename: string; duplicate: boolean }>; skipped: string[]; note: string | null };

export async function receiveEmail(db: Db, store: DocumentStore, raw: Buffer, opts: { to?: string[]; domain?: string }): Promise<ReceiveResult> {
  const mail = await simpleParser(raw);
  const addrs = (x: ParsedMail['to']) => (Array.isArray(x) ? x : x ? [x] : []).flatMap((a) => a.value.map((v) => v.address ?? ''));
  const recipients = opts.to?.length ? opts.to : [...addrs(mail.to), ...addrs(mail.cc), String(mail.headers.get('delivered-to') ?? '')];
  const token = tokenFromRecipients(recipients, opts.domain);
  if (!token) return { status: 'unknown_recipient' };
  const clientId = (await db.query('SELECT client_for_inbound_token($1) AS id', [token])).rows[0]?.id as string | null;
  if (!clientId) return { status: 'unknown_recipient' };

  const from = mail.from?.value[0]?.address?.toLowerCase() ?? 'okänd';
  const subject = (mail.subject ?? '').slice(0, 300);
  const { key, sha256 } = await store.put(clientId, raw);
  const messageId = mail.messageId ?? `sha256:${sha256}`;
  const seen = await withClients(db, [clientId], async (tx) => (await tx.query('SELECT id FROM inbound_emails WHERE client_id = $1 AND message_id = $2', [clientId, messageId])).rows[0]);
  if (seen) return { status: 'duplicate', clientId, emailId: seen.id };

  const { files, skipped } = await collectFiles(mail);
  let note: string | null = null;
  const autoReply = /^(auto-replied|auto-generated)/i.test(String(mail.headers.get('auto-submitted') ?? ''));
  if (!files.length) {
    const text = mail.html ? htmlToText(mail.html) : mail.text ?? '';
    if (!autoReply && looksLikeReceipt(text)) {
      files.push({ filename: `mejl ${subject || 'utan ämne'}.pdf`.replace(/[\\/:*?"<>|]/g, '-').slice(0, 120), mime: 'application/pdf', bytes: await textAsPdf(subject, text) });
      note = 'Ingen bilaga. Mejlets text sparades som underlag';
    } else {
      note = autoReply ? 'Automatiskt svar, inget underlag' : 'Ingen bilaga och inget som liknar ett kvitto';
    }
  }

  const actor = `e-post ${from}`;
  const documents: Array<{ documentId: string; filename: string; duplicate: boolean }> = [];
  for (const f of files) {
    const r = await registerDocument(db, store, clientId, { filename: f.filename, mime: f.mime, channel: 'email', bytes: f.bytes }, actor);
    documents.push({ documentId: r.documentId, filename: f.filename, duplicate: r.duplicate });
  }
  if (documents.length && documents.every((d) => d.duplicate)) note = 'Underlagen fanns redan';

  const emailId = await withClients(db, [clientId], async (tx) => {
    const ins = await tx.query(
      `INSERT INTO inbound_emails (client_id, message_id, from_addr, subject, storage_key, sha256, document_ids, skipped, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (client_id, message_id) DO NOTHING RETURNING id`,
      [clientId, messageId, from, subject, key, sha256, documents.map((d) => d.documentId), skipped.length, [note, ...skipped].filter(Boolean).join('. ') || null],
    );
    const id = ins.rows[0]?.id ?? (await tx.query('SELECT id FROM inbound_emails WHERE client_id = $1 AND message_id = $2', [clientId, messageId])).rows[0].id;
    await audit(tx, { clientId, actor, entity: 'inbound_email', entityId: id, action: 'received', data: { subject, documents: documents.length, skipped } });
    return id as string;
  });
  return { status: 'received', clientId, emailId, documents, skipped, note };
}

/** Konsultens vy: adressen och de senaste mejlen. */
export async function inbox(db: Db, clientId: string, domain?: string) {
  return withClients(db, [clientId], async (tx) => {
    const token = (await tx.query('SELECT inbound_token FROM clients WHERE id = $1', [clientId])).rows[0].inbound_token as string;
    const emails = (await tx.query(
      `SELECT id, from_addr, subject, received_at, cardinality(document_ids) AS documents, skipped, note
       FROM inbound_emails ORDER BY received_at DESC LIMIT 20`,
    )).rows;
    return { address: inboundAddress(token, domain), emails };
  });
}

/** Ny adress, om den gamla spridits för brett. Den gamla slutar fungera direkt. */
export async function newInboundAddress(db: Db, user: { name: string }, clientId: string, domain?: string) {
  return withClients(db, [clientId], async (tx) => {
    const r = (await tx.query('UPDATE clients SET inbound_token = new_inbound_token(name) WHERE id = $1 RETURNING inbound_token', [clientId])).rows[0];
    await audit(tx, { clientId, actor: user.name, entity: 'client', entityId: clientId, action: 'inbound_address_changed' });
    return { address: inboundAddress(r.inbound_token, domain) };
  });
}
