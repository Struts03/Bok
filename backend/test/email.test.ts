import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { extractDocument } from '../src/extraction/pipeline.js';
import { ExtractionWorker } from '../src/extraction/worker.js';
import { htmlToText, looksLikeReceipt, textAsPdf, tokenFromRecipients } from '../src/services/email.js';
import type { LocalDocumentStore } from '../src/storage/documents.js';
import { invoicePdf, receiptPdf } from './fixtures/pdfs.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

const DOMAIN = 'kvitton.bok.test';
const SECRET = 'hemlig-nyckel-for-mottagning-0123456789';
let db: Db;
let owner: pg.Client;
let store: LocalDocumentStore;
let ledger: FakeLedger;
let app: ReturnType<typeof buildApp>;
const erik = { 'x-user-id': IDS.erik };

beforeEach(async () => {
  if (db) await db.end();
  if (owner) await owner.end();
  ({ db, owner } = await resetDb());
  store = await tempStore();
  ledger = new FakeLedger();
  app = buildApp({ db, store, ledgerFor: () => ledger, stateSecret: 's', devAuth: true, inbound: { domain: DOMAIN, secret: SECRET } });
});
afterAll(async () => {
  await db?.end();
  await owner?.end();
});

const tokenOf = async (clientId: string) => (await owner.query('SELECT inbound_token FROM clients WHERE id = $1', [clientId])).rows[0].inbound_token as string;

interface Part { filename?: string; type: string; bytes: Buffer; inline?: boolean; cid?: string }
let seq = 0;
/** Ett mejl i rå MIME, som en mottagningstjänst skickar det. */
function mime(o: { to: string; from?: string; subject?: string; text?: string; parts?: Part[]; messageId?: string; headers?: string[] }): Buffer {
  const b = `grans-${seq++}`;
  const head = [
    `From: ${o.from ?? 'Leverantör <faktura@leverantor.test>'}`, `To: ${o.to}`, `Subject: ${o.subject ?? 'Faktura'}`,
    `Message-ID: <${o.messageId ?? `m${seq}-${Math.random()}`}@leverantor.test>`, 'MIME-Version: 1.0', ...(o.headers ?? []),
    `Content-Type: multipart/mixed; boundary="${b}"`,
  ];
  const body = [`--${b}`, 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', o.text ?? 'Hej, här kommer underlaget.'];
  for (const p of o.parts ?? []) {
    body.push(`--${b}`, `Content-Type: ${p.type}${p.filename ? `; name="${p.filename}"` : ''}`, 'Content-Transfer-Encoding: base64',
      `Content-Disposition: ${p.inline ? 'inline' : 'attachment'}${p.filename ? `; filename="${p.filename}"` : ''}`, ...(p.cid ? [`Content-ID: <${p.cid}>`] : []), '',
      p.bytes.toString('base64').replace(/.{76}/g, '$&\r\n'));
  }
  body.push(`--${b}--`, '');
  return Buffer.from([...head, '', ...body].join('\r\n'));
}

const send = (raw: Buffer, o: { to?: string; secret?: string } = {}) => app.inject({
  method: 'POST', url: '/inbound/email', payload: raw,
  headers: { 'content-type': 'message/rfc822', authorization: `Bearer ${o.secret ?? SECRET}`, ...(o.to ? { 'x-bok-to': o.to } : {}) },
});

describe('underlag via e-post', () => {
  it('en PDF-bilaga blir ett underlag hos rätt bolag och tolkas som faktura', async () => {
    const to = `${await tokenOf(IDS.alfa)}@${DOMAIN}`;
    const r = await send(mime({ to, parts: [{ filename: 'faktura-4711.pdf', type: 'application/pdf', bytes: await invoicePdf() }] }), { to });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body).toMatchObject({ status: 'received', clientId: IDS.alfa, documents: [{ filename: 'faktura-4711.pdf', duplicate: false }] });
    const doc = (await owner.query('SELECT client_id, channel, mime FROM documents WHERE id = $1', [body.documents[0].documentId])).rows[0];
    expect(doc).toEqual({ client_id: IDS.alfa, channel: 'email', mime: 'application/pdf' });

    const w = new ExtractionWorker(db, store, () => ledger, { requireTwoMethods: false });
    const out = await w.process(body.documents[0].documentId, IDS.alfa);
    expect(out.status).toBe('invoice');
    // Mejlet sparas som original, med avsändare och ämne.
    const e = (await owner.query('SELECT from_addr, subject, storage_key FROM inbound_emails')).rows[0];
    expect(e).toMatchObject({ from_addr: 'faktura@leverantor.test', subject: 'Faktura' });
    expect((await store.get(e.storage_key)).toString()).toContain('Subject: Faktura');
  });

  it('mottagaren tas ur mejlet om tjänsten inte anger den', async () => {
    const to = `Kvitton <${(await tokenOf(IDS.beta)).toUpperCase()}@${DOMAIN}>`;
    const r = await send(mime({ to, parts: [{ filename: 'k.pdf', type: 'application/pdf', bytes: await receiptPdf() }] }));
    expect(r.json()).toMatchObject({ status: 'received', clientId: IDS.beta });
  });

  it('fel hemlighet, okänd adress och avstängd mottagning', async () => {
    const to = `${await tokenOf(IDS.alfa)}@${DOMAIN}`;
    expect((await send(mime({ to }), { to, secret: 'fel-hemlighet-som-ar-lika-lang-som-den-ratta' })).statusCode).toBe(401);
    expect((await send(mime({ to: `okand-1234@${DOMAIN}` }), { to: `okand-1234@${DOMAIN}` })).statusCode).toBe(404);
    expect((await send(mime({ to: `${await tokenOf(IDS.alfa)}@annan.test` }))).statusCode).toBe(404);
    const off = buildApp({ db, store, ledgerFor: () => ledger, stateSecret: 's', devAuth: true });
    expect((await off.inject({ method: 'POST', url: '/inbound/email', payload: mime({ to }), headers: { 'content-type': 'message/rfc822', authorization: `Bearer ${SECRET}` } })).statusCode).toBe(404);
    expect((await owner.query('SELECT count(*)::int AS n FROM documents')).rows[0].n).toBe(0);
  });

  it('samma mejl två gånger tas emot en gång; samma bilaga i ett nytt mejl blir inte två underlag', async () => {
    const to = `${await tokenOf(IDS.alfa)}@${DOMAIN}`;
    const parts = [{ filename: 'f.pdf', type: 'application/pdf', bytes: await invoicePdf() }];
    const raw = mime({ to, parts, messageId: 'samma' });
    const a = (await send(raw, { to })).json();
    expect((await send(raw, { to })).json()).toEqual({ status: 'duplicate', clientId: IDS.alfa, emailId: a.emailId });
    const c = (await send(mime({ to, parts, subject: 'Fwd: Faktura' }), { to })).json();
    expect(c.documents[0]).toMatchObject({ documentId: a.documents[0].documentId, duplicate: true });
    expect(c.note).toBe('Underlagen fanns redan');
    expect((await owner.query('SELECT count(*)::int AS n FROM documents')).rows[0].n).toBe(1);
  });

  it('logotyper hoppas över, okända filtyper noteras och ett vidarebefordrat mejl som bilaga öppnas', async () => {
    const to = `${await tokenOf(IDS.alfa)}@${DOMAIN}`;
    const inner = mime({ to: 'ekonomi@kund.test', parts: [{ filename: 'kvitto.pdf', type: 'application/pdf', bytes: await receiptPdf() }] });
    const r = (await send(mime({ to, parts: [
      { filename: 'logo.png', type: 'image/png', bytes: Buffer.alloc(3000, 1), inline: true, cid: 'logo' },
      { filename: 'villkor.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: Buffer.from('docx') },
      { filename: 'IMG_0412.JPG', type: 'application/octet-stream', bytes: Buffer.alloc(40_000, 2) },
      { filename: 'vidarebefordrat.eml', type: 'message/rfc822', bytes: inner },
    ] }), { to })).json();
    expect(r.documents.map((d: { filename: string }) => d.filename)).toEqual(['IMG_0412.JPG', 'kvitto.pdf']);
    expect(r.skipped).toEqual(['villkor.docx: filtypen application/vnd.openxmlformats-officedocument.wordprocessingml.document tas inte emot']);
    expect((await owner.query("SELECT mime FROM documents WHERE filename = 'IMG_0412.JPG'")).rows[0].mime).toBe('image/jpeg');
  });

  it('ett digitalt kvitto i mejlets text sparas som PDF och tolkas', async () => {
    const to = `${await tokenOf(IDS.alfa)}@${DOMAIN}`;
    const text = ['Tack för ditt köp!', '', 'Hörnets Järn & Färg AB', 'Org.nr 556720-4416', '', 'KVITTO', 'Kvittonr: 88213', 'Datum: 2026-12-04', '',
      'Skruv 4x40, 200 st        149,00', 'Silikon vit               200,00', '', 'Totalt                    349,00', 'Moms 25 %                  69,80', 'Netto                     279,20'].join('\n');
    const r = (await send(mime({ to, subject: 'Ditt kvitto från Hörnets', text }), { to })).json();
    expect(r.note).toBe('Ingen bilaga. Mejlets text sparades som underlag');
    expect(r.documents[0].filename).toBe('mejl Ditt kvitto från Hörnets.pdf');
    const doc = (await owner.query('SELECT storage_key FROM documents WHERE id = $1', [r.documents[0].documentId])).rows[0];
    const out = await extractDocument({ mime: 'application/pdf', bytes: await store.get(doc.storage_key) }, { clientOrgnr: '559100-1001' });
    expect(out).toMatchObject({ kind: 'invoice', docType: 'receipt' });
    expect((out as { facts: object }).facts).toMatchObject({ totalOre: 34900, vatOre: 6980, netOre: 27920, supplierOrgnr: '556720-4416', invoiceDate: '2026-12-04' });
  });

  it('ett digitalt kvitto i HTML (tabell) läses också', async () => {
    const to = `${await tokenOf(IDS.alfa)}@${DOMAIN}`;
    const html = `<html><head><style>td{padding:4px}</style></head><body><img src="cid:logo" alt="Logo"><h2>Kvitto</h2>
      <p>Hörnets Järn &amp; Färg AB<br>Org.nr 556720-4416</p><p>Kvittonr: 88213<br>Datum: 2026-12-04</p><table>
      <tr><td>Skruv 4x40, 200 st</td><td align="right">149,00</td></tr><tr><td>Silikon vit</td><td align="right">200,00</td></tr>
      <tr><td><b>Totalt</b></td><td align="right"><b>349,00&nbsp;kr</b></td></tr><tr><td>Moms 25 %</td><td align="right">69,80</td></tr>
      <tr><td>Netto</td><td align="right">279,20</td></tr></table></body></html>`;
    const raw = Buffer.from([`From: kvitto@butik.test`, `To: ${to}`, 'Subject: Ditt kvitto', 'Message-ID: <html-1@butik.test>', 'MIME-Version: 1.0',
      'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: 8bit', '', html].join('\r\n'));
    const r = (await send(raw, { to })).json();
    const doc = (await owner.query('SELECT storage_key FROM documents WHERE id = $1', [r.documents[0].documentId])).rows[0];
    const out = await extractDocument({ mime: 'application/pdf', bytes: await store.get(doc.storage_key) }, { clientOrgnr: '559100-1001' });
    expect((out as { facts: object }).facts).toMatchObject({ totalOre: 34900, vatOre: 6980, netOre: 27920, supplierName: 'Hörnets Järn & Färg AB' });
  });

  it('mejl utan underlag och autosvar loggas men blir inga underlag', async () => {
    const to = `${await tokenOf(IDS.alfa)}@${DOMAIN}`;
    expect((await send(mime({ to, text: 'Hej! Vi ses på mötet.' }), { to })).json()).toMatchObject({ documents: [], note: 'Ingen bilaga och inget som liknar ett kvitto' });
    const ooo = mime({ to, subject: 'Frånvaro', text: 'Jag är borta. Totalt 3 dagar, åter 12,00.', headers: ['Auto-Submitted: auto-replied'] });
    expect((await send(ooo, { to })).json()).toMatchObject({ documents: [], note: 'Automatiskt svar, inget underlag' });
    expect((await owner.query('SELECT count(*)::int AS n FROM inbound_emails')).rows[0].n).toBe(2);
  });

  it('konsulten ser adressen och mejlen, kan byta adress, och bolagen ser bara sina egna', async () => {
    const old = await tokenOf(IDS.alfa);
    await send(mime({ to: `${old}@${DOMAIN}`, parts: [{ filename: 'f.pdf', type: 'application/pdf', bytes: await invoicePdf() }] }), { to: `${old}@${DOMAIN}` });
    const a = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/inbox`, headers: erik })).json();
    expect(a.address).toBe(`${old}@${DOMAIN}`);
    expect(old).toMatch(/^klientalfaab-[0-9a-f]{8}$/);
    expect(a.emails).toMatchObject([{ from_addr: 'faktura@leverantor.test', documents: 1, skipped: 0 }]);
    expect((await app.inject({ method: 'GET', url: `/clients/${IDS.beta}/inbox`, headers: erik })).json().emails).toEqual([]);

    const n = (await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/inbox/new-address`, headers: erik })).json();
    expect(n.address).not.toBe(a.address);
    expect((await send(mime({ to: a.address }), { to: a.address })).statusCode).toBe(404);
    expect((await send(mime({ to: n.address }), { to: n.address })).statusCode).toBe(200);
  });

  it('nya bolag får en adress automatiskt', async () => {
    await owner.query(`INSERT INTO clients (id, firm_id, name, orgnr) VALUES ('00000000-0000-0000-0000-0000000000c9', $1, 'Östra Ängens Café & Bageri AB', '559200-0001')`, [IDS.firm]);
    expect(await tokenOf('00000000-0000-0000-0000-0000000000c9')).toMatch(/^ostraangensc-[0-9a-f]{8}$/);
  });
});

describe('e-post, rena funktioner', () => {
  it('mottagaren på vår domän', () => {
    expect(tokenFromRecipients(['Någon <x@annan.test>', 'Kvitton <Alfa-1A2B3C4D@kvitton.bok.test>'], DOMAIN)).toBe('alfa-1a2b3c4d');
    expect(tokenFromRecipients(['x@annan.test'], DOMAIN)).toBeNull();
  });
  it('HTML till text: tabellceller blir kolumner, skript och stil försvinner', () => {
    expect(htmlToText('<style>x{}</style><table><tr><td> Totalt </td><td>1&nbsp;234,50 kr</td></tr></table><p>Tack &amp; hej</p>')).toBe('Totalt    1 234,50 kr\n\nTack & hej');
  });
  it('liknar ett kvitto', () => {
    expect(looksLikeReceipt('Totalt 349,00 kr')).toBe(true);
    expect(looksLikeReceipt('Vi ses kl 12.30')).toBe(false);
  });
  it('lång text bryts och svenska tecken klarar sig', async () => {
    const pdf = await textAsPdf('Kvitto åäö', `${'ord '.repeat(400)}\nEmoji 🙂 blir frågetecken`);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  });
});
