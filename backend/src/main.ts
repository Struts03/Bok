import { buildApp } from './api/server.js';
import { AnthropicExtractor } from './extraction/llm.js';
import { TesseractOcr } from './extraction/ocr.js';
import { ExtractionWorker } from './extraction/worker.js';
import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { FortnoxLedger } from './fortnox/adapter.js';
import { TokenCipher } from './fortnox/crypto.js';
import { FortnoxHttp } from './fortnox/http.js';
import { FortnoxOAuth } from './fortnox/oauth.js';
import { DbTokenProvider } from './fortnox/tokens.js';
import { MemoryLedger } from './ledger/memory.js';
import { startLedgerSync } from './services/ledger-copy.js';
import { importFortnoxInbox } from './services/fortnox-inbox.js';
import { demoCustomerInvoices, demoLedgerHistory, demoVoucherHistory } from './ledger/demo-history.js';
import type { LedgerPort } from './ledger/port.js';
import { OutboxWorker } from './outbox/worker.js';
import { reconcileBank } from './services/bank.js';
import { openReceivables } from './services/receivables.js';
import { ledgerPayables } from './services/payables.js';
import { LocalDocumentStore } from './storage/documents.js';

function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Miljövariabeln ${name} saknas (se .env.example)`);
  return v;
}

// I drift: kör nya migreringar som databasens ägare innan appen startar.
if (process.env.MIGRATE_ON_START === '1') {
  const ran = await migrate(env('DATABASE_URL_OWNER'));
  console.log(ran.length ? `Migreringar: ${ran.join(', ')}` : 'Databasen är uppdaterad');
}
const db = createPool(env('DATABASE_URL'));
const store = new LocalDocumentStore(process.env.DOCUMENT_DIR ?? './data/documents');
const cipher = new TokenCipher(env('TOKEN_ENC_KEY'));
const oauth = process.env.FORTNOX_CLIENT_ID
  ? new FortnoxOAuth({ clientId: env('FORTNOX_CLIENT_ID'), clientSecret: env('FORTNOX_CLIENT_SECRET'), redirectUri: env('FORTNOX_REDIRECT_URI'), pkceSecret: env('TOKEN_ENC_KEY'), serviceAccount: process.env.FORTNOX_SERVICE_ACCOUNT === '1' })
  : undefined;

// En Fortnox-koppling per klient, så att varje klients rate limit räknas för sig.
const ledgers = new Map<string, LedgerPort>();
// LEDGER=memory: en demohuvudbok i minnet i stället för Fortnox, för att prova produkten lokalt.
const memory = process.env.LEDGER === 'memory';
if (memory) console.warn('LEDGER=memory: inget bokförs i Fortnox. Bara för demo.');
function ledgerFor(clientId: string): LedgerPort {
  if (memory) {
    let l = ledgers.get(clientId);
    if (!l) {
      const m = new MemoryLedger();
      m.history = demoLedgerHistory();
      m.voucherHist = demoVoucherHistory();
      m.customers = demoCustomerInvoices();
      ledgers.set(clientId, (l = m));
    }
    return l;
  }
  if (!oauth) throw new Error('Fortnox är inte konfigurerat (FORTNOX_CLIENT_ID saknas)');
  let l = ledgers.get(clientId);
  if (!l) {
    l = new FortnoxLedger(new FortnoxHttp(new DbTokenProvider(db, cipher, oauth, clientId)));
    ledgers.set(clientId, l);
  }
  return l;
}

// LLM-steget är valfritt. Utan det tolkas bara textlagret, och inget går automatiskt (två metoder krävs).
const llm = process.env.LLM_PROVIDER === 'anthropic'
  ? new AnthropicExtractor({ model: process.env.LLM_MODEL || undefined, effort: (process.env.LLM_EFFORT as 'low' | 'medium' | 'high' | undefined) || undefined })
  : undefined;
// OCR för foton och inskannade PDF:er, om Tesseract finns (det gör det i Docker-avbilden). OCR=off stänger av.
const ocr = process.env.OCR !== 'off' && (await TesseractOcr.available()) ? new TesseractOcr() : undefined;
if (process.env.OCR !== 'off' && !ocr) console.warn('Tesseract med svenska saknas: foton läses bara av LLM-steget och går alltid till granskning.');
const extraction = new ExtractionWorker(db, store, ledgerFor, { llm, ocr });

// Underlag via e-post: båda måste vara satta. Se DRIFT.md.
const inbound = process.env.INBOUND_EMAIL_DOMAIN && process.env.INBOUND_EMAIL_SECRET
  ? { domain: process.env.INBOUND_EMAIL_DOMAIN, secret: process.env.INBOUND_EMAIL_SECRET }
  : undefined;
if (inbound && inbound.secret.length < 24) throw new Error('INBOUND_EMAIL_SECRET måste vara minst 24 tecken');

const devAuth = process.env.DEV_AUTH === '1';
if (devAuth) console.warn('DEV_AUTH=1: rubriken x-user-id godtas. Aldrig i drift.');
const app = buildApp({
  db, store, ledgerFor, oauth, cipher, stateSecret: env('TOKEN_ENC_KEY'), extraction,
  devAuth, inbound, secureCookies: process.env.SECURE_COOKIES !== '0',
});
const worker = new OutboxWorker(db, ledgerFor, store);

// Bankmatchning var femte minut: kvitton som kommit in kopplas till sina bankrader,
// och kunden får en fråga när ett kvitto saknats för länge.
const BANK_EVERY_MS = 5 * 60_000;
let lastBank = 0;
async function bankRound() {
  if (Date.now() - lastBank < BANK_EVERY_MS) return;
  lastBank = Date.now();
  const due = await db.query('SELECT client_id FROM clients_with_open_bank_transactions($1)', [200]);
  for (const { client_id } of due.rows) {
    let lockedThrough: string | null = null;
    try {
      lockedThrough = await ledgerFor(client_id).lockedThrough();
    } catch {
      // Fortnox inte kopplat: Fortnox stoppar ändå en bokning i låst period.
    }
    await reconcileBank(db, client_id, 'bankmatchning', { lockedThrough, receivables: await openReceivables(db, ledgerFor(client_id), client_id), payables: await ledgerPayables(ledgerFor(client_id)) });
  }
}

// Boks kopia av huvudboken hålls färsk: var tolfte timme för varje bolag med Fortnox kopplat.
const SYNC_EVERY_MS = 60 * 60_000;
let lastSyncRound = 0;
async function ledgerSyncRound() {
  if (Date.now() - lastSyncRound < SYNC_EVERY_MS) return;
  lastSyncRound = Date.now();
  const stale = (await db.query("SELECT client_id FROM clients_needing_ledger_sync('12 hours')")).rows as Array<{ client_id: string }>;
  for (const { client_id } of stale) {
    await startLedgerSync(db, ledgerFor(client_id), 'automatisk hämtning', client_id).then((r) => r.done).catch((e) => console.error('Hämtning av bokföringen:', (e as Error).message));
  }
}

// Fortnox inkorg: nya underlag hämtas var tionde minut.
const INBOX_EVERY_MS = 60_000;
let lastInboxRound = 0;
async function inboxRound() {
  if (Date.now() - lastInboxRound < INBOX_EVERY_MS) return;
  lastInboxRound = Date.now();
  const due = (await db.query("SELECT client_id FROM clients_needing_inbox_check('10 minutes')")).rows as Array<{ client_id: string }>;
  for (const { client_id } of due) {
    await importFortnoxInbox(db, store, ledgerFor(client_id), client_id)
      .then((r) => r.imported && console.log(`Fortnox inkorg: ${r.imported} nya underlag`))
      .catch((e) => console.error('Fortnox inkorg:', (e as Error).message));
  }
}

let running = false;
const timer = setInterval(async () => {
  if (running) return;
  running = true;
  try {
    await extraction.runOnce();
    await worker.runOnce();
    await bankRound();
    await ledgerSyncRound();
    await inboxRound();
  } catch (e) {
    console.error('Bakgrundsjobb:', (e as Error).message);
  } finally {
    running = false;
  }
}, 2000);

const port = Number(process.env.PORT ?? 3000);
app.listen({ port, host: '0.0.0.0' }).then(() => console.log(`Backend lyssnar på :${port}`));

// Vid omstart: sluta ta nya jobb och vänta på det som pågår. Utkorgen tål avbrott, men det här är snällare.
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, async () => {
    clearInterval(timer);
    for (let i = 0; running && i < 100; i++) await new Promise((r) => setTimeout(r, 100));
    await app.close();
    await db.end();
    process.exit(0);
  });
}
