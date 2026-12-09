/**
 * Är en månad redo för stängning? Rena funktioner över Boks kopia av bokföringen, bankraderna,
 * Boks egna underlag och skrivningar. Varje kontroll ger ett utfall med fast nyckel, konto, belopp
 * och de data den bygger på. Data som saknas eller är för gammal ger aldrig ok.
 *
 *   ok       kontrollen gick igenom
 *   block    stoppar stängningen tills det är åtgärdat
 *   explain  stoppar tills någon har skrivit en förklaring
 *   info     påverkar inte stängningen
 */
import { balances, openingDiagnosis, type AccountInfo, type LedgerEntry } from './closing.js';

export type CloseLevel = 'ok' | 'block' | 'explain' | 'info';

export interface Evidence {
  kind: 'voucher' | 'bank' | 'invoice' | 'document' | 'intent' | 'account' | 'balance' | 'sync';
  ref: string;
  date?: string;
  text?: string;
  amountOre?: number;
  /** Löpande saldo efter raden, där det hjälper att hitta var ett saldo gick fel. */
  balanceOre?: number;
}

export interface CloseFinding {
  /** Fast nyckel inom perioden, t.ex. "B2:<bankrad>" eller "I1:1355". */
  key: string;
  check: string;
  level: CloseLevel;
  title: string;
  detail?: string;
  /** Vad användaren ska göra. */
  action?: string;
  account?: number;
  amountOre?: number;
  evidence: Evidence[];
  /** Vyn i Bok där saken görs (utan bolagsprefix, t.ex. "bank"). */
  view: string;
}

export interface BankRow { id: string; date: string; amountOre: number; text: string; status: string; /** Rad på ett kortutdrag, inte bankkontot. */ card: boolean }
export interface OpenItem { id: string; date: string; text: string; amountOre?: number; status: string }
export interface OpenIntent { id: string; date: string; kind: string; state: string; text: string; amountOre: number; bankTransactionId: string | null; error: string | null }

export interface MonthCloseInput {
  period: string;            // YYYY-MM
  today: string;
  /** Räkenskapsåret som innehåller månaden, ur kopian, eller null om kopian saknas. */
  year: { from: string; to: string; accounts: AccountInfo[]; rows: LedgerEntry[]; voucherText: Map<string, string> } | null;
  prev: { from: string; to: string; accounts: AccountInfo[]; rows: LedgerEntry[]; voucherText: Map<string, string> } | null;
  /** När kopian senast hämtades klart. */
  lastSync: string | null;
  /** Senaste gången en av Boks skrivningar för månaden blev bokförd i Fortnox. */
  lastBokWrite: string | null;
  bankAccount: number;
  bank: {
    /** Senaste saldot enligt kontoutdragen till och med månadens sista dag. */
    balance: { date: string; ore: number } | null;
    /** Saldot vid slutet av senaste dagen före månaden som kontoutdragen visar. */
    opening: { date: string; ore: number } | null;
    /** Summan av bankkontots rader efter ingående saldots dag, till och med utgående saldots dag. */
    linesBetweenOre: number;
    /** Senaste dagen som kontoutdragen täcker. */
    coveredThrough: string | null;
    /** Täckningen till månadens slut är visad av utdragets period eller av rader efter månaden. Annars ett antagande. */
    coverageProven: boolean;
    coverageNote?: string;
    rows: BankRow[];
  };
  invoices: OpenItem[];
  documents: OpenItem[];
  intents: OpenIntent[];
}

export const RECONCILED_ACCOUNTS = (a: number) => a === 1930 || a === 1510 || a === 2440 || a === 1630 || (a >= 2610 && a <= 2650);

const krFmt = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 });
const kr = (ore: number) => `${krFmt.format(Math.trunc(ore / 100))} kr`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const MONTHS = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december'];

export function periodBounds(period: string) {
  const [y, m] = period.split('-').map(Number) as [number, number];
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const prevEnd = new Date(Date.UTC(y, m - 1, 0)).toISOString().slice(0, 10);
  return { from: `${period}-01`, to: `${period}-${String(last).padStart(2, '0')}`, prevEnd, label: `${MONTHS[m - 1]} ${y}` };
}

/** Konton där ett saldo under noll är normalt: ackumulerade av- och nedskrivningar och nedskrivna fordringar. */
const contraAsset = (a: number) => (a >= 1000 && a <= 1399 && (a % 10 === 8 || a % 10 === 9)) || a === 1519 || a === 1589;

export function monthCloseReview(i: MonthCloseInput) {
  const p = periodBounds(i.period);
  const out: CloseFinding[] = [];
  const add = (f: CloseFinding) => out.push(f);

  // D1. Kopian måste vara hämtad efter månadens slut och efter Boks senaste bokning för månaden.
  if (!i.year) {
    add({ key: 'D1', check: 'D1', level: 'block', title: `Bokföringen för ${p.label} är inte hämtad`, action: 'Hämta bokföringen under Avstämning.', evidence: [], view: 'avstamning' });
  } else if (!i.lastSync || i.lastSync.slice(0, 10) <= p.to) {
    add({ key: 'D1', check: 'D1', level: 'block', title: 'Bokföringen är hämtad före månadens slut',
      detail: i.lastSync ? `Senaste hämtningen ${i.lastSync.slice(0, 16).replace('T', ' ')}.` : undefined,
      action: 'Hämta bokföringen igen, så att kontrollerna räknar på hela månaden.', evidence: i.lastSync ? [{ kind: 'sync', ref: i.lastSync }] : [], view: 'avstamning' });
  } else if (i.lastBokWrite && i.lastBokWrite > i.lastSync) {
    add({ key: 'D1', check: 'D1', level: 'block', title: 'Bok har bokfört i Fortnox efter senaste hämtningen',
      action: 'Hämta bokföringen igen, så att Boks bokningar finns med i kontrollerna.', evidence: [{ kind: 'sync', ref: i.lastSync }], view: 'avstamning' });
  } else {
    add({ key: 'D1', check: 'D1', level: 'ok', title: `Bokföringen hämtad ${i.lastSync.slice(0, 10)}`, evidence: [{ kind: 'sync', ref: i.lastSync }], view: 'avstamning' });
  }

  const inMonth = <T extends { date: string }>(xs: T[]) => xs.filter((x) => x.date >= p.from && x.date <= p.to);
  const bankRows = inMonth(i.bank.rows);
  const open = bankRows.filter((r) => r.status === 'unmatched' || r.status === 'awaiting_review');
  const waitingReceipt = bankRows.filter((r) => r.status === 'awaiting_customer');
  const intents = inMonth(i.intents);

  // B2. Bankrader som ingen har avgjort.
  for (const r of open) {
    add({ key: `B2:${r.id}`, check: 'B2', level: 'block', title: `Bankrad ${r.date} ${r.text} är inte avgjord`, amountOre: r.amountOre, account: i.bankAccount,
      action: 'Bokför, koppla till ett underlag, eller markera Bokförs inte med en förklaring.',
      evidence: [{ kind: 'bank', ref: r.id, date: r.date, text: r.text, amountOre: r.amountOre }], view: 'bank' });
  }
  // B3. Kvitto saknas: kan förklaras.
  for (const r of waitingReceipt) {
    add({ key: `B3:${r.id}`, check: 'B3', level: 'explain', title: `Kvitto saknas för ${r.date} ${r.text}`, amountOre: r.amountOre, account: i.bankAccount,
      action: 'Ladda upp kvittot, eller förklara varför det saknas.', evidence: [{ kind: 'bank', ref: r.id, date: r.date, text: r.text, amountOre: r.amountOre }], view: 'bank' });
  }

  // U1. Underlag i månaden som inte är bokförda.
  for (const v of inMonth(i.invoices)) {
    add({ key: `U1:${v.id}`, check: 'U1', level: 'block', title: `${v.text} är inte bokförd`, amountOre: v.amountOre,
      action: 'Granska och godkänn, eller avvisa underlaget.', evidence: [{ kind: 'invoice', ref: v.id, date: v.date, text: v.text, amountOre: v.amountOre }], view: `f/${v.id}` });
  }
  for (const d of inMonth(i.documents)) {
    add({ key: `U1:${d.id}`, check: 'U1', level: 'block', title: `Underlaget ${d.text} behöver dig`,
      action: 'Avgör vad underlaget är.', evidence: [{ kind: 'document', ref: d.id, date: d.date, text: d.text }], view: `u/${d.id}` });
  }

  // W1. Boks skrivningar som inte är klara.
  for (const w of intents) {
    const verify = w.state === 'unknown' || w.state === 'sending' || w.state === 'needs_human' || w.state === 'verify';
    const held = w.state === 'held';
    add({ key: `W1:${w.id}`, check: 'W1', level: 'block',
      title: held ? `${w.text} väntar på ditt godkännande` : verify ? `Osäkert om ${w.text} finns i Fortnox` : `${w.text} är inte bokförd i Fortnox än`, amountOre: w.amountOre,
      detail: w.error ?? undefined,
      action: held ? 'Godkänn eller släng den under Skrivningar till Fortnox i Att göra.'
        : w.state === 'verify' ? 'Kontrollera i Fortnox och avgör den under Skrivningar till Fortnox i Att göra.'
        : verify ? 'Kontrollera i Fortnox om bokningen finns innan något görs om.' : 'Vänta tills utkorgen har bokfört den.',
      evidence: [{ kind: 'intent', ref: w.id, date: w.date, text: `${w.kind} · ${w.state}`, amountOre: w.amountOre }], view: w.bankTransactionId ? 'bank' : 'underlag' });
  }

  // D2. Kontoutdragen täcker hela månaden: saldo före den 1:a, saldo den sista, och raderna däremellan går ihop.
  const b = i.bank;
  const d2 = (level: CloseLevel, title: string, detail?: string, action?: string, amountOre?: number) =>
    add({ key: 'D2', check: 'D2', level, title, detail, action, amountOre, account: i.bankAccount, view: 'bank',
      evidence: [...(b.opening ? [{ kind: 'balance' as const, ref: 'opening', date: b.opening.date, text: 'Saldo före månaden', amountOre: b.opening.ore }] : []),
        ...(b.balance ? [{ kind: 'balance' as const, ref: 'closing', date: b.balance.date, text: `Saldo enligt kontoutdraget${b.coverageNote ? ` (${b.coverageNote})` : ''}`, amountOre: b.balance.ore }] : [])] });
  const chainGap = b.opening && b.balance ? b.balance.ore - b.opening.ore - b.linesBetweenOre : null;
  if (!b.coveredThrough) d2('block', `Inget kontoutdrag för ${p.label} är inläst`, undefined, `Läs in kontoutdraget för ${p.from} – ${p.to} under Bank.`);
  else if (b.coveredThrough < p.to) d2('block', `Kontoutdragen når bara till ${b.coveredThrough}`, undefined, `Läs in kontoutdraget till och med ${p.to}.`);
  else if (!b.balance) d2('block', 'Kontoutdragen saknar saldo', 'Utan saldo går det inte att visa att alla rader finns, eller att jämföra banken med bokföringen.', 'Exportera kontoutdraget med saldokolumn, eller som camt.053.');
  else if (!b.opening) d2('block', `Saldot före ${p.from} saknas`, 'Utan saldot vid månadens början går det inte att visa att inga rader saknas.', `Läs in ett kontoutdrag som börjar senast ${p.from}, med saldokolumn.`);
  else if (chainGap !== 0) d2('block', `${kr(chainGap!)} saknas mellan saldona i kontoutdragen`, `Saldot gick från ${kr(b.opening.ore)} (${b.opening.date}) till ${kr(b.balance.ore)} (${b.balance.date}), men raderna däremellan summerar till ${kr(b.linesBetweenOre)}. Troligen saknas rader.`, 'Läs in kontoutdraget för hela perioden igen.', chainGap!);
  else if (!b.coverageProven) d2('explain', `Bekräfta att kontoutdraget täcker ${p.label} ut`, b.coverageNote, `Saldona går ihop, men utdraget anger inte sin period och har inga rader efter ${p.to}. Läs in ett utdrag som sträcker sig förbi månadsskiftet, eller bekräfta.`);
  else d2('ok', `Kontoutdragen täcker hela ${p.label}`, `Saldo ${kr(b.opening.ore)} den ${b.opening.date} och ${kr(b.balance.ore)} den ${b.balance.date}, raderna däremellan går ihop.`);

  if (i.year) {
    const y = i.year;
    const bal = balances(y.accounts, y.rows, p.to);
    const names = new Map(y.accounts.map((a) => [a.number, a.name]));
    const vText = (v: string) => y.voucherText.get(v) ?? '';

    // V1. Varje verifikation i månaden går jämnt ut.
    const per = new Map<string, { date: string; diff: number }>();
    for (const r of y.rows) {
      if (r.date < p.from || r.date > p.to) continue;
      const e = per.get(r.voucher) ?? { date: r.date, diff: 0 };
      e.diff += r.debitOre - r.creditOre;
      per.set(r.voucher, e);
    }
    const unbalanced = [...per].filter(([, e]) => e.diff !== 0);
    add(unbalanced.length
      ? { key: 'V1', check: 'V1', level: 'block', title: `${plural(unbalanced.length, 'verifikation går', 'verifikationer går')} inte jämnt ut`, action: 'Rätta verifikationen i Fortnox.',
        evidence: unbalanced.map(([v, e]) => ({ kind: 'voucher', ref: v, date: e.date, text: vText(v), amountOre: e.diff })), view: 'avstamning' }
      : { key: 'V1', check: 'V1', level: 'ok', title: `${plural(per.size, 'verifikation', 'verifikationer')} i ${p.label} går jämnt ut`, evidence: [], view: 'avstamning' });

    // B1. Banken mot bankkontot på månadens sista dag. Kräver att kontoutdragen når dit (D2).
    const ledgerBank = bal.get(i.bankAccount) ?? 0;
    if (!i.bank.balance || !i.bank.coveredThrough || i.bank.coveredThrough < p.to) {
      add({ key: 'B1', check: 'B1', level: 'info', title: `Banken jämförs med ${i.bankAccount} när kontoutdragen täcker månaden`, account: i.bankAccount, evidence: [], view: 'bank' });
    } else {
      const diff = i.bank.balance.ore - ledgerBank;
      // Det som förklarar skillnaden: obokade bankrader och Boks skrivningar som inte syns i kopian än.
      const unbooked = bankRows.filter((r) => !r.card && ['unmatched', 'awaiting_review', 'awaiting_customer'].includes(r.status)).reduce((s, r) => s + r.amountOre, 0);
      const pending = intents.filter((w) => w.bankTransactionId).reduce((s, w) => s + w.amountOre, 0);
      const rest = diff - unbooked - pending;
      const ev: Evidence[] = [{ kind: 'balance', ref: 'bank', date: i.bank.balance.date, text: `Kontoutdraget${i.bank.coverageNote ? ` (${i.bank.coverageNote})` : ''}`, amountOre: i.bank.balance.ore },
        { kind: 'account', ref: String(i.bankAccount), date: p.to, text: names.get(i.bankAccount) ?? 'Bankkontot', amountOre: ledgerBank }];
      if (diff === 0) add({ key: 'B1', check: 'B1', level: 'ok', title: `Banken stämmer med ${i.bankAccount} den ${p.to}: ${kr(ledgerBank)}`, account: i.bankAccount, evidence: ev, view: 'bank' });
      else if (rest === 0) add({ key: 'B1', check: 'B1', level: 'info', title: `Banken skiljer ${kr(diff)} från ${i.bankAccount} den ${p.to}`, account: i.bankAccount, amountOre: diff,
        detail: 'Skillnaden förklaras av bankraderna och bokningarna ovan. Den försvinner när de är bokförda.', evidence: ev, view: 'bank' });
      else add({ key: 'B1', check: 'B1', level: 'block', title: `${kr(rest)} skiljer mellan banken och ${i.bankAccount} den ${p.to} utan förklaring`, account: i.bankAccount, amountOre: rest,
        detail: `Banken ${kr(i.bank.balance.ore)}, bokföringen ${kr(ledgerBank)}.${diff !== rest ? ` ${kr(diff - rest)} av skillnaden förklaras av obokade rader.` : ''}`,
        action: `Leta efter en bokning på ${i.bankAccount} som inte finns i banken, eller en bankrad som markerats Bokförs inte men ändå påverkar saldot.`,
        evidence: [...ev, ...y.rows.filter((r) => r.account === i.bankAccount && r.date >= p.from && r.date <= p.to)
          .map((r) => ({ kind: 'voucher' as const, ref: r.voucher, date: r.date, text: vText(r.voucher), amountOre: r.debitOre - r.creditOre }))], view: 'bank' });
    }

    // I1/I2. Ingående balanser mot förra årets utgående, per konto.
    if (i.prev) {
      const d = openingDiagnosis(i.prev, y.accounts);
      const pText = (v: string) => i.prev!.voucherText.get(v) ?? '';
      for (const x of d.diffs) {
        const recon = RECONCILED_ACCOUNTS(x.account);
        const prevRows = i.prev.rows.filter((r) => r.account === x.account)
          .map((r) => ({ kind: 'voucher' as const, ref: r.voucher, date: r.date, text: pText(r.voucher), amountOre: r.debitOre - r.creditOre }))
          .sort((a, b) => Math.abs(b.amountOre) - Math.abs(a.amountOre)).slice(0, 10);
        add({ key: `I:${x.account}`, check: recon ? 'I1' : 'I2', level: recon ? 'block' : 'explain', account: x.account, amountOre: x.openingOre - x.closingOre,
          title: `${x.account} ${x.name}: ingående ${y.from.slice(0, 4)} ${kr(x.openingOre)}, utgående ${i.prev.to.slice(0, 4)} ${kr(x.closingOre)}`,
          detail: `${recon ? 'Kontot används i månadens avstämning, så skillnaden måste rättas. ' : ''}${Math.abs(d.closingSumOre) <= 100 ? '' : `Resultatet för ${i.prev.to.slice(0, 4)} (${kr(d.profitOre)}) är inte heller bokfört på 2099. `}De största bokningarna ${i.prev.to.slice(0, 4)} på kontot står nedan.`,
          action: recon ? 'Uppdatera de ingående balanserna i Fortnox från föregående år.' : 'Uppdatera de ingående balanserna i Fortnox, eller förklara skillnaden.',
          evidence: [{ kind: 'account', ref: String(x.account), date: i.prev.to, text: `Utgående ${i.prev.to.slice(0, 4)}`, amountOre: x.closingOre },
            { kind: 'account', ref: String(x.account), date: y.from, text: `Ingående ${y.from.slice(0, 4)}`, amountOre: x.openingOre }, ...prevRows], view: 'avstamning' });
      }
      if (!d.diffs.length) add({ key: 'I', check: 'I1', level: 'ok', title: `Ingående balanser stämmer med ${i.prev.to.slice(0, 4)}s utgående`, evidence: [], view: 'avstamning' });
    } else {
      add({ key: 'I', check: 'I1', level: 'info', title: 'Föregående år finns inte i kopian', detail: 'De ingående balanserna kan inte jämföras med förra årets utgående.', evidence: [], view: 'avstamning' });
    }

    // T1. Tillgångar under noll och leverantörsskulder över noll vid månadens slut.
    for (const [a, v] of bal) {
      const wrongSign = (a >= 1000 && a <= 1999 && !contraAsset(a) && a !== 1630 && v < 0) || (a >= 2440 && a <= 2449 && v > 0);
      if (!wrongSign) continue;
      const ib = y.accounts.find((x) => x.number === a)?.ibOre ?? 0;
      let run = ib;
      const ev: Evidence[] = [{ kind: 'account', ref: String(a), date: y.from, text: 'Ingående balans', amountOre: ib, balanceOre: ib }];
      for (const r of y.rows.filter((r) => r.account === a && r.date <= p.to).sort((x, z) => x.date.localeCompare(z.date))) {
        run += r.debitOre - r.creditOre;
        ev.push({ kind: 'voucher', ref: r.voucher, date: r.date, text: vText(r.voucher), amountOre: r.debitOre - r.creditOre, balanceOre: run });
      }
      add({ key: `T1:${a}`, check: 'T1', level: 'explain', account: a, amountOre: v,
        title: `${a} ${names.get(a) ?? ''}: ${kr(v)} den ${p.to}`.replace('  ', ' '),
        detail: a < 2000 ? 'En tillgång ska inte ha saldo under noll. Troligen saknas en bokning.' : 'Leverantörsskulderna ska inte ha saldo över noll. Troligen är en betalning bokförd utan faktura.',
        action: 'Hitta raden där saldot gick fel i listan nedan och rätta i Fortnox, eller förklara saldot.', evidence: ev, view: 'avstamning' });
    }

    // M1. Moms kvar från ingående balans.
    const vatIb = y.accounts.filter((a) => a.number >= 2610 && a.number <= 2649 && (a.ibOre ?? 0) !== 0);
    if (vatIb.length) {
      const total = vatIb.reduce((s, a) => s + (a.ibOre ?? 0), 0);
      const own = [...bal].filter(([a]) => a >= 2610 && a <= 2649).reduce((s, [, v]) => s + v, 0) - total;
      add({ key: 'M1', check: 'M1', level: 'explain', amountOre: total,
        title: `${kr(Math.abs(total))} moms ligger kvar från ingående balans ${y.from.slice(0, 4)}`,
        detail: `Momskontona har saldo vid årets början, alltså moms som inte förts till 2650 tidigare år. Årets egen moms till och med ${p.to}: ${kr(own)}.`,
        action: 'Ta reda på vilken momsperiod beloppet hör till och om den är redovisad, eller förklara.',
        evidence: vatIb.map((a) => ({ kind: 'account' as const, ref: String(a.number), date: y.from, text: `Ingående ${a.name}`, amountOre: a.ibOre ?? 0 })), view: 'moms' });
    }
  }

  // Ordning efter månadsflödet: data, bank, bokningar, underlag, sedan det som kan förklaras.
  const ORDER = ['D1', 'D2', 'B1', 'B2', 'W1', 'U1', 'V1', 'I1', 'B3', 'I2', 'T1', 'M1'];
  out.sort((a, b) => ORDER.indexOf(a.check) - ORDER.indexOf(b.check));
  const blocking = out.filter((f) => f.level === 'block').length;
  const toExplain = out.filter((f) => f.level === 'explain').length;
  return { period: i.period, label: p.label, from: p.from, to: p.to, findings: out, blocking, toExplain, ready: blocking === 0 && toExplain === 0 };
}
