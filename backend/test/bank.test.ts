import type pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api/server.js';
import type { Db } from '../src/db/pool.js';
import { bankLines, dayEndBalances, fingerprints, matchBankLine, nameMatches, parseCamt053, parseStatement, toOre, type BankRule } from '../src/domain/bank.js';
import { ExtractionWorker } from '../src/extraction/worker.js';
import { OutboxWorker } from '../src/outbox/worker.js';
import { answerQuestion } from '../src/services/customer.js';
import { approveBankRule, bankBalanceCheck, decideBankTransaction, importStatement, matchCandidates, proposeBankRule, reconcileBank } from '../src/services/bank.js';
import { bankCheck, startLedgerSync } from '../src/services/ledger-copy.js';
import { withClients } from '../src/db/pool.js';
import { propose, registerDocument, registerInvoice } from '../src/services/invoices.js';
import { approveRuleVersion, createSupplier, proposeRuleVersion } from '../src/services/rules.js';
import type { LocalDocumentStore } from '../src/storage/documents.js';
import { receiptPdf } from './fixtures/pdfs.js';
import { ERIK, facts4711, FakeLedger, IDS, resetDb, SARA, sources4711, tempStore } from './helpers.js';

/* ---------- Kontoutdrag ---------- */

const SWEDBANK = [
  '* Transaktioner Period 2026-12-01 – 2026-12-31 Skapad 2026-12-31 08:12',
  'Radnummer,Clearingnummer,Kontonummer,Produkt,Valuta,Bokföringsdag,Transaktionsdag,Valutadag,Referens,Beskrivning,Belopp,Bokfört saldo',
  '1,8327,9 123 456-7,Företagskonto,SEK,2026-12-08,2026-12-07,2026-12-08,47110012,BG 5555-1234 NORDISK KONTORS,"-10000,00","52 100,00"',
  '2,8327,9 123 456-7,Företagskonto,SEK,2026-12-06,2026-12-04,2026-12-06,,HORNETS JARN & FA,"-349,00","62 100,00"',
  '3,8327,9 123 456-7,Företagskonto,SEK,2026-12-05,2026-12-05,2026-12-05,,PRIS ENL SPEC AVGIFT,"-125,00","62 449,00"',
  '4,8327,9 123 456-7,Företagskonto,SEK,2026-12-02,2026-12-01,2026-12-02,,CLAS OHLSON 204,"-249,00","62 574,00"',
].join('\n');

const CAMT = `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><Stmt>
<Ntry><Amt Ccy="SEK">10000.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>2026-12-08</Dt></BookgDt><AcctSvcrRef>SE-111</AcctSvcrRef>
 <NtryDtls><TxDtls><RltdPties><Cdtr><Nm>Nordisk Kontorsservice AB</Nm></Cdtr></RltdPties><RmtInf><Strd><CdtrRefInf><Ref>47110012</Ref></CdtrRefInf></Strd></RmtInf></TxDtls></NtryDtls></Ntry>
<Ntry><Amt Ccy="SEK">25000.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>2026-12-09</Dt></BookgDt><AcctSvcrRef>SE-112</AcctSvcrRef>
 <NtryDtls><TxDtls><RltdPties><Dbtr><Nm>Kund &amp; Co AB</Nm></Dbtr></RltdPties><RmtInf><Ustrd>Faktura 1043</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>
<Ntry><Amt Ccy="SEK">99.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts>PDNG</Sts><BookgDt><Dt>2026-12-10</Dt></BookgDt></Ntry>
</Stmt></BkToCstmrStmt></Document>`;

describe('kontoutdrag', () => {
  it('läser Swedbanks CSV med rad ovanför rubriken, decimalkomma och tusentalsmellanslag', () => {
    const p = parseStatement(Buffer.from(SWEDBANK));
    expect(p.format).toBe('csv');
    expect(p.lines).toHaveLength(4);
    expect(p.lines[0]).toEqual({ date: '2026-12-08', amountOre: -1_000_000, text: 'BG 5555-1234 NORDISK KONTORS', reference: '47110012', balanceOre: 5_210_000 });
    expect(p.lines[1]).toMatchObject({ amountOre: -34_900, text: 'HORNETS JARN & FA' });
  });

  it('läser SEB-format med semikolon och Windows-1252', () => {
    const csv = 'Bokföringsdatum;Valutadatum;Verifikationsnummer;Text/mottagare;Belopp;Saldo\n2026-12-03;2026-12-03;5490123;Kortköp ÅHLÉNS CITY;-1 250,50;10 000,00\nsumma;;;;;\n';
    const p = parseStatement(Buffer.from(new Uint8Array([...csv].map((c) => ({ Å: 0xc5, É: 0xc9, ö: 0xf6 } as Record<string, number>)[c] ?? c.charCodeAt(0)))));
    expect(p.lines).toEqual([{ date: '2026-12-03', amountOre: -125_050, text: 'Kortköp ÅHLÉNS CITY', reference: '5490123', balanceOre: 1_000_000 }]);
    expect(p.skipped).toEqual([{ row: 3, reason: 'Ogiltigt datum "summa"' }]);
  });

  it('läser camt.053 och hoppar över poster som inte är bokförda', () => {
    const p = parseCamt053(CAMT);
    expect(p.lines).toEqual([
      { date: '2026-12-08', amountOre: -1_000_000, text: 'Nordisk Kontorsservice AB', reference: '47110012', bankRef: 'SE-111' },
      { date: '2026-12-09', amountOre: 2_500_000, text: 'Kund & Co AB Faktura 1043', reference: undefined, bankRef: 'SE-112' },
    ]);
    expect(p.skipped).toEqual([{ row: 3, reason: 'Inte bokförd (PDNG)' }]);
  });

  it('säger tydligt till när kolumnerna inte går att hitta', () => {
    expect(() => parseStatement(Buffer.from('a;b;c\n1;2;3'))).toThrow(/datum och belopp/);
  });

  it('belopp i olika skrivsätt', () => {
    expect(toOre('-1 234,50')).toBe(-123_450);
    expect(toOre('1234.5')).toBe(123_450);
    expect(toOre('−249,00 kr')).toBe(-24_900);
    expect(toOre('1.234,00')).toBe(123_400);
    expect(toOre('12')).toBe(1200);
    expect(toOre('abc')).toBeNull();
    expect(toOre('1,2,3')).toBeNull();
  });

  it('två likadana rader samma dag är två rader, men samma fil två gånger ger samma avtryck', () => {
    const l = { date: '2026-12-01', amountOre: -4500, text: 'ESPRESSO HOUSE' };
    const a = fingerprints([l, l]);
    expect(a[0]).not.toBe(a[1]);
    expect(fingerprints([l, l])).toEqual(a);
  });
});

/* ---------- Matchning ---------- */

const payable = { invoiceId: 'f1', supplierName: 'Nordisk Kontorsservice AB', invoiceNo: '4711', ocr: '47110012', totalOre: 1_000_000, invoiceDate: '2026-11-03', dueDate: '2026-12-03' };
const rule = (o: Partial<BankRule> = {}): BankRule => ({ id: 'r1', pattern: 'AVGIFT', direction: 'out', account: 6570, vatRate: 0, mode: 'auto', approved: true, ...o });
const none = { payables: [], receipts: [], rules: [] };

describe('matchning', () => {
  it('betalning med OCR är säker även utan namn', () => {
    expect(matchBankLine({ date: '2026-12-08', amountOre: -1_000_000, text: 'BG 5555-1234', reference: '47110012' }, { ...none, payables: [payable] }))
      .toMatchObject({ kind: 'supplier_payment', invoiceId: 'f1', sure: true });
  });

  it('betalning med namn i banktexten är säker när bara en faktura passar', () => {
    expect(matchBankLine({ date: '2026-12-08', amountOre: -1_000_000, text: 'NORDISK KONTORS' }, { ...none, payables: [payable] }))
      .toMatchObject({ kind: 'supplier_payment', sure: true });
  });

  it('två fakturor med samma belopp och namn: ingen gissning', () => {
    const m = matchBankLine({ date: '2026-12-08', amountOre: -1_000_000, text: 'NORDISK KONTORS' }, { ...none, payables: [payable, { ...payable, invoiceId: 'f2', invoiceNo: '4712', ocr: '47120011' }] });
    expect(m).toEqual({ kind: 'none', why: 'Flera obetalda fakturor passar' });
  });

  it('bara samma belopp blir ett förslag, aldrig automatik', () => {
    expect(matchBankLine({ date: '2026-12-08', amountOre: -1_000_000, text: 'BETALNING' }, { ...none, payables: [payable] }))
      .toMatchObject({ kind: 'supplier_payment', sure: false });
  });

  it('kortköp matchar kvitto med samma belopp och namn inom en vecka, även utan å, ä och ö', () => {
    const receipts = [{ invoiceId: 'k1', supplierName: 'Hörnets Järn & Färg AB', totalOre: 34_900, date: '2026-12-04' }];
    expect(matchBankLine({ date: '2026-12-06', amountOre: -34_900, text: 'HORNETS JARN & FA' }, { ...none, receipts })).toMatchObject({ kind: 'receipt', invoiceId: 'k1', sure: true });
    expect(matchBankLine({ date: '2026-12-20', amountOre: -34_900, text: 'HORNETS JARN & FA' }, { ...none, receipts })).toMatchObject({ kind: 'none' });
    expect(matchBankLine({ date: '2026-12-03', amountOre: -34_900, text: 'HORNETS JARN & FA' }, { ...none, receipts })).toMatchObject({ kind: 'none' });
  });

  it('namn: ett långt ord räcker, korta ord och bolagsform gör det inte', () => {
    expect(nameMatches('CLAS OHLSON 204', 'Clas Ohlson AB')).toBe(true);
    expect(nameMatches('AB SE', 'Nordisk AB')).toBe(false);
    expect(nameMatches('BG 5555-1234', 'Nordisk Kontorsservice AB')).toBe(false);
  });

  it('bankregel: säker bara i läge auto och godkänd, och två regler med olika konton ger granskning', () => {
    const l = { date: '2026-12-05', amountOre: -12_500, text: 'PRIS ENL SPEC AVGIFT' };
    expect(matchBankLine(l, { ...none, rules: [rule()] })).toMatchObject({ kind: 'rule', ruleId: 'r1', sure: true });
    expect(matchBankLine(l, { ...none, rules: [rule({ mode: 'suggest', approved: false })] })).toMatchObject({ kind: 'rule', sure: false });
    expect(matchBankLine(l, { ...none, rules: [rule(), rule({ id: 'r2', pattern: 'PRIS ENL', account: 6990 })] })).toMatchObject({ kind: 'none' });
    expect(matchBankLine({ ...l, amountOre: 12_500 }, { ...none, rules: [rule()] })).toMatchObject({ kind: 'none', why: 'Inbetalning utan regel' });
  });

  it('kontering: moms räknas ut ur bruttot, inbetalningar utan moms', () => {
    expect(bankLines(-125_000, 1930, 5410, 25)).toEqual([
      { account: 5410, debitOre: 100_000, creditOre: 0 },
      { account: 2641, debitOre: 25_000, creditOre: 0 },
      { account: 1930, debitOre: 0, creditOre: 125_000 },
    ]);
    expect(bankLines(-12_500, 1930, 6570, 0)).toHaveLength(2);
    expect(bankLines(50_000, 1930, 8310, 0)).toEqual([
      { account: 1930, debitOre: 50_000, creditOre: 0 },
      { account: 8310, debitOre: 0, creditOre: 50_000 },
    ]);
    expect(() => bankLines(50_000, 1930, 3001, 25)).toThrow(/kundfakturan/);
  });
});

/* ---------- Hela flödet ---------- */

let db: Db;
let owner: pg.Client;
let store: LocalDocumentStore;
let ledger: FakeLedger;
let extraction: ExtractionWorker;

beforeEach(async () => {
  if (db) await db.end();
  if (owner) await owner.end();
  ({ db, owner } = await resetDb());
  store = await tempStore();
  ledger = new FakeLedger();
  extraction = new ExtractionWorker(db, store, () => ledger, { requireTwoMethods: false });
});
afterAll(async () => {
  await db?.end();
  await owner?.end();
});

const outbox = () => new OutboxWorker(db, () => ledger, store, { reconcileGraceMs: 0 }).runOnce();
const bank = async () => (await owner.query(`SELECT id, to_char(booking_date,'YYYY-MM-DD') AS date, amount_ore::int AS amount, text, status, invoice_id, version, match FROM bank_transactions ORDER BY booking_date DESC, amount_ore`)).rows;
const byText = async (t: string) => (await bank()).find((r) => r.text.includes(t))!;
const csv = (rows: string[]) => Buffer.from(['Bokföringsdag;Beskrivning;Referens;Belopp', ...rows].join('\n'));

/** Leverantörsfaktura 4711 bokförd i Fortnox via en godkänd regel. */
async function bookedInvoice() {
  const supplierId = await createSupplier(db, ERIK, IDS.alfa, { orgnr: '556000-0001', name: 'Nordisk Kontorsservice AB', bankgiro: '5555-1234' });
  const { ruleVersionId } = await proposeRuleVersion(db, ERIK, IDS.alfa, supplierId, { account: 6110, vatRate: 25, mode: 'suggest' });
  await approveRuleVersion(db, SARA, IDS.alfa, ruleVersionId, 'auto');
  const f = facts4711();
  const { documentId } = await registerDocument(db, store, IDS.alfa, { filename: 'f.pdf', mime: 'application/pdf', channel: 'email', bytes: Buffer.from('%PDF-4711') }, 't');
  const { invoiceId } = await registerInvoice(db, IDS.alfa, documentId, f, sources4711(f), 't');
  expect((await propose(db, ledger, IDS.alfa, invoiceId, 't')).decision.outcome).toBe('auto');
  await outbox();
  return invoiceId;
}

async function cardReceipt() {
  const bytes = await receiptPdf();
  const { documentId } = await registerDocument(db, store, IDS.alfa, { filename: 'kvitto.pdf', mime: 'application/pdf', channel: 'photo', bytes, paidWith: 'company_card' }, 't');
  const r = await extraction.process(documentId, IDS.alfa);
  if (r.status !== 'invoice') throw new Error('väntade kvitto');
  return r.invoiceId;
}

describe('bank: import och matchning', () => {
  it('samma kontoutdrag två gånger lägger inte in något nytt', async () => {
    const a = await importStatement(db, ERIK, IDS.alfa, { filename: 'dec.csv', bytes: Buffer.from(SWEDBANK) }, { today: '2026-12-08' });
    expect(a).toMatchObject({ format: 'csv', total: 4, added: 4, duplicates: 0 });
    const b = await importStatement(db, ERIK, IDS.alfa, { filename: 'dec.csv', bytes: Buffer.from(SWEDBANK) }, { today: '2026-12-08' });
    expect(b).toMatchObject({ total: 4, added: 0, duplicates: 4 });
    expect(await bank()).toHaveLength(4);
  });

  it('betalning av bokförd faktura registreras i Fortnox, även efter en timeout, och bara en gång', async () => {
    const invoiceId = await bookedInvoice();
    ledger.failNextPayment = 'timeout_after_create';
    const r = await importStatement(db, ERIK, IDS.alfa, { filename: 'dec.csv', bytes: Buffer.from(SWEDBANK) }, { today: '2026-12-08' });
    expect(r.matched.payments).toBe(1);
    const row = await byText('NORDISK');
    expect(row).toMatchObject({ status: 'planned', invoice_id: invoiceId });
    await outbox(); // timeout: läget blir okänt
    await outbox(); // söker, hittar betalningen och bokför den
    expect(ledger.paymentCalls).toBe(1);
    expect(ledger.payments).toEqual([{ number: '1', invoiceRef: '101', amountOre: 1_000_000, date: '2026-12-08', bankAccount: 1930, booked: true }]);
    expect((await byText('NORDISK')).status).toBe('booked');
    // En ny matchning rör inte en betald faktura.
    await reconcileBank(db, IDS.alfa, 't', { today: '2026-12-08' });
    expect(ledger.paymentCalls).toBe(1);
  });

  it('kortköp kopplas till kvittot utan ny bokning, och kvittot kan inte kopplas två gånger', async () => {
    const receiptId = await cardReceipt();
    await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: csv(['2026-12-06;HORNETS JARN & FA;;-349,00', '2026-12-07;HORNETS JARN & FA;;-349,00']) }, { today: '2026-12-08' });
    const rows = await bank();
    expect(rows.filter((r) => r.status === 'matched')).toHaveLength(1);
    expect(rows.find((r) => r.status === 'matched')!.invoice_id).toBe(receiptId);
    expect(rows.find((r) => r.status !== 'matched')!.status).toBe('unmatched');
    expect((await owner.query("SELECT count(*)::int AS n FROM booking_intents WHERE bank_transaction_id IS NOT NULL")).rows[0].n).toBe(0);
  });

  it('kortköp på ett separat kreditkort matchas inte mot bankkontot', async () => {
    await owner.query(`UPDATE clients SET company_card_account = 2890 WHERE id = '${IDS.alfa}'`);
    await cardReceipt();
    await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: csv(['2026-12-06;HORNETS JARN & FA;;-349,00']) }, { today: '2026-12-06' });
    expect((await bank())[0].status).toBe('unmatched');
  });

  it('saknat kvitto: kunden får en fråga efter väntetiden, och frågan stängs när kvittot kommer', async () => {
    await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: csv(['2026-12-06;HORNETS JARN & FA;;-349,00']) }, { today: '2026-12-07' });
    expect((await bank())[0].status).toBe('unmatched');
    expect((await reconcileBank(db, IDS.alfa, 't', { today: '2026-12-12' })).questions).toBe(1);
    // En gång, inte varje körning.
    expect((await reconcileBank(db, IDS.alfa, 't', { today: '2026-12-13' })).questions).toBe(0);
    const q = (await owner.query('SELECT * FROM questions')).rows;
    expect(q).toHaveLength(1);
    expect(q[0].text).toMatch(/^Vi hittar inget kvitto för 349,00 kr den 6 december \(HORNETS JARN & FA\)/);
    expect((await bank())[0].status).toBe('awaiting_customer');
    const receiptId = await cardReceipt();
    expect((await reconcileBank(db, IDS.alfa, 't', { today: '2026-12-13' })).receipts).toBe(1);
    expect((await bank())[0]).toMatchObject({ status: 'matched', invoice_id: receiptId });
    const closed = (await owner.query('SELECT answer, answered_at, answer_document_id FROM questions')).rows[0];
    expect(closed.answer).toBe('Kvittot kom in och är kopplat till köpet.');
    expect(closed.answer_document_id).not.toBeNull();
  });

  it('kunden svarar "privat köp": raden går till konsulten och frågas inte igen', async () => {
    await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: csv(['2026-12-01;CLAS OHLSON 204;;-249,00']) }, { today: '2026-12-10' });
    const q = (await owner.query('SELECT id FROM questions')).rows[0];
    await answerQuestion(db, ERIK, IDS.alfa, q.id, { text: 'Privat köp, jag swishar tillbaka' });
    expect((await bank())[0].status).toBe('awaiting_review');
    await reconcileBank(db, IDS.alfa, 't', { today: '2026-12-20' });
    expect((await owner.query('SELECT count(*)::int AS n FROM questions')).rows[0].n).toBe(1);
    expect((await bank())[0].status).toBe('awaiting_review');
  });

  it('bankregel: förslag ger granskning, godkänd regel bokför avgiften inom beloppsgränsen', async () => {
    const { id } = await proposeBankRule(db, ERIK, IDS.alfa, { pattern: 'avgift', direction: 'out', account: 6570, vatRate: 0 });
    await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: csv(['2026-12-05;PRIS ENL SPEC AVGIFT;;-125,00']) }, { today: '2026-12-05' });
    expect((await bank())[0]).toMatchObject({ status: 'awaiting_review', match: { kind: 'rule', sure: false } });
    await expect(approveBankRule(db, ERIK, IDS.alfa, id)).rejects.toThrow(/kollega/);
    await approveBankRule(db, SARA, IDS.alfa, id);
    expect((await reconcileBank(db, IDS.alfa, 't', { today: '2026-12-05' })).rules).toBe(1);
    await outbox();
    expect(ledger.vouchers).toHaveLength(1);
    expect(ledger.vouchers[0]!.description).toContain('Bank: PRIS ENL SPEC AVGIFT');
    const intent = (await owner.query('SELECT payload FROM booking_intents WHERE bank_transaction_id IS NOT NULL')).rows[0];
    expect(intent.payload.voucher.lines).toEqual([
      { account: 6570, debitOre: 12_500, creditOre: 0 },
      { account: 1930, debitOre: 0, creditOre: 12_500 },
    ]);
    expect((await bank())[0].status).toBe('booked');
  });

  it('bankregel bokför inte över beloppsgränsen eller i låst period', async () => {
    await owner.query(`UPDATE clients SET auto_limit_ore = 10000 WHERE id = '${IDS.alfa}'`);
    const { id } = await proposeBankRule(db, ERIK, IDS.alfa, { pattern: 'AVGIFT', direction: 'out', account: 6570, vatRate: 0 });
    await approveBankRule(db, SARA, IDS.alfa, id);
    await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: csv(['2026-12-05;AVGIFT;;-125,00', '2026-11-28;AVGIFT;;-50,00']) }, { today: '2026-12-05', lockedThrough: '2026-11-30' });
    expect((await bank()).map((r) => r.status)).toEqual(['awaiting_review', 'awaiting_review']);
  });

  it('ensamläge: egen bankregel blir automatisk först efter tre handbokförda rader', async () => {
    await owner.query(`UPDATE clients SET solo_mode = true WHERE id = '${IDS.alfa}'`);
    const { id } = await proposeBankRule(db, ERIK, IDS.alfa, { pattern: 'AVGIFT', direction: 'out', account: 6570, vatRate: 0 });
    await expect(approveBankRule(db, ERIK, IDS.alfa, id)).rejects.toThrow(/Nu finns 0/);
    await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: csv(['2026-09-30;AVGIFT;;-125,00', '2026-10-31;AVGIFT;;-125,00', '2026-11-30;AVGIFT;;-125,00']) }, { today: '2026-12-05' });
    for (const r of await bank()) await decideBankTransaction(db, ERIK, IDS.alfa, r.id, r.version, { action: 'book', account: 6570, vatRate: 0 });
    await outbox();
    await approveBankRule(db, ERIK, IDS.alfa, id);
    expect((await owner.query('SELECT self_approved, mode FROM bank_rules')).rows[0]).toEqual({ self_approved: true, mode: 'auto' });
  });

  it('konsulten bokför, kopplar eller lägger åt sidan, och två samtidiga beslut krockar', async () => {
    const receiptId = await cardReceipt();
    await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: csv(['2026-12-06;KORTKOP 1234;;-349,00', '2026-12-02;SWISH 0701234567;;-1250,00', '2026-12-03;EGEN OVERFORING;;-5000,00']) }, { today: '2026-12-06' });
    const kortkop = await byText('KORTKOP');
    expect(kortkop.match).toMatchObject({ kind: 'receipt', sure: false });
    await decideBankTransaction(db, ERIK, IDS.alfa, kortkop.id, kortkop.version, { action: 'match', invoiceId: receiptId });
    const swish = await byText('SWISH');
    await decideBankTransaction(db, ERIK, IDS.alfa, swish.id, swish.version, { action: 'book', account: 5410, vatRate: 25 });
    await expect(decideBankTransaction(db, SARA, IDS.alfa, swish.id, swish.version, { action: 'ignore', note: 'x' })).rejects.toThrow(/ändrats/);
    const egen = await byText('EGEN');
    await decideBankTransaction(db, ERIK, IDS.alfa, egen.id, egen.version, { action: 'ignore', note: 'Flytt till sparkonto, bokas av banken' });
    expect((await bank()).map((r) => [r.text, r.status])).toEqual([
      ['KORTKOP 1234', 'matched'], ['EGEN OVERFORING', 'ignored'], ['SWISH 0701234567', 'planned'],
    ]);
    // Det en människa avgjort rör matchningen inte.
    await reconcileBank(db, IDS.alfa, 't', { today: '2026-12-30' });
    expect((await owner.query('SELECT count(*)::int AS n FROM questions')).rows[0].n).toBe(0);
    await outbox();
    expect(ledger.vouchers[0]!.description).toContain('SWISH');
  });

  it('en klients bankrader syns inte för en annan', async () => {
    await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: Buffer.from(SWEDBANK) }, { today: '2026-12-08' });
    const app = buildApp({ db, store, ledgerFor: () => ledger, stateSecret: 's', devAuth: true });
    const beta = await app.inject({ method: 'GET', url: `/clients/${IDS.beta}/bank`, headers: { 'x-user-id': IDS.erik } });
    expect(beta.statusCode).toBe(200);
    expect(beta.json().transactions).toEqual([]);
    const alfa = await app.inject({ method: 'GET', url: `/clients/${IDS.alfa}/bank?filter=all`, headers: { 'x-user-id': IDS.erik } });
    expect(alfa.json().transactions).toHaveLength(4);
    const sara = await app.inject({ method: 'GET', url: `/clients/${IDS.beta}/bank`, headers: { 'x-user-id': IDS.sara } });
    expect(sara.statusCode).toBe(403);
  });
});

describe('regler som lär sig', () => {
  it('tredje godkännandet på samma konto föreslår en regel med gräns, men gör inget automatiskt', async () => {
    const { approve } = await import('../src/services/invoices.js');
    await createSupplier(db, ERIK, IDS.alfa, { orgnr: '556000-0001', name: 'Nordisk Kontorsservice AB', bankgiro: '5555-1234' });
    const results = [];
    for (const [no, total] of [['5001', 400_000], ['5002', 800_000], ['5003', 600_000]] as const) {
      const f = facts4711({ invoiceNo: no, ocr: undefined, totalOre: total, netOre: total * 0.8, vatOre: total * 0.2 });
      const { documentId } = await registerDocument(db, store, IDS.alfa, { filename: `${no}.pdf`, mime: 'application/pdf', channel: 'email', bytes: Buffer.from(`%PDF-${no}`) }, 't');
      const { invoiceId } = await registerInvoice(db, IDS.alfa, documentId, f, sources4711(f), 't');
      const p = await propose(db, ledger, IDS.alfa, invoiceId, 't');
      expect(p.decision.outcome).toBe('consultant');
      const v = (await owner.query('SELECT version FROM invoices WHERE id = $1', [invoiceId])).rows[0].version;
      results.push(await approve(db, ERIK, IDS.alfa, p.proposalId, { expectedVersion: v, account: 6110 }));
      await outbox();
    }
    expect(results.map((r) => r.suggestedRule != null)).toEqual([false, false, true]);
    const rv = (await owner.query('SELECT account, vat_rate, limit_ore, mode, approved_by FROM rule_versions')).rows;
    expect(rv).toEqual([{ account: 6110, vat_rate: '25', limit_ore: '1000000', mode: 'suggest', approved_by: null }]);
  });
});

/* ---------- Inbetalningar på kundfakturor ---------- */

const custInv = (number: string, customer: string, balanceOre: number, ocr: string | null = null) =>
  ({ number, customer, date: '2026-11-20', dueDate: '2026-12-20', currency: 'SEK', totalOre: balanceOre, balanceOre, sent: true, paidDate: null, ocr });

describe('inbetalningar från kunder', () => {
  it('matchar på OCR, namn och belopp', () => {
    const open = [
      { number: '1043', customer: 'Kund & Co AB', ocr: '104305', balanceOre: 2_500_000, dueDate: '2026-12-20' },
      { number: '1044', customer: 'Byggare Berg AB', ocr: null, balanceOre: 2_500_000, dueDate: '2026-12-22' },
      { number: '1045', customer: 'Ensam AB', ocr: null, balanceOre: 990_000, dueDate: '2026-12-22' },
    ];
    const m = (text: string, amountOre: number, reference?: string) => matchBankLine({ date: '2026-12-09', amountOre, text, reference }, { payables: [], receipts: [], rules: [], receivables: open });
    expect(m('BG INBET', 2_500_000, '104305')).toMatchObject({ kind: 'customer_payment', invoiceNumber: '1043', sure: true });
    expect(m('BYGGARE BERG AB', 2_500_000)).toMatchObject({ kind: 'customer_payment', invoiceNumber: '1044', sure: true });
    expect(m('Faktura 1044', 2_500_000)).toMatchObject({ invoiceNumber: '1044', sure: true });
    expect(m('INSATTNING', 2_500_000)).toMatchObject({ kind: 'none', why: 'Flera kundfakturor har samma belopp' });
    expect(m('INSATTNING', 990_000)).toMatchObject({ kind: 'customer_payment', invoiceNumber: '1045', sure: false });
    expect(m('INSATTNING', 100)).toMatchObject({ kind: 'none' });
  });

  it('registrerar säkra inbetalningar i Fortnox utan dubbletter, och förslag efter beslut', async () => {
    ledger.customers.unpaid.push(custInv('1043', 'Kund & Co AB', 2_500_000, '104305'), custInv('1045', 'Ensam AB', 990_000));
    const open = async () => (await ledger.customerInvoices('2026-01-01')).unpaid.map((x) => ({ number: x.number, customer: x.customer, ocr: x.ocr, balanceOre: x.balanceOre, dueDate: x.dueDate }));
    const r = await importStatement(db, ERIK, IDS.alfa, { filename: 'in.csv', bytes: csv(['2026-12-09;BG INBET;104305;25 000,00', '2026-12-10;INSATTNING;;4 000,00']) },
      { today: '2026-12-10', receivables: await open() });
    expect(r.matched.customerPayments).toBe(1);
    // Inbetalningen registreras men svaret uteblir. Utkorgen hittar den, ingen andra registrering.
    ledger.failNextCustomerPayment = true;
    await outbox();
    await outbox();
    expect(ledger.customerPayments).toEqual([{ number: '1', invoiceNumber: '1043', amountOre: 2_500_000, date: '2026-12-09', booked: true }]);
    expect((await byText('BG INBET')).status).toBe('booked');

    // 4 000 kr utan namn och OCR: ingen säker träff. Delbetalning av faktura 1045 efter beslut.
    const t = await byText('INSATTNING');
    expect(t.status).toBe('awaiting_review');
    await expect(decideBankTransaction(db, ERIK, IDS.alfa, t.id, t.version, { action: 'customer_payment', invoiceNumber: '1043' }, { receivables: await open() })).rejects.toThrow(/inte obetald/);
    await decideBankTransaction(db, ERIK, IDS.alfa, t.id, t.version, { action: 'customer_payment', invoiceNumber: '1045' }, { receivables: await open() });
    // Det planerade beloppet räknas av, så att samma rest inte matchas två gånger.
    const t2 = (await importStatement(db, ERIK, IDS.alfa, { filename: 'in2.csv', bytes: csv(['2026-12-11;ENSAM AB;;5 900,00']) }, { today: '2026-12-11', receivables: await open() }));
    expect(t2.matched.customerPayments).toBe(1);
    await outbox();
    expect(ledger.customerPayments.map((p) => [p.invoiceNumber, p.amountOre])).toEqual([['1043', 2_500_000], ['1045', 400_000], ['1045', 590_000]]);
    expect(ledger.customers.unpaid).toHaveLength(0);
  });
});

describe('leverantörsfakturor registrerade direkt i Fortnox', () => {
  const fx = (givenNumber: string, supplierName: string, balanceOre: number, ocr: string | null = null) => ({
    givenNumber, supplierNo: '9', supplierName, invoiceNo: `F${givenNumber}`, ocr, date: '2026-11-20', dueDate: '2026-12-10',
    currency: 'SEK', totalOre: balanceOre, balanceOre, booked: true,
  });

  it('en säker betalning registreras på fakturan i Fortnox, och bara en gång', async () => {
    ledger.extraPayables.push(fx('207', 'Elbolaget Norr AB', 125_000, '551200'));
    const r = await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: csv(['2026-12-09;BG ELBOLAGET NORR;551200;-1 250,00']) },
      { today: '2026-12-09', payables: await ledger.unpaidSupplierInvoices() });
    expect(r.matched.payments).toBe(1);
    expect(await byText('ELBOLAGET')).toMatchObject({ status: 'planned', invoice_id: null });
    await outbox();
    expect(ledger.payments).toEqual([{ number: '1', invoiceRef: '207', amountOre: 125_000, date: '2026-12-09', bankAccount: 1930, booked: true }]);
    expect((await byText('ELBOLAGET')).status).toBe('booked');
    // Samma belopp igen: fakturan är betald och matchas inte.
    const r2 = await importStatement(db, ERIK, IDS.alfa, { filename: 'b.csv', bytes: csv(['2026-12-10;BG ELBOLAGET NORR;551200;-1 250,00']) },
      { today: '2026-12-10', payables: await ledger.unpaidSupplierInvoices() });
    expect(r2.matched.payments).toBe(0);
  });

  it('en faktura från Bok som redan betalats i Fortnox matchas inte igen', async () => {
    await bookedInvoice();
    ledger.payments.push({ number: '50', invoiceRef: '101', amountOre: 1_000_000, date: '2026-12-08', bankAccount: 1930, booked: true });
    const r = await importStatement(db, ERIK, IDS.alfa, { filename: 'dec.csv', bytes: Buffer.from(SWEDBANK) }, { today: '2026-12-08', payables: await ledger.unpaidSupplierInvoices() });
    expect(r.matched.payments).toBe(0);
    expect((await byText('NORDISK')).status).not.toBe('planned');
    expect(ledger.payments).toHaveLength(1);
  });

  it('delbetalning efter beslut, med förslag bland kandidaterna', async () => {
    ledger.extraPayables.push(fx('208', 'Konsult Väst AB', 500_000));
    await importStatement(db, ERIK, IDS.alfa, { filename: 'a.csv', bytes: csv(['2026-12-09;OVERFORING;;-2 000,00']) }, { today: '2026-12-09', payables: await ledger.unpaidSupplierInvoices() });
    const t = await byText('OVERFORING');
    expect(t.status).not.toBe('planned');
    const cands = await matchCandidates(db, IDS.alfa, t.id, [], await ledger.unpaidSupplierInvoices());
    expect(cands).toEqual([expect.objectContaining({ id: 'fx:208', kind: 'ledger_invoice', total_ore: 500_000 })]);
    await expect(decideBankTransaction(db, ERIK, IDS.alfa, t.id, t.version, { action: 'ledger_payment', givenNumber: '999' }, { payables: await ledger.unpaidSupplierInvoices() })).rejects.toThrow(/inte obetald/);
    await decideBankTransaction(db, ERIK, IDS.alfa, t.id, t.version, { action: 'ledger_payment', givenNumber: '208' }, { payables: await ledger.unpaidSupplierInvoices() });
    await outbox();
    expect(ledger.payments.map((p) => [p.invoiceRef, p.amountOre])).toEqual([['208', 200_000]]);
    expect((await ledger.unpaidSupplierInvoices()).find((x) => x.givenNumber === '208')!.balanceOre).toBe(300_000);
  });
});

/* ---------- Saldoavstämning ---------- */

describe('bankens saldo mot bokföringen', () => {
  it('saldo vid dagens slut, äldst eller nyast först, och camt CLBD', () => {
    const l = (date: string, amountOre: number, balanceOre: number) => ({ date, amountOre, text: 'x', balanceOre });
    const asc = [l('2026-12-01', -100, 900), l('2026-12-01', 500, 1400), l('2026-12-03', -400, 1000)];
    expect(dayEndBalances(asc)).toEqual([{ date: '2026-12-01', balanceOre: 1400 }, { date: '2026-12-03', balanceOre: 1000 }]);
    expect(dayEndBalances([...asc].reverse())).toEqual([{ date: '2026-12-01', balanceOre: 1400 }, { date: '2026-12-03', balanceOre: 1000 }]);
    // Saldona går inte ihop: inga saldon hellre än fel.
    expect(dayEndBalances([l('2026-12-01', -100, 900), l('2026-12-02', 500, 1500)])).toEqual([]);
    expect(parseStatement(Buffer.from(SWEDBANK)).balances.at(-1)).toEqual({ date: '2026-12-08', balanceOre: 5_210_000 });
    const camt = CAMT.replace('<Ntry>', '<Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="SEK">52100.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-31</Dt></Dt></Bal><Ntry>');
    expect(parseCamt053(camt).balances).toEqual([{ date: '2026-12-31', balanceOre: 5_210_000 }]);
  });

  it('skillnaden förklaras av bankrader som inte är bokförda', async () => {
    ledger.years = [{ id: '2026', from: '2026-01-01', to: '2026-12-31' }];
    ledger.accountPlan = { 2026: [{ number: 1930, name: 'Företagskonto', ibOre: 6_000_000, sru: null }, { number: 2081, name: 'Aktiekapital', ibOre: -6_000_000, sru: null }] };
    ledger.yearVoucherList = [{ externalId: 'A1', date: '2026-12-02', description: 'Clas Ohlson', referenceType: 'MANUAL',
      rows: [{ account: 5410, debitOre: 24_900, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 24_900 }] }];
    await (await startLedgerSync(db, ledger, 't', IDS.alfa)).done;
    const r = await importStatement(db, ERIK, IDS.alfa, { filename: 'dec.csv', bytes: Buffer.from(SWEDBANK) }, { today: '2026-12-08' });
    expect(r.balances).toBe(4);
    const c = await withClients(db, [IDS.alfa], (tx) => bankBalanceCheck(tx, 1930));
    // Banken 52 100 kr, bokföringen 60 000 − 249 = 59 751 kr. Tre bankrader (−10 474 kr) är inte bokförda.
    // Clas Ohlson är redan bokförd i Fortnox (A1) och paras med verifikationen, så den räknas inte som obokad.
    expect(c).toMatchObject({ date: '2026-12-08', bankOre: 5_210_000, ledgerOre: 5_975_100, differenceOre: -765_100 });
    expect(c!.unbooked.ore + c!.notInCopy.ore).toBe(-1_047_400);
    expect(c!.unexplainedOre).toBe(-765_100 + 1_047_400);
    expect((await owner.query("SELECT status, ledger_voucher FROM bank_transactions WHERE text = 'CLAS OHLSON 204'")).rows[0]).toEqual({ status: 'in_ledger', ledger_voucher: 'A1' });
    expect(bankCheck(c, '2026-12-09').level).toBe('fail');
  });
});
