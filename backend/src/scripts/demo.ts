/**
 * DEMO: fyller databasen med en syntetisk byrå, två klienter, två konsulter och några underlag.
 * Kör: npm run demo   (kräver DATABASE_URL_OWNER och DATABASE_URL)
 * Inga riktiga företag eller personer. Org.nr och bankgiro är påhittade men har rätt kontrollsiffra.
 */
import pg from 'pg';
import { setPassword } from '../auth/sessions.js';
import { migrate } from '../db/migrate.js';
import { createPool, withClients } from '../db/pool.js';
import { askCustomer } from '../services/customer.js';
import { AnthropicExtractor } from '../extraction/llm.js';
import { TesseractOcr } from '../extraction/ocr.js';
import { ExtractionWorker } from '../extraction/worker.js';
import { MemoryLedger } from '../ledger/memory.js';
import { approve, registerDocument } from '../services/invoices.js';
import { approveBankRule, importStatement, proposeBankRule } from '../services/bank.js';
import { createCard } from '../services/cards.js';
import { OutboxWorker } from '../outbox/worker.js';
import { approveRuleVersion, createSupplier, proposeRuleVersion } from '../services/rules.js';
import { LocalDocumentStore } from '../storage/documents.js';
import { invoicePdf as pdfFor, receiptPdf, receiptPng, scannedPdf, type InvoiceSpec } from '../../test/fixtures/pdfs.js';

const invoicePdf = (o: InvoiceSpec = {}) => pdfFor({ buyerOrgnr: '559100-1002', ...o });

const OWNER = process.env.DATABASE_URL_OWNER!;
const APP = process.env.DATABASE_URL!;
const PASSWORD = process.env.DEMO_PASSWORD ?? 'demo-losenord-2026';
const FIRM = '0d000000-0000-4000-8000-000000000001';
const ALFA = '0d000000-0000-4000-8000-0000000000a1';
const BETA = '0d000000-0000-4000-8000-0000000000b1';
const ERIK = { id: '0d000000-0000-4000-8000-0000000000e1', name: 'Erik Holm' };
const SARA = { id: '0d000000-0000-4000-8000-0000000000e2', name: 'Sara Nyberg' };
// Kunden: ägaren av Klient Alfa AB. Ser bara kundappen.
const ANNA = { id: '0d000000-0000-4000-8000-0000000000c1', name: 'Anna Lind' };

if (!OWNER || !APP) throw new Error('Sätt DATABASE_URL_OWNER och DATABASE_URL');
await migrate(OWNER);
const owner = new pg.Client({ connectionString: OWNER });
await owner.connect();
if ((await owner.query('SELECT 1 FROM firms WHERE id = $1', [FIRM])).rowCount) {
  console.log('Demobyrån finns redan. Logga in som erik@demo.test, sara@demo.test eller anna@demo.test (kund).');
  await owner.end();
  process.exit(0);
}
await owner.query(`
  INSERT INTO firms (id, name) VALUES ('${FIRM}', 'Demobyrån Redovisning AB');
  INSERT INTO clients (id, firm_id, name, orgnr) VALUES
    ('${ALFA}', '${FIRM}', 'Klient Alfa AB', '559100-1002'),
    ('${BETA}', '${FIRM}', 'Beta Bygg & Montage AB', '559100-2000');
  INSERT INTO users (id, firm_id, name, email) VALUES
    ('${ERIK.id}', '${FIRM}', '${ERIK.name}', 'erik@demo.test'),
    ('${SARA.id}', '${FIRM}', '${SARA.name}', 'sara@demo.test'),
    ('${ANNA.id}', '${FIRM}', '${ANNA.name}', 'anna@demo.test');
  INSERT INTO assignments VALUES ('${ERIK.id}', '${ALFA}', 'konsult'), ('${ERIK.id}', '${BETA}', 'konsult'), ('${SARA.id}', '${ALFA}', 'granskare'),
    ('${ANNA.id}', '${ALFA}', 'kund');
  -- Demohuvudboken i minnet räknas som kopplad, så att historiken från "Fortnox" går att läsa.
  INSERT INTO ledger_connections (client_id, provider) VALUES ('${ALFA}', 'fortnox'), ('${BETA}', 'fortnox');
`);
await owner.end();

const db = createPool(APP);
await setPassword(db, ERIK.id, PASSWORD);
await setPassword(db, SARA.id, PASSWORD);
await setPassword(db, ANNA.id, PASSWORD);

// En leverantör med godkänd regel i läge auto, en utan regel.
const nordisk = await createSupplier(db, ERIK, ALFA, { orgnr: '556677-8899', name: 'Nordisk Kontorsservice AB', bankgiro: '5555-1238' });
const rv = await proposeRuleVersion(db, ERIK, ALFA, nordisk, { account: 6110, vatRate: 25, limitOre: 2_000_000, mode: 'suggest' });
await approveRuleVersion(db, SARA, ALFA, rv.ruleVersionId, 'auto');
await createSupplier(db, ERIK, ALFA, { orgnr: '556600-1235', name: 'Fjällkraft El AB', bankgiro: '5555-1238' });
// Ett kreditkort bredvid bankkortet: köpen bokförs på 2890 och fakturan betalas från företagskontot.
const eurocard = (await createCard(db, ERIK, ALFA, { name: 'Eurocard', last4: '4417', kind: 'credit', account: 2890, paymentPattern: 'EUROCARD' })).id;

const store = new LocalDocumentStore(process.env.DOCUMENT_DIR ?? './data/documents');
const docs: Array<[string, Buffer]> = [
  ['nordisk_4711.pdf', await invoicePdf()],
  ['nordisk_4790.pdf', await invoicePdf({ invoiceNo: '4790', invoiceDate: '2026-11-18', dueDate: '2026-12-18', rows: [['Skrivarpapper A4, 20 kartonger', '2 360,00']], net: '2 360,00', vat: [['Moms 25 %', '590,00']], total: '2 950,00', ocr: '47900018' })],
  ['fjallkraft_20931.pdf', await invoicePdf({ seller: 'Fjällkraft El AB', sellerOrgnr: '556600-1235', invoiceNo: '20931', invoiceDate: '2026-11-20', dueDate: '2026-12-20', rows: [['Elinstallation kontor, 6 tim', '4 920,00']], net: '4 920,00', vat: [['Moms 25 %', '1 230,00']], total: '6 150,00', ocr: '209310045' })],
  ['nordisk_kredit_K88.pdf', await invoicePdf({ title: 'KREDITFAKTURA', invoiceNo: 'K-88', creditFor: '4711', invoiceDate: '2026-11-22', rows: [['Retur kaffe och te', '1 600,00']], net: '1 600,00', vat: [['Moms 25 %', '400,00']], total: '1 600,00' })],
  // Nytt bankgiro jämfört med leverantörsregistret: ska blockeras tills någon ringt och kontrollerat.
  ['nordisk_4802.pdf', await invoicePdf({ invoiceNo: '4802', invoiceDate: '2026-11-25', dueDate: '2026-12-25', rows: [['Kontorsstolar, 2 st', '7 200,00']], net: '7 200,00', vat: [['Moms 25 %', '1 800,00']], total: '9 000,00', bankgiro: '5050-1055', ocr: '48020015' })],
  ['paminnelse_fjallkraft.pdf', await invoicePdf({ title: 'PÅMINNELSE', seller: 'Fjällkraft El AB', sellerOrgnr: '556600-1235', invoiceNo: '20877' })],
  ['skannad_kvitto.pdf', await scannedPdf()],
];
// Kreditfakturan ovan har medvetet fel summa (netto + moms ≠ totalt), för att visa en blockering.
for (const [filename, bytes] of docs) await registerDocument(db, store, ALFA, { filename, mime: 'application/pdf', channel: 'email', bytes }, 'e-post');
// Ett kvitto som Anna lagt ut för själv: bokförs som verifikation mot utlägg (2893) när kontot är valt.
await registerDocument(db, store, ALFA, { filename: 'kvitto_hornets.pdf', mime: 'application/pdf', channel: 'upload', bytes: await receiptPdf(), paidWith: 'own_money' }, ANNA.name);
// Ett kortköp med kvitto: kopplas till sin bankrad när kontoutdraget läses in.
await registerDocument(db, store, ALFA, {
  filename: 'kvitto_kontorsgiganten.jpg.pdf', mime: 'application/pdf', channel: 'photo', paidWith: 'company_card',
  bytes: await receiptPdf({ seller: 'Kontorsgiganten Sverige AB', sellerOrgnr: '556900-1109', receiptNo: '7731', date: '2026-12-02', rows: [['Whiteboardpennor 12 st', '189,00'], ['Pärmar A4 10 st', '409,00']], total: '598,00', vat: '119,60', net: '478,40' }),
}, ANNA.name);
// Ett köp med kreditkortet: kopplas till sin rad när kortets utdrag läses in.
await registerDocument(db, store, ALFA, {
  filename: 'kvitto_kontorsgiganten_skrivare.pdf', mime: 'application/pdf', channel: 'photo', paidWith: 'company_card', cardId: eurocard,
  bytes: await receiptPdf({ seller: 'Kontorsgiganten Sverige AB', sellerOrgnr: '556900-1109', receiptNo: '7790', date: '2026-12-03', rows: [['Laserskrivare HL-2350', '1 245,00']], total: '1 245,00', vat: '249,00', net: '996,00' }),
}, ANNA.name);
// Ett fotat kvitto (bild, inte PDF): läses med OCR om Tesseract finns.
try {
  await registerDocument(db, store, ALFA, {
    filename: 'IMG_2214.png', mime: 'image/png', channel: 'photo', paidWith: 'own_money',
    bytes: await receiptPng({ seller: 'Norrby Bygg & Trä AB', sellerOrgnr: '556812-3458', receiptNo: '30418', date: '2026-12-05', rows: [['Reglar 45x95, 6 st', '354,00'], ['Träskruv 5x80', '125,00']], total: '479,00', vat: '95,80', net: '383,20' }),
  }, ANNA.name);
} catch {
  console.log('   (pdftoppm saknas, inget fotat kvitto i demon)');
}

const ledger = new MemoryLedger();
const llm = process.env.LLM_PROVIDER === 'anthropic' ? new AnthropicExtractor({ model: process.env.LLM_MODEL || undefined }) : undefined;
const ocr = (await TesseractOcr.available()) ? new TesseractOcr() : undefined;
const worker = new ExtractionWorker(db, store, () => ledger, { llm, ocr });
// Sex veckors historik i skuggläge, så att sidan Utfall har något att visa. Hörnets granskas i tre
// veckor och får sedan en automatisk regel. Kontorsgigantens regel föreslår bara men har stämt varje
// gång. Norrby saknar regel och konteras för hand.
const hornets = await createSupplier(db, ERIK, ALFA, { orgnr: '556720-4416', name: 'Hörnets Järn & Färg AB' });
const kontor = await createSupplier(db, ERIK, ALFA, { orgnr: '556900-1109', name: 'Kontorsgiganten Sverige AB' });
await createSupplier(db, ERIK, ALFA, { orgnr: '556812-3458', name: 'Norrby Bygg & Trä AB' });
const hornetsRule = await proposeRuleVersion(db, ERIK, ALFA, hornets, { account: 5410, vatRate: 25, limitOre: 500_000, mode: 'suggest' });
await proposeRuleVersion(db, ERIK, ALFA, kontor, { account: 5460, vatRate: 25, limitOre: 300_000, mode: 'suggest' });
const SELLERS = {
  hornets: { seller: 'Hörnets Järn & Färg AB', sellerOrgnr: '556720-4416', rows: [['Skruv 5x50, 200 st', 16900], ['Målartejp 3 st', 13500], ['Spackel 1 l', 11900], ['Pensel 50 mm', 8900], ['Silikon vit', 20000]] },
  kontor: { seller: 'Kontorsgiganten Sverige AB', sellerOrgnr: '556900-1109', rows: [['Kopieringspapper A4, 5 pkt', 31500], ['Pärmar A4 10 st', 40900], ['Bläckpatron svart', 44900], ['Post-it 12 block', 15900]] },
  norrby: { seller: 'Norrby Bygg & Trä AB', sellerOrgnr: '556812-3458', rows: [['Reglar 45x95, 6 st', 35400], ['Träskruv 5x80', 12500], ['OSB-skiva 12 mm', 28900], ['Vinkeljärn 10 st', 9900]] },
} as const;
const kr2 = (ore: number) => `${String(Math.floor(ore / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')},${String(ore % 100).padStart(2, '0')}`;
let histNo = 41000;
// Historiken tolkas som om LLM-steget varit på och överens med textlagret. Utan det går inget
// automatiskt i demon, eftersom två metoder krävs.
const histWorker = new ExtractionWorker(db, store, () => ledger, { requireTwoMethods: false });
const history: Array<{ invoiceId: string; at: Date }> = [];
async function past(who: keyof typeof SELLERS, weeksAgo: number, dayInWeek: number, pick: number[], account?: number) {
  const s = SELLERS[who];
  const rows = pick.map((i) => s.rows[i % s.rows.length]!);
  const total = rows.reduce((n, r) => n + r[1], 0);
  const net = Math.round(total / 1.25);
  const at = new Date(Date.UTC(2026, 11, 7 - 7 * weeksAgo + dayInWeek, 9 + (histNo % 7), 12));
  const date = new Date(at.getTime() - 86_400_000).toISOString().slice(0, 10);
  const bytes = await receiptPdf({ seller: s.seller, sellerOrgnr: s.sellerOrgnr, receiptNo: String(histNo++), date, rows: rows.map(([t, o]) => [t, kr2(o)]), total: kr2(total), vat: kr2(total - net), net: kr2(net) });
  const { documentId } = await registerDocument(db, store, ALFA, { filename: `kvitto_${who}_${histNo}.pdf`, mime: 'application/pdf', channel: weeksAgo % 2 ? 'photo' : 'email', bytes, paidWith: 'company_card' }, ANNA.name);
  const r = await histWorker.process(documentId, ALFA);
  if (r.status !== 'invoice') return;
  const inv = await withClients(db, [ALFA], async (tx) => (await tx.query(
    'SELECT i.version, i.status, (SELECT id FROM proposals p WHERE p.invoice_id = i.id ORDER BY created_at DESC LIMIT 1) AS proposal FROM invoices i WHERE i.id = $1', [r.invoiceId],
  )).rows[0]);
  if (inv.status === 'awaiting_review') await approve(db, SARA, ALFA, inv.proposal, { expectedVersion: inv.version, ...(account ? { account } : {}) });
  history.push({ invoiceId: r.invoiceId, at });
}
for (const w of [6, 5, 4]) {
  await past('hornets', w, 0, [w, w + 1]);
  await past('kontor', w, 1, [w]);
  await past('norrby', w, 2, [w, w + 2], 5410);
  if (w === 5) await past('hornets', w, 3, [w + 2]);
}
// Efter tre veckor utan ändring godkänner Sara Hörnets regel som automatisk.
await approveRuleVersion(db, SARA, ALFA, hornetsRule.ruleVersionId, 'auto');
for (const w of [3, 2, 1]) {
  await past('hornets', w, 0, [w, w + 3]);
  await past('hornets', w, 3, [w + 1]);
  await past('kontor', w, 1, [w + 1, w + 2]);
  await past('norrby', w, 2, [w + 1], 5410);
}
{
  const ow = new OutboxWorker(db, () => ledger, store, { reconcileGraceMs: 0 });
  for (let i = 0; i < 20 && (await ow.runOnce()) > 0; i++);
}
{
  // Datera tillbaka historiken (som ägaren, inom bolagets radnivåsäkerhet).
  const o = new pg.Client({ connectionString: OWNER });
  await o.connect();
  await o.query("SELECT set_config('app.client_ids', $1, false)", [ALFA]);
  for (const h of history) {
    await o.query('UPDATE invoices SET created_at = $2 WHERE id = $1', [h.invoiceId, h.at]);
    await o.query('UPDATE documents SET received_at = $2 WHERE id = (SELECT document_id FROM invoices WHERE id = $1)', [h.invoiceId, h.at]);
    await o.query('UPDATE proposals SET created_at = $2 WHERE invoice_id = $1', [h.invoiceId, h.at]);
    await o.query("UPDATE booking_intents SET created_at = $2::timestamptz + interval '20 minutes', state_changed_at = $2::timestamptz + interval '25 minutes' WHERE invoice_id = $1", [h.invoiceId, h.at]);
  }
  await o.end();
  console.log('   historik:', history.length, 'kvitton över sex veckor');
}

for (const r of await worker.runOnce(20)) console.log('  ', r.status, 'outcome' in r ? r.outcome ?? '' : 'reason' in r ? r.reason : '');

// Faktura 4711 godkänns och bokförs, så att betalningen i kontoutdraget har något att matcha mot.
const f4711 = await withClients(db, [ALFA], async (tx) => (await tx.query(
  "SELECT i.id, i.version, i.status, (SELECT id FROM proposals p WHERE p.invoice_id = i.id ORDER BY created_at DESC LIMIT 1) AS proposal FROM invoices i WHERE invoice_no = '4711'",
)).rows[0]);
if (f4711?.status === 'awaiting_review') await approve(db, SARA, ALFA, f4711.proposal, { expectedVersion: f4711.version, account: 6110 });
await new OutboxWorker(db, () => ledger, store, { reconcileGraceMs: 0 }).runOnce();

// Bankregel för avgifter, godkänd av en kollega.
const avgift = await proposeBankRule(db, ERIK, ALFA, { pattern: 'AVGIFT', direction: 'out', account: 6570, vatRate: 0 });
await approveBankRule(db, SARA, ALFA, avgift.id);
// Kontoutdrag från internetbanken (Swedbanks CSV-format, syntetiskt).
const statement = [
  '* Transaktioner Period 2026-11-27 – 2026-12-06',
  'Radnummer,Clearingnummer,Kontonummer,Produkt,Valuta,Bokföringsdag,Transaktionsdag,Valutadag,Referens,Beskrivning,Belopp,Bokfört saldo',
  '1,8327,9 123 456-7,Företagskonto,SEK,2026-12-06,2026-12-05,2026-12-06,,EGEN OVERFORING SPARKONTO,"-5 000,00","118 412,60"',
  '2,8327,9 123 456-7,Företagskonto,SEK,2026-12-05,2026-12-05,2026-12-05,,SWISH 0701234567,"-1 250,00","123 412,60"',
  '3,8327,9 123 456-7,Företagskonto,SEK,2026-12-04,2026-12-02,2026-12-04,,KONTORSGIGANTEN 112,"-598,00","124 662,60"',
  '4,8327,9 123 456-7,Företagskonto,SEK,2026-12-03,2026-12-03,2026-12-03,47110012,BG 5555-1238 NORDISK KONTORS,"-10 000,00","125 260,60"',
  '5,8327,9 123 456-7,Företagskonto,SEK,2026-12-02,2026-12-02,2026-12-02,,KUND & CO AB FAKTURA 1043,"25 000,00","135 260,60"',
  '6,8327,9 123 456-7,Företagskonto,SEK,2026-12-01,2026-12-01,2026-12-01,,PRIS ENL SPEC AVGIFT,"-125,00","110 260,60"',
  '7,8327,9 123 456-7,Företagskonto,SEK,2026-11-30,2026-11-30,2026-11-30,,RANTA,"12,40","110 385,60"',
  '8,8327,9 123 456-7,Företagskonto,SEK,2026-11-28,2026-11-27,2026-11-28,,CLAS OHLSON 204,"-249,00","110 373,20"',
  '9,8327,9 123 456-7,Företagskonto,SEK,2026-11-27,2026-11-27,2026-11-27,,EUROCARD FAKTURA 2611,"-4 812,00","110 622,20"',
].join('\n')
  // Saldokolumnen tas bort: demons bokföring och kontoutdrag är påhittade var för sig och går inte ihop.
  .replace(',Bokfört saldo', '').replace(/,"[\d ]+,\d{2}"$/gm, '');
const bank = await importStatement(db, ERIK, ALFA, { filename: 'swedbank_dec.csv', bytes: Buffer.from(statement) });
console.log('   bank:', bank.added, 'rader,', JSON.stringify(bank.matched));
// Kortets utdrag (syntetiskt): ett köp med kvitto, ett utan, och inbetalningen från företagskontot.
const cardStatement = [
  'Datum;Specifikation;Belopp',
  '2026-12-04;KONTORSGIGANTEN 112;-1 245,00',
  '2026-12-02;ADOBE *CREATIVE CLOUD;-299,00',
  '2026-11-29;INBETALNING TACK;4 812,00',
].join('\n');
const kort = await importStatement(db, ERIK, ALFA, { filename: 'eurocard_dec.csv', bytes: Buffer.from(cardStatement) }, { cardId: eurocard });
console.log('   eurocard:', kort.added, 'rader,', JSON.stringify(kort.matched));
await new OutboxWorker(db, () => ledger, store, { reconcileGraceMs: 0 }).runOnce();

// Två frågor till kunden: en om en faktura och en om det oläsliga kvittot.
const ids = await withClients(db, [ALFA], async (tx) => ({
  el: (await tx.query("SELECT id FROM invoices WHERE invoice_no = '20931'")).rows[0]?.id as string | undefined,
  kvitto: (await tx.query("SELECT id FROM documents WHERE filename = 'skannad_kvitto.pdf'")).rows[0]?.id as string | undefined,
}));
if (ids.el) await askCustomer(db, ERIK, ALFA, { invoiceId: ids.el, text: 'Fjällkraft har fakturerat 6 timmars elarbete på kontoret. Var det en reparation av något som fanns, eller nya uttag och ny belysning?' });
if (ids.kvitto) await askCustomer(db, ERIK, ALFA, { documentId: ids.kvitto, text: 'Kvittot går inte att läsa. Vad köpte du, och var det till firman? Fota gärna originalet igen om du har kvar det.' });
await db.end();
console.log(`\nKlart. Starta med LEDGER=memory SECURE_COOKIES=0 npm start och logga in på http://localhost:3000
  erik@demo.test / ${PASSWORD}   (Alfa och Beta)
  sara@demo.test / ${PASSWORD}   (Alfa)
  anna@demo.test / ${PASSWORD}   (kund på Alfa: kundappen)`);
