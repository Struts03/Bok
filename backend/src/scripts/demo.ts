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
import { ExtractionWorker } from '../extraction/worker.js';
import { MemoryLedger } from '../ledger/memory.js';
import { registerDocument } from '../services/invoices.js';
import { approveRuleVersion, createSupplier, proposeRuleVersion } from '../services/rules.js';
import { LocalDocumentStore } from '../storage/documents.js';
import { invoicePdf as pdfFor, receiptPdf, scannedPdf, type InvoiceSpec } from '../../test/fixtures/pdfs.js';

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

const ledger = new MemoryLedger();
const llm = process.env.LLM_PROVIDER === 'anthropic' ? new AnthropicExtractor({ model: process.env.LLM_MODEL || undefined }) : undefined;
const worker = new ExtractionWorker(db, store, () => ledger, { llm });
for (const r of await worker.runOnce(20)) console.log('  ', r.status, 'outcome' in r ? r.outcome ?? '' : 'reason' in r ? r.reason : '');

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
