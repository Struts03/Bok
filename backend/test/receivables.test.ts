import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import type { CustomerInvoice } from '../src/ledger/port.js';
import { summarize } from '../src/services/receivables.js';
import { FakeLedger, IDS, resetDb, tempStore } from './helpers.js';

const inv = (number: string, customer: string, date: string, dueDate: string, totalOre: number, o: Partial<CustomerInvoice> = {}): CustomerInvoice =>
  ({ number, customer, date, dueDate, currency: 'SEK', totalOre, balanceOre: totalOre, sent: true, paidDate: null, ...o });

const data = {
  unpaid: [
    inv('105', 'Bergvik AB', '2026-11-20', '2026-12-20', 500000),
    inv('101', 'Ådal AB', '2026-10-01', '2026-10-31', 1250000, { balanceOre: 250000 }),
    inv('104', 'Ådal AB', '2026-11-05', '2026-12-05', 1000000),
    inv('106', 'Export Ltd', '2026-11-25', '2026-12-25', 300000, { currency: 'EUR' }),
  ],
  paid: [
    inv('90', 'Ådal AB', '2026-07-01', '2026-07-31', 800000, { balanceOre: 0, paidDate: '2026-08-20' }),
    inv('95', 'Ådal AB', '2026-08-01', '2026-08-31', 800000, { balanceOre: 0, paidDate: '2026-09-10' }),
    inv('96', 'Bergvik AB', '2026-08-01', '2026-08-31', 400000, { balanceOre: 0, paidDate: '2026-08-30' }),
  ],
};

describe('kundfakturor', () => {
  it('obetalt, förfallet och betaltider', () => {
    const r = summarize(data, '2026-12-08');
    expect(r.unpaid.map((x) => x.number)).toEqual(['101', '104', '105', '106']);
    expect(r.unpaid[0]).toMatchObject({ daysOverdue: 38, usuallyLate: 15 });
    expect(r.unpaid[2]).toMatchObject({ daysOverdue: 0, usuallyLate: null });
    expect(r).toMatchObject({ outstandingOre: 1750000, overdueOre: 1250000, overdueCount: 2, dueSoonOre: 0, foreignCount: 1 });
    expect(r.avgDaysToPay).toBe(40);
    expect(r.slowPayers).toEqual([{ customer: 'Ådal AB', paid: 2, avgDaysLate: 15 }]);
    expect(r.recentlyPaid[0]).toMatchObject({ number: '95', daysLate: 10 });
  });
});

describe('kundfakturor via API', () => {
  let db: Db;
  let owner: pg.Client;
  let ledger: FakeLedger;
  let app: ReturnType<typeof buildApp>;
  const erik = { 'x-user-id': IDS.erik };

  beforeEach(async () => {
    if (db) await db.end();
    if (owner) await owner.end();
    ({ db, owner } = await resetDb());
    ledger = new FakeLedger();
    app = buildApp({ devAuth: true, db, store: await tempStore(), ledgerFor: () => ledger, stateSecret: 'test-secret' });
  });
  afterAll(async () => {
    await db?.end();
    await owner?.end();
  });

  it('läser från huvudboken, och ber om ny koppling när behörigheten saknas', async () => {
    ledger.customers = data;
    const r = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/customer-invoices?fresh=1`, headers: erik })).json();
    expect(r).toMatchObject({ available: true, overdueCount: expect.any(Number) });
    expect(r.unpaid).toHaveLength(4);

    await owner.query(`INSERT INTO ledger_connections (client_id, provider, scopes) VALUES ('${IDS.alfa}', 'fortnox', 'bookkeeping supplierinvoice')
      ON CONFLICT (client_id) DO UPDATE SET scopes = EXCLUDED.scopes`);
    const n = (await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/customer-invoices?fresh=1`, headers: erik })).json();
    expect(n).toMatchObject({ available: false, needsScope: true });
  });
});
