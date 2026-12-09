import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { facts4711, FakeLedger, IDS, resetDb, sources4711, tempStore } from './helpers.js';

let db: Db;
let owner: pg.Client;
let app: ReturnType<typeof buildApp>;
const PW = 'kundens-eget-lösenord';
const erik = { 'x-user-id': IDS.erik };

beforeEach(async () => {
  if (db) await db.end();
  if (owner) await owner.end();
  ({ db, owner } = await resetDb());
  app = buildApp({ db, store: await tempStore(), ledgerFor: () => new FakeLedger(), stateSecret: 's', devAuth: true });
});
afterAll(async () => {
  await db?.end();
  await owner?.end();
});

/** Erik bjuder in en kund till Alfa, kunden väljer lösenord. Ger kundens kaka. */
async function customer(email = 'anna@kund.test') {
  const inv = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/customers`, headers: erik, payload: { name: 'Anna Ägare', email } });
  expect(inv.statusCode).toBe(201);
  const token = inv.json().invitePath.split('/').pop();
  const set = await app.inject({ method: 'POST', url: `/auth/invite/${token}`, payload: { password: PW } });
  expect(set.statusCode).toBe(200);
  return { token, h: { cookie: String(set.headers['set-cookie']).split(';')[0], 'x-bok': '1' } };
}

const pdf = Buffer.from('%PDF-1.4\n% syntetisk\n').toString('base64');

async function invoice(o: Parameters<typeof facts4711>[0] = {}) {
  const f = facts4711(o);
  const d = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/documents`, headers: erik,
    payload: { filename: `f-${f.invoiceNo || 'x'}.pdf`, mime: 'application/pdf', channel: 'email', contentBase64: Buffer.from(`%PDF ${Math.random()}`).toString('base64') } });
  const { channel: _c, fields: _f, ...facts } = f;
  const r = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/documents/${d.json().documentId}/invoice`, headers: erik, payload: { facts, sources: sources4711(f) } });
  return { documentId: d.json().documentId as string, ...r.json() };
}

describe('kundens sida', () => {
  it('inbjudan: engångslänk, eget lösenord och bara kundvyn', async () => {
    const { token, h } = await customer();
    const info = await app.inject({ method: 'GET', url: `/auth/invite/${token}` });
    expect(info.statusCode).toBe(404); // redan använd
    const me = (await app.inject({ method: 'GET', url: '/me', headers: h })).json();
    expect(me.user.name).toBe('Anna Ägare');
    expect(me.clients).toEqual([]);
    expect(me.customerOf.map((c: { name: string }) => c.name)).toEqual(['Klient Alfa AB']);
    // Kunden når inte byråns vyer, och byrån inte kundvyn.
    expect((await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/documents`, headers: h })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/queue', headers: h })).json()).toEqual({ items: [], documents: [], writes: [] });
    expect((await app.inject({ method: 'GET', url: `/kund/${IDS.beta}`, headers: h })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `/kund/${IDS.alfa}`, headers: erik })).statusCode).toBe(403);
    const list = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/customers`, headers: erik })).json();
    expect(list.items).toMatchObject([{ name: 'Anna Ägare', email: 'anna@kund.test', active: true }]);
  });

  it('inbjudan: läsbar före användning, kort lösenord nekas, samma e-post två gånger nekas', async () => {
    const inv = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/customers`, headers: erik, payload: { name: 'Bo', email: 'bo@kund.test' } });
    const token = inv.json().invitePath.split('/').pop();
    expect((await app.inject({ method: 'GET', url: `/auth/invite/${token}` })).json()).toEqual({ name: 'Bo', email: 'bo@kund.test', clientName: 'Klient Alfa AB' });
    expect((await app.inject({ method: 'POST', url: `/auth/invite/${token}`, payload: { password: 'kort' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/customers`, headers: erik, payload: { name: 'Bo', email: 'BO@kund.test' } })).statusCode).toBe(409);
    // En ny länk gör den gamla ogiltig.
    const again = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/customers/${inv.json().userId}/invite`, headers: erik });
    expect((await app.inject({ method: 'GET', url: `/auth/invite/${token}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/auth/invite/${again.json().invitePath.split('/').pop()}` })).statusCode).toBe(200);
  });

  it('beslutet "fråga kunden" skapar en fråga; svaret skickar fakturan tillbaka till konsulten', async () => {
    const { h } = await customer();
    const r = await invoice({ invoiceNo: '' });
    expect(r.outcome).toBe('ask_customer');
    const view = (await app.inject({ method: 'GET', url: `/kund/${IDS.alfa}`, headers: h })).json();
    expect(view.client.name).toBe('Klient Alfa AB');
    expect(view.questions).toHaveLength(1);
    expect(view.questions[0].text).toMatch(/fakturanummer/);
    expect(view.questions[0].supplier_name).toBe('Nordisk Kontorsservice AB');

    // Kunden fotar en komplett faktura och svarar.
    const up = await app.inject({ method: 'POST', url: `/kund/${IDS.alfa}/documents`, headers: h, payload: { filename: 'IMG_0412.jpg', mime: 'image/jpeg', channel: 'photo', contentBase64: pdf } });
    expect(up.statusCode).toBe(201);
    const ans = await app.inject({ method: 'POST', url: `/kund/${IDS.alfa}/questions/${view.questions[0].id}/answer`, headers: h, payload: { text: 'Här är hela fakturan.', documentId: up.json().documentId } });
    expect(ans.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: `/kund/${IDS.alfa}/questions/${view.questions[0].id}/answer`, headers: h, payload: { text: 'igen' } })).statusCode).toBe(409);

    const t = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${r.invoiceId}`, headers: erik })).json();
    expect(t.invoice.status).toBe('awaiting_review');
    expect(t.questions[0]).toMatchObject({ answer: 'Här är hela fakturan.', answered_by_name: 'Anna Ägare' });
    const q = (await app.inject({ method: 'GET', url: '/queue', headers: erik })).json();
    expect(q.items.find((x: { id: string }) => x.id === r.invoiceId).question_answer).toBe('Här är hela fakturan.');

    // Uppgiften saknas fortfarande, så beslutet frågar igen. Men aldrig två obesvarade frågor samtidigt.
    await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/invoices/${r.invoiceId}/redecide`, headers: erik });
    await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/invoices/${r.invoiceId}/redecide`, headers: erik });
    const after = (await app.inject({ method: 'GET', url: `/kund/${IDS.alfa}`, headers: h })).json();
    expect(after.questions.filter((x: { answered_at: string | null }) => !x.answered_at)).toHaveLength(1);
  });

  it('konsulten frågar kunden om en faktura; bara en obesvarad fråga åt gången', async () => {
    const { h } = await customer();
    const r = await invoice();
    const t = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${r.invoiceId}`, headers: erik })).json();
    expect(t.invoice.status).toBe('awaiting_review');
    const ask = (text: string, v = t.invoice.version) => app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/questions`, headers: erik, payload: { invoiceId: r.invoiceId, text, expectedVersion: v } });
    expect((await ask('Vad har ni köpt för kontorsmaterial?')).statusCode).toBe(201);
    expect((await ask('En till?', t.invoice.version + 1)).statusCode).toBe(409);
    expect((await ask('Gammal version')).statusCode).toBe(409);
    const t2 = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${r.invoiceId}`, headers: erik })).json();
    expect(t2.invoice.status).toBe('awaiting_customer');
    const view = (await app.inject({ method: 'GET', url: `/kund/${IDS.alfa}`, headers: h })).json();
    expect(view.questions[0]).toMatchObject({ text: 'Vad har ni köpt för kontorsmaterial?', asked_by: 'Erik H.', invoice_no: '4711' });
    // Ett svar utan text eller fil nekas.
    expect((await app.inject({ method: 'POST', url: `/kund/${IDS.alfa}/questions/${view.questions[0].id}/answer`, headers: h, payload: { text: '  ' } })).statusCode).toBe(422);
  });

  it('kunden laddar bara upp PDF och bilder, och samma fil två gånger blir ett underlag', async () => {
    const { h } = await customer();
    const post = (mime: string) => app.inject({ method: 'POST', url: `/kund/${IDS.alfa}/documents`, headers: h, payload: { filename: 'x', mime, channel: 'upload', contentBase64: pdf } });
    expect((await post('text/html')).statusCode).toBe(400);
    expect((await post('application/pdf')).statusCode).toBe(201);
    expect((await post('application/pdf')).statusCode).toBe(200);
    const view = (await app.inject({ method: 'GET', url: `/kund/${IDS.alfa}`, headers: h })).json();
    expect(view.documents).toHaveLength(1);
    expect(view.month.documents).toBe(1);
    const file = await app.inject({ method: 'GET', url: `/kund/${IDS.alfa}/documents/${view.documents[0].id}/file`, headers: h });
    expect(file.body.startsWith('%PDF')).toBe(true);
  });
});
