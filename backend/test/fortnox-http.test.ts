import { describe, expect, it } from 'vitest';
import { FortnoxLedger } from '../src/fortnox/adapter.js';
import { FortnoxHttp } from '../src/fortnox/http.js';
import { LedgerRejected, LedgerUncertain } from '../src/ledger/port.js';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function setup(handler: Handler) {
  const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
  let clock = 0;
  const slept: number[] = [];
  let tokens = 0;
  const http = new FortnoxHttp(
    { get: async () => `tok${tokens}`, refresh: async () => `tok${++tokens}` },
    {
      base: 'https://fx',
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, method: init.method ?? 'GET', body: init.body as string, auth: (init.headers as Record<string, string>).Authorization });
        return handler(url, init);
      }) as typeof fetch,
    },
  );
  return { http, calls, slept };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

describe('FortnoxHttp', () => {
  it('håller sig under 25 anrop per 5 sekunder', async () => {
    const { http, slept } = setup(() => json(200, {}));
    for (let i = 0; i < 26; i++) await http.get('/x');
    expect(slept.length).toBe(1);
    expect(slept[0]).toBeGreaterThanOrEqual(5000);
  });

  it('gör om anrop efter 429 med Retry-After', async () => {
    let n = 0;
    const { http, calls, slept } = setup(() => (n++ === 0 ? json(429, {}, { 'retry-after': '2' }) : json(200, { ok: 1 })));
    await expect(http.post('/vouchers', {})).resolves.toEqual({ ok: 1 });
    expect(calls.length).toBe(2);
    expect(slept).toContain(2000);
  });

  it('förnyar token en gång efter 401', async () => {
    let n = 0;
    const { http, calls } = setup(() => (n++ === 0 ? json(401, {}) : json(200, {})));
    await http.get('/x');
    expect(calls.map((c) => c.auth)).toEqual(['Bearer tok0', 'Bearer tok1']);
  });

  it('timeout på skrivande anrop ger LedgerUncertain och görs inte om', async () => {
    const { http, calls } = setup(() => {
      throw new Error('The operation was aborted due to timeout');
    });
    await expect(http.post('/supplierinvoices', {})).rejects.toBeInstanceOf(LedgerUncertain);
    expect(calls.length).toBe(1);
  });

  it('5xx på skrivande anrop ger LedgerUncertain, på läsande görs det om', async () => {
    const a = setup(() => json(503, {}));
    await expect(a.http.put('/x')).rejects.toBeInstanceOf(LedgerUncertain);
    expect(a.calls.length).toBe(1);
    let n = 0;
    const b = setup(() => (n++ < 2 ? json(502, {}) : json(200, { ok: 1 })));
    await expect(b.http.get('/x')).resolves.toEqual({ ok: 1 });
  });

  it('4xx ger LedgerRejected med Fortnox felmeddelande', async () => {
    const { http } = setup(() => json(400, { ErrorInformation: { error: 1, message: 'Kontot 9999 finns inte', code: 2000357 } }));
    const e: any = await http.post("/vouchers", {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(LedgerRejected);
    expect(e.message).toContain('Kontot 9999 finns inte');
    expect(e.code).toBe('2000357');
  });
});

describe('FortnoxLedger', () => {
  const payload = {
    supplier: { orgnr: '556000-0001', name: 'Nordisk Kontorsservice AB' },
    invoiceNo: '4711', invoiceDate: '2026-11-03', dueDate: '2026-12-03', currency: 'SEK', totalOre: 1000000, vatOre: 200000, ocr: '47110012',
    lines: [{ account: 6110, debitOre: 800000, creditOre: 0 }, { account: 2641, debitOre: 200000, creditOre: 0 }, { account: 2440, debitOre: 0, creditOre: 1000000 }],
  };

  it('skickar kronor med decimaler och vår marker', async () => {
    const { http, calls } = setup(() => json(201, { SupplierInvoice: { GivenNumber: 123, SupplierNumber: '17' } }));
    const ref = await new FortnoxLedger(http).createSupplierInvoice(payload, '17', 'BI-7F3K');
    expect(ref).toEqual({ kind: 'supplier_invoice', givenNumber: '123', supplierNo: '17' });
    const body = JSON.parse(calls[0]!.body!).SupplierInvoice;
    expect(body).toMatchObject({ SupplierNumber: '17', InvoiceNumber: '4711', Total: 10000, VAT: 2000, Comments: 'ref BI-7F3K' });
    expect(body.SupplierInvoiceRows[0]).toEqual({ Account: 6110, Debit: 8000, Credit: 0 });
  });

  it('hittar en faktura som skapades trots timeout', async () => {
    const { http } = setup((url) =>
      url.includes('/supplierinvoices?')
        ? json(200, { SupplierInvoices: [{ GivenNumber: 123, SupplierNumber: '17', InvoiceNumber: '4711' }] })
        : json(200, { SupplierInvoice: { GivenNumber: 123, SupplierNumber: '17', Comments: 'ref BI-7F3K', Total: 10000 } }),
    );
    expect(await new FortnoxLedger(http).findSupplierInvoice(payload, '17', 'BI-7F3K')).toMatchObject({ givenNumber: '123' });
  });

  it('vägrar när samma fakturanummer finns med annat innehåll', async () => {
    const { http } = setup((url) =>
      url.includes('/supplierinvoices?')
        ? json(200, { SupplierInvoices: [{ GivenNumber: 99, SupplierNumber: '17', InvoiceNumber: '4711' }] })
        : json(200, { SupplierInvoice: { GivenNumber: 99, SupplierNumber: '17', Comments: '', Total: 5000 } }),
    );
    await expect(new FortnoxLedger(http).findSupplierInvoice(payload, '17', 'BI-7F3K')).rejects.toBeInstanceOf(LedgerRejected);
  });

  it('bokför inte en faktura som redan är bokförd', async () => {
    const { http, calls } = setup(() => json(200, { SupplierInvoice: { GivenNumber: 123, Booked: true } }));
    await new FortnoxLedger(http).bookkeepSupplierInvoice({ kind: 'supplier_invoice', givenNumber: '123', supplierNo: '17' });
    expect(calls.map((c) => c.method)).toEqual(['GET']);
  });
});
