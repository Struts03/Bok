import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp, signState, verifyState } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { OutboxWorker } from '../src/outbox/worker.js';
import { facts4711, FakeLedger, IDS, resetDb, sources4711, tempStore } from './helpers.js';

let db: Db;
let owner: pg.Client;
let ledger: FakeLedger;
let app: ReturnType<typeof buildApp>;
let worker: OutboxWorker;
const as = (id: string) => ({ 'x-user-id': id });

beforeEach(async () => {
  if (db) await db.end();
  if (owner) await owner.end();
  ({ db, owner } = await resetDb());
  ledger = new FakeLedger();
  const store = await tempStore();
  app = buildApp({ devAuth: true, db, store, ledgerFor: () => ledger, stateSecret: 'test-secret' });
  worker = new OutboxWorker(db, () => ledger, store, { reconcileGraceMs: 0 });
});
afterAll(async () => {
  await db?.end();
  await owner?.end();
});

async function upload() {
  const doc = await app.inject({
    method: 'POST', url: `/clients/${IDS.alfa}/documents`, headers: as(IDS.erik),
    payload: { filename: 'faktura_4711.pdf', mime: 'application/pdf', channel: 'email', contentBase64: Buffer.from('%PDF syntetisk').toString('base64') },
  });
  const { facts, sources } = { facts: (({ channel, fields, ...f }) => f)(facts4711()), sources: sources4711() };
  const inv = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/documents/${doc.json().documentId}/invoice`, headers: as(IDS.erik), payload: { facts, sources } });
  return { doc, inv };
}

describe('API', () => {
  it('kräver inloggning och behörighet till klienten', async () => {
    expect((await app.inject({ method: 'GET', url: '/queue' })).statusCode).toBe(401);
    // Sara har bara behörighet till Alfa.
    const r = await app.inject({ method: 'POST', url: `/clients/${IDS.beta}/suppliers`, headers: as(IDS.sara), payload: { orgnr: '1', name: 'x' } });
    expect(r.statusCode).toBe(403);
  });

  it('från uppladdning till bokförd faktura via kön', async () => {
    const sup = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/suppliers`, headers: as(IDS.erik), payload: { orgnr: '556000-0001', name: 'Nordisk Kontorsservice AB', bankgiro: '5555-1234' } });
    const rule = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/suppliers/${sup.json().supplierId}/rule-versions`, headers: as(IDS.erik), payload: { account: 6110, vatRate: 25, mode: 'suggest' } });
    // Erik får inte godkänna sin egen regel.
    const self = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/rule-versions/${rule.json().ruleVersionId}/approve`, headers: as(IDS.erik), payload: { mode: 'auto' } });
    expect(self.statusCode).toBe(422);

    const { doc, inv } = await upload();
    expect(doc.statusCode).toBe(201);
    expect(inv.json()).toMatchObject({ outcome: 'consultant', reasons: ['RULE_NOT_AUTO'] });

    const q = (await app.inject({ method: 'GET', url: '/queue', headers: as(IDS.erik) })).json().items;
    expect(q).toHaveLength(1);
    expect(q[0]).toMatchObject({ invoice_no: '4711', total_ore: 1000000, client_name: 'Klient Alfa AB' });

    const ok = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/proposals/${q[0].proposal_id}/approve`, headers: as(IDS.erik), payload: { expectedVersion: q[0].version } });
    expect(ok.statusCode).toBe(200);
    const again = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/proposals/${q[0].proposal_id}/approve`, headers: as(IDS.sara), payload: { expectedVersion: q[0].version } });
    expect(again.statusCode).toBe(409);

    await worker.runOnce();
    const trace = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/invoices/${q[0].id}`, headers: as(IDS.erik) })).json();
    expect(trace.invoice.status).toBe('booked');
    expect(trace.bookings[0]).toMatchObject({ state: 'booked', ledger_ref: { kind: 'supplier_invoice', givenNumber: '101' } });
    expect(trace.fields.find((f: { name: string }) => f.name === 'totalOre')).toMatchObject({ page: 1, value: '1000000' });
    expect(trace.document.filename).toBe('faktura_4711.pdf');
  });

  it('samma fil två gånger ger 200 och samma dokument', async () => {
    const a = await upload();
    const b = await upload();
    expect(b.doc.statusCode).toBe(200);
    expect(b.doc.json().documentId).toBe(a.doc.json().documentId);
    expect(b.inv.json().duplicate).toBe(true);
  });

  it('validerar indata', async () => {
    const r = await app.inject({ method: 'POST', url: `/clients/${IDS.alfa}/suppliers`, headers: as(IDS.erik), payload: { name: '' } });
    expect(r.statusCode).toBe(400);
  });

  it('OAuth-state går inte att förfalska', () => {
    const s = signState('hemlig', { c: IDS.alfa, u: IDS.erik });
    expect(verifyState('hemlig', s)).toMatchObject({ c: IDS.alfa });
    const [body] = s.split('.');
    const forged = Buffer.from(JSON.stringify({ c: IDS.beta, u: IDS.erik, t: Date.now() })).toString('base64url');
    expect(verifyState('hemlig', `${forged}.${s.split('.')[1]}`)).toBeNull();
    expect(verifyState('annan', s)).toBeNull();
    expect(body).toBeTruthy();
  });
});

describe('Fortnox callback', () => {
  async function callback(fetchImpl: typeof fetch) {
    const { FortnoxOAuth } = await import('../src/fortnox/oauth.js');
    const { TokenCipher } = await import('../src/fortnox/crypto.js');
    const oauth = new FortnoxOAuth({ clientId: 'c', clientSecret: 's', redirectUri: 'https://bok/cb', pkceSecret: 'k' }, fetchImpl);
    const a = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret', oauth, cipher: new TokenCipher(Buffer.alloc(32, 7).toString('base64')) });
    const state = signState('test-secret', { c: IDS.alfa, u: IDS.erik });
    return a.inject({ method: 'GET', url: `/oauth/fortnox/callback?code=abc&state=${encodeURIComponent(state)}` });
  }
  const res = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  it('visar Fortnox besked på en läsbar sida när koden inte går att byta', async () => {
    const r = await callback(res(400, { error: 'invalid_grant', error_description: 'Code has expired' }));
    expect(r.statusCode).toBe(502);
    expect(r.headers['content-type']).toContain('text/html');
    expect(r.body).toContain('invalid_grant: Code has expired');
    expect(r.body).toContain(`/#/k/${IDS.alfa}/underlag`);
  });

  it('sparar kopplingen och skickar tillbaka till bolaget', async () => {
    const r = await callback(res(200, { access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: 'bookkeeping' }));
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe(`/#/k/${IDS.alfa}/underlag`);
    const n = (await owner.query('SELECT count(*)::int AS n FROM ledger_connections WHERE client_id = $1', [IDS.alfa])).rows[0].n;
    expect(n).toBe(1);
  });
});
