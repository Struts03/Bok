/**
 * Kom igång: vad Bok behöver för att kunna sköta bokföringen, steg för steg, och balansräkningen
 * per förra årets bokslut som facit för Fortnox.
 */
import { audit, withClients, type Db, type Tx } from '../db/pool.js';
import { balances } from '../domain/closing.js';
import { compareFacit, parseBalanceText, parseSie, type FacitAccount, type ParsedFacit } from '../domain/openingfacit.js';
import { readTextLayer } from '../extraction/textlayer.js';
import { NotAllowedError } from './invoices.js';
import { loadYear } from './yearend.js';

type Actor = { id: string; name: string };

/** Läser en SIE-fil, en PDF med textlager eller en textfil. */
export async function parseFacitFile(filename: string, bytes: Buffer): Promise<ParsedFacit> {
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') {
    const t = await readTextLayer(bytes);
    if (t.charCount < 50) throw new NotAllowedError('PDF:en har inget textlager (inskannad). Exportera balansrapporten från Fortnox som PDF, eller skicka en SIE-fil.');
    return parseBalanceText(t.lines.map((l) => l.text));
  }
  // SIE är i regel PC8 (CP437); namnen kan bli fel men beloppen påverkas inte.
  const text = bytes.toString(/\.(se|si|sie)$/i.test(filename) ? 'latin1' : 'utf8');
  return parseSie(text) ?? parseBalanceText(text.split(/\r?\n/).map((l) => l.replace(/[;\t]/g, ' ')));
}

/** Fortnox utgående saldon för året som slutar asOf, och ingående balanser för året efter. */
async function ledgerAround(tx: Tx, asOf: string) {
  const years = (await tx.query(`SELECT year_id, to_char(from_date,'YYYY-MM-DD') AS from, to_char(to_date,'YYYY-MM-DD') AS to FROM ledger_years ORDER BY from_date`)).rows;
  const y = years.find((x) => x.to === asOf);
  const next = years.find((x) => x.from > asOf);
  const names = new Map<number, string>();
  let closing: Map<number, number> | null = null, opening: Map<number, number> | null = null;
  if (y) {
    const d = await loadYear(tx, y);
    d.accounts.forEach((a) => names.set(a.number, a.name));
    closing = balances(d.accounts, d.rows, y.to);
  }
  if (next) {
    const accts = (await tx.query('SELECT number, name, ib_ore FROM ledger_accounts WHERE year_id = $1', [next.year_id])).rows;
    accts.forEach((a) => names.has(a.number) || names.set(a.number, a.name));
    opening = new Map(accts.filter((a) => a.ib_ore != null).map((a) => [a.number, Number(a.ib_ore)]));
  }
  return { year: y ?? null, next: next ?? null, closing, opening, names };
}

export async function compareWithLedger(tx: Tx, asOf: string, accounts: FacitAccount[]) {
  const l = await ledgerAround(tx, asOf);
  if (!l.closing) return { asOf, yearInCopy: false, nextYear: l.next ? { from: l.next.from, to: l.next.to } : null, ...compareFacit(accounts, new Map(), l.opening, l.names) };
  return { asOf, yearInCopy: true, nextYear: l.next ? { from: l.next.from, to: l.next.to } : null, ...compareFacit(accounts, l.closing, l.opening, l.names) };
}

export async function previewFacit(db: Db, clientId: string, f: { filename: string; bytes: Buffer; asOf: string }) {
  const parsed = await parseFacitFile(f.filename, f.bytes);
  if (!parsed.accounts.length) throw new NotAllowedError('Hittade inga konton med belopp. Raderna ska börja med kontonummer, t.ex. "1930 Företagskonto 52 100,00".');
  const asOf = parsed.date ?? f.asOf;
  return withClients(db, [clientId], async (tx) => ({ parsed: { ...parsed, date: asOf }, comparison: await compareWithLedger(tx, asOf, parsed.accounts) }));
}

export async function saveFacit(db: Db, user: Actor, clientId: string, f: { asOf: string; filename: string; source: string; accounts: FacitAccount[] }) {
  return withClients(db, [clientId], async (tx) => {
    await tx.query(
      `INSERT INTO opening_facits (client_id, as_of, accounts, filename, source, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (client_id, as_of) DO UPDATE SET accounts = $3, filename = $4, source = $5, uploaded_by = $6, uploaded_at = now()`,
      [clientId, f.asOf, JSON.stringify(f.accounts), f.filename, f.source, user.name]);
    await audit(tx, { clientId, actor: user.name, entity: 'opening_facit', entityId: f.asOf, action: 'saved', data: { filename: f.filename, accounts: f.accounts.length } });
    return { ok: true };
  });
}

type Step = { key: string; title: string; status: 'done' | 'todo' | 'problem'; detail: string; href: string | null; action?: string };

/** Stegen till att Bok har allt den behöver. today styr vilket år som är "förra året". */
export async function onboardingStatus(db: Db, clientId: string, today = new Date().toISOString().slice(0, 10)) {
  return withClients(db, [clientId], async (tx) => {
    const c = (await tx.query('SELECT vat_period, bank_account, write_approval, auto_limit_ore FROM clients WHERE id = $1', [clientId])).rows[0];
    if (!c) throw new NotAllowedError('Bolaget finns inte');
    const conn = (await tx.query('SELECT connected_at FROM ledger_connections WHERE client_id = $1', [clientId])).rows[0];
    const sync = (await tx.query("SELECT max(finished_at) AS at FROM ledger_syncs WHERE status = 'done'")).rows[0].at as Date | null;
    const years = (await tx.query(`SELECT to_char(from_date,'YYYY-MM-DD') AS from, to_char(to_date,'YYYY-MM-DD') AS to FROM ledger_years ORDER BY from_date`)).rows;
    const current = years.find((y) => y.from <= today && y.to >= today);
    const prevEnd = current ? new Date(Date.parse(current.from) - 86_400_000).toISOString().slice(0, 10) : `${Number(today.slice(0, 4)) - 1}-12-31`;
    const yearStart = current?.from ?? `${today.slice(0, 4)}-01-01`;
    const facitRow = (await tx.query(`SELECT accounts, filename, uploaded_by, uploaded_at FROM opening_facits WHERE as_of = $1`, [prevEnd])).rows[0];
    const facit = facitRow ? { filename: facitRow.filename, uploadedBy: facitRow.uploaded_by, uploadedAt: facitRow.uploaded_at, ...(await compareWithLedger(tx, prevEnd, facitRow.accounts)) } : null;
    const bank = (await tx.query(
      `SELECT to_char(min(b.booking_date),'YYYY-MM-DD') AS first, to_char(greatest(max(b.booking_date), (SELECT max(period_to) FROM bank_imports WHERE card_id IS NULL)),'YYYY-MM-DD') AS last,
              to_char((SELECT min(period_from) FROM bank_imports WHERE card_id IS NULL),'YYYY-MM-DD') AS pfrom
       FROM bank_transactions b WHERE b.card_id IS NULL`)).rows[0];
    const bankFrom = [bank.pfrom, bank.first].filter(Boolean).sort()[0] as string | undefined;
    const tax = (await tx.query(`SELECT to_char(max(balance_date),'YYYY-MM-DD') AS d FROM tax_account_imports`)).rows[0].d as string | null;
    const docs = Number((await tx.query(`SELECT count(*) FROM documents WHERE received_at > now() - interval '30 days'`)).rows[0].count);
    const kr = (o: number) => `${Math.round(o / 100).toLocaleString('sv-SE')} kr`;
    const daysOld = (d: string) => Math.round((Date.parse(today) - Date.parse(d)) / 86_400_000);
    const VAT: Record<string, string> = { month: 'varje månad', quarter: 'varje kvartal', year: 'en gång per år' };

    const steps: Step[] = [
      conn || sync ? { key: 'fortnox', title: 'Fortnox är kopplat', status: 'done', detail: sync ? `Bokföringen hämtades senast ${sync.toISOString().slice(0, 10)}.` : 'Bokföringen har inte hämtats än.', href: 'avstamning' }
        : { key: 'fortnox', title: 'Koppla Fortnox', status: 'todo', detail: 'Bok läser och skriver i bokföringen genom Fortnox.', href: 'installningar', action: 'Tryck Koppla Fortnox under Bolaget.' },
      sync ? { key: 'sync', title: 'Bokföringen är hämtad', status: daysOld(sync.toISOString().slice(0, 10)) > 2 ? 'problem' : 'done', detail: `${years.length} räkenskapsår i Boks kopia.`, href: 'avstamning', action: daysOld(sync.toISOString().slice(0, 10)) > 2 ? 'Tryck Hämta nytt under Avstämning.' : undefined }
        : { key: 'sync', title: 'Hämta bokföringen', status: 'todo', detail: 'Bok gör en egen kopia av kontoplanen, ingående balanser och verifikationerna. Första gången tar några minuter.', href: 'avstamning', action: 'Tryck Hämta bokföringen under Avstämning.' },
      { key: 'settings', title: 'Inställningar för bolaget', status: c.write_approval ? 'done' : 'todo',
        detail: `Moms redovisas ${VAT[c.vat_period]}, bankkonto ${c.bank_account}${c.write_approval ? ', varje skrivning till Fortnox godkänns av dig' : ''}. Stämmer momsperioden?`,
        href: 'installningar', action: c.write_approval ? undefined : 'Kryssa i Godkänn varje skrivning till Fortnox under Bolaget.' },
      !facit ? { key: 'facit', title: `Ladda upp balansräkningen per ${prevEnd}`, status: 'todo', href: 'kom-igang',
          detail: 'Den från bokslutet, helst som SIE-fil från redovisningskonsulten, annars balansrapporten som PDF. Bok jämför den med Fortnox konto för konto.', action: 'Välj filen längre ner på den här sidan.' }
        : !facit.yearInCopy ? { key: 'facit', title: `Året som slutar ${prevEnd} saknas i Boks kopia`, status: 'problem', href: 'avstamning', detail: 'Hämta bokföringen igen. Finns året inte i Fortnox går det inte att jämföra.' }
        : facit.booksDiff ? { key: 'facit', title: `Bokföringen för året till ${prevEnd} skiljer från balansräkningen på ${facit.booksDiff} konton`, status: 'problem', href: 'kom-igang',
            detail: `Sammanlagt ${kr(facit.booksDiffOre)}. Bokslutet är troligen inte helt bokfört i Fortnox.`, action: 'Be redovisningskonsulten bokföra bokslutsverifikationerna i Fortnox, eller visa dem tabellen nedan. Hämta sedan nytt.' }
        : { key: 'facit', title: `Fortnox stämmer med balansräkningen per ${prevEnd}`, status: 'done', href: 'kom-igang', detail: `${facit.rows.length} konton kontrollerade.` },
      !facit || !facit.nextYear ? { key: 'opening', title: 'Ingående balanser för i år', status: 'todo', href: 'kom-igang', detail: 'Kontrolleras när balansräkningen är uppladdad.' }
        : facit.openingDiff ? { key: 'opening', title: `Ingående balanser ${facit.nextYear.from} skiljer på ${facit.openingDiff} konton`, status: 'problem', href: 'kom-igang',
            detail: `Sammanlagt ${kr(facit.openingDiffOre)}.`, action: facit.booksDiff ? 'Gör först föregående steg. Uppdatera sedan de ingående balanserna från föregående år i Fortnox och hämta nytt.' : 'Uppdatera de ingående balanserna från föregående år i Fortnox (funktionen finns under räkenskapsåren) och hämta nytt i Bok.' }
        : { key: 'opening', title: `Ingående balanser ${facit.nextYear.from} stämmer`, status: 'done', href: 'kom-igang', detail: 'Samma som balansräkningen, konto för konto.' },
      !bankFrom ? { key: 'bank', title: `Läs in kontoutdragen från ${yearStart}`, status: 'todo', href: 'bank', detail: 'Exportera från banken som CSV med saldokolumn, eller camt.053. Med spärren på bokförs inget förrän du godkänt det.', action: c.write_approval ? 'Läs in under Bank.' : 'Slå på spärren först (steg 3), läs sedan in under Bank.' }
        : bankFrom > yearStart ? { key: 'bank', title: `Kontoutdragen börjar ${bankFrom}, inte ${yearStart}`, status: 'problem', href: 'bank', detail: `Inläst till ${bank.last}.`, action: `Läs in kontoutdragen från ${yearStart}.` }
        : daysOld(bank.last) > 14 ? { key: 'bank', title: `Kontoutdragen når bara till ${bank.last}`, status: 'problem', href: 'bank', detail: `Inläst från ${bankFrom}.`, action: 'Läs in det senaste kontoutdraget.' }
        : { key: 'bank', title: 'Kontoutdragen är inlästa', status: 'done', href: 'bank', detail: `Från ${bankFrom} till ${bank.last}.` },
      !tax ? { key: 'tax', title: 'Klistra in skattekontot', status: 'todo', href: 'skattekonto', detail: 'Transaktionerna för året från Skatteverkets e-tjänst. Bok stämmer av dem mot 1630.', action: 'Kopiera raderna på skatteverket.se och klistra in under Skattekonto.' }
        : { key: 'tax', title: 'Skattekontot är inklistrat', status: daysOld(tax) > 35 ? 'problem' : 'done', href: 'skattekonto', detail: `Saldo till ${tax}.`, action: daysOld(tax) > 35 ? 'Klistra in de senaste raderna.' : undefined },
      { key: 'docs', title: 'Kvitton och fakturor kommer in', status: docs ? 'done' : 'todo', href: 'underlag',
        detail: docs ? `${docs} underlag de senaste 30 dagarna.` : 'Vidarebefordra kvitton och fakturor till bolagets adress under Underlag, fota kvitton i appen, eller låt dem komma till Fortnox inkorg.' },
    ];
    return { prevEnd, yearStart, steps, done: steps.filter((s) => s.status === 'done').length, facit };
  });
}
