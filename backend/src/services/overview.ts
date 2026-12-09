/**
 * Månadsöversikten för ett bolag: allt som behöver göras, med sista dag, samlat från
 * moms, lön, skattekontot, banken, avstämningen, kundfakturorna och bokslutet.
 * Varje del läses för sig; en del som inte går att läsa hoppas över i stället för att fälla sidan.
 */
import { withClients, type Db } from '../db/pool.js';
import { annualReportDue, ink2Due } from '../domain/deadlines.js';
import type { LedgerPort } from '../ledger/port.js';
import { bankBalanceCheck } from './bank.js';
import { bankCheck, closingStatus } from './ledger-copy.js';
import { payrollState } from './payroll.js';
import { receivables } from './receivables.js';
import { taxAccountStatus } from './taxaccount.js';
import { vatOverview } from './vat.js';
import { yearEndStatus } from './yearend.js';

export interface Task {
  area: 'moms' | 'lon' | 'skattekonto' | 'bank' | 'avstamning' | 'kundfakturor' | 'bokslut';
  title: string;
  detail?: string;
  due: string | null;
  level: 'fail' | 'todo' | 'info' | 'done';
  href: string;
}

const krf = (ore: number) => new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 }).format(Math.trunc(ore / 100));
const days = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const MONTHS = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december'];
const monthName = (p: string) => `${MONTHS[Number(p.slice(5, 7)) - 1]} ${p.slice(0, 4)}`;

async function safe<T>(f: () => Promise<T>): Promise<T | null> {
  try {
    return await f();
  } catch (e) {
    console.error(`${new Date().toISOString()} Månadsöversikten:`, (e as Error).message);
    return null;
  }
}

export async function monthOverview(db: Db, ledger: LedgerPort, clientId: string, today = new Date().toISOString().slice(0, 10)) {
  const k = `#/k/${clientId}`;
  const tasks: Task[] = [];
  const add = (t: Task) => tasks.push(t);

  // Moms: perioden att deklarera, och avslutade perioder utan beräkning.
  const vat = await safe(() => vatOverview(db, clientId, today));
  if (vat) {
    for (const p of vat.periods.filter((x) => x.closed)) {
      const late = p.deadline < today;
      if (late && p.computedAt) continue;
      if (late && days(p.deadline, today) > 120) continue;
      // Sen och inte beräknad i Bok: kan vara lämnad direkt i Fortnox. Avstämningen säger till om momsen ligger kvar.
      add({ area: 'moms', title: `Momsdeklaration ${p.label}`, due: p.deadline, level: late ? 'info' : 'todo', href: `${k}/moms/${p.start}`,
        detail: p.computedAt ? `Beräknad: ${krf(p.toPayOre ?? 0)} kr att ${(p.toPayOre ?? 0) < 0 ? 'få tillbaka' : 'betala'}. Lämna deklarationen och betala till skattekontot.` : late ? 'Inte beräknad i Bok. Är den lämnad i Fortnox behöver du inte göra något.' : 'Beräkna momsen i Bok och lämna deklarationen.' });
    }
  }

  // Lön och arbetsgivardeklaration.
  const pay = await safe(() => payrollState(db, clientId, today));
  if (pay) {
    for (const a of pay.agiDue) {
      add({ area: 'lon', title: `Arbetsgivardeklaration för ${monthName(a.period)}`, due: a.due, level: a.due < today ? 'fail' : 'todo', href: `${k}/lon`,
        detail: 'Lämna den på skatteverket.se och betala in skatten och avgifterna. Markera den som lämnad i Bok.' });
    }
    if (pay.draft?.length && Number(today.slice(8, 10)) >= 15) {
      add({ area: 'lon', title: `Lön för ${monthName(pay.period)}`, due: pay.period.slice(5, 7) === '12' ? `${pay.period}-31` : pay.defaultPayDate, level: 'todo', href: `${k}/lon`,
        detail: pay.period.slice(5, 7) === '12' ? 'Lön som ska räknas för året måste betalas ut senast 31 december.' : 'Kör lönen och bokför den i Fortnox.' });
    }
  }

  // Skattekontot.
  const skk = await safe(() => taxAccountStatus(db, clientId, today));
  if (skk) {
    if (skk.shortfallOre > 0 && skk.payBy) {
      add({ area: 'skattekonto', title: `Betala in ${krf(skk.shortfallOre)} kr till skattekontot`, due: skk.payBy, level: 'todo', href: `${k}/skattekonto`,
        detail: skk.upcoming.filter((u) => u.due <= skk.payBy!).map((u) => u.what).join(', ') });
    }
    if (!skk.skatteverket || days(skk.skatteverket.date, today) > 35) {
      add({ area: 'skattekonto', title: 'Stäm av skattekontot', due: null, level: 'info', href: `${k}/skattekonto`,
        detail: skk.skatteverket ? `Senast inläst saldo är från ${skk.skatteverket.date}.` : 'Klistra in transaktionerna från Skatteverket.' });
    } else if (skk.missing.length) {
      add({ area: 'skattekonto', title: `${skk.missing.length} rader på skattekontot saknas i bokföringen`, due: null, level: 'todo', href: `${k}/skattekonto`, detail: `${krf(skk.missingSumOre)} kr sammanlagt.` });
    }
    if (skk.prelim && skk.prelim.diffOre > 5_000_000 && skk.prelim.monthsElapsed >= 10) {
      add({ area: 'skattekonto', title: `Preliminärskatten är troligen ${krf(skk.prelim.diffOre)} kr för låg`, due: null, level: 'info', href: `${k}/skattekonto`,
        detail: 'En fyllnadsinbetalning i god tid före deklarationen minskar kostnadsräntan.' });
    }
  }

  // Banken: rader att avgöra, saldot och hur gammalt utdraget är.
  const bank = await safe(() => withClients(db, [clientId], async (tx) => {
    const c = (await tx.query('SELECT bank_account FROM clients WHERE id = $1', [clientId])).rows[0];
    const open = (await tx.query("SELECT count(*)::int AS n FROM bank_transactions WHERE status = 'awaiting_review'")).rows[0].n as number;
    const last = (await tx.query("SELECT to_char(max(booking_date),'YYYY-MM-DD') AS d FROM bank_transactions WHERE card_id IS NULL")).rows[0].d as string | null;
    return { open, last, balance: await bankBalanceCheck(tx, c.bank_account) };
  }));
  if (bank) {
    if (bank.open) add({ area: 'bank', title: `${bank.open} bankrader att avgöra`, due: null, level: 'todo', href: `${k}/bank`, detail: 'Inget underlag hittades, eller flera passar.' });
    if (!bank.last || days(bank.last, today) > 14) {
      add({ area: 'bank', title: 'Läs in kontoutdraget', due: null, level: 'todo', href: `${k}/bank`, detail: bank.last ? `Senaste bankraden är från ${bank.last}.` : 'Inget kontoutdrag är inläst.' });
    }
    const bc = bankCheck(bank.balance, today);
    if (bank.balance && bc.level !== 'ok') add({ area: 'bank', title: bc.title, detail: bc.detail, due: null, level: bc.level === 'fail' ? 'fail' : 'info', href: `${k}/bank` });
  }

  // Avstämningen av bokföringen (utom bankens saldo, som redan finns ovan).
  const cl = await safe(() => closingStatus(db, ledger, clientId, today));
  if (cl?.review) {
    const issues = cl.review.checks.filter((c) => (c.level === 'fail' || c.level === 'warn') && !/^Bank(ens|en visar)/.test(c.title));
    for (const c of issues) add({ area: 'avstamning', title: c.title, detail: c.detail, due: null, level: c.level === 'fail' ? 'fail' : 'todo', href: `${k}/avstamning` });
    if (!cl.lastDone || (Date.now() - new Date(cl.lastDone).getTime()) / 86_400_000 > 2) {
      add({ area: 'avstamning', title: 'Hämta bokföringen från Fortnox', due: null, level: 'info', href: `${k}/avstamning`, detail: 'Kopian är mer än två dygn gammal, så siffrorna kan vara inaktuella.' });
    }
  } else if (cl && !cl.year) {
    add({ area: 'avstamning', title: 'Hämta bokföringen från Fortnox', due: null, level: 'todo', href: `${k}/avstamning`, detail: 'Utan Boks kopia av bokföringen går avstämning, bokslut och skattekonto inte att räkna.' });
  }

  // Kundfakturor som förfallit.
  const rc = await safe(() => receivables(db, ledger, clientId, { today }));
  if (rc?.available && rc.overdueCount) {
    add({ area: 'kundfakturor', title: `${rc.overdueCount} kundfakturor har förfallit`, due: null, level: 'todo', href: `${k}/kundfakturor`, detail: `${krf(rc.overdueOre)} kr. Påminn kunderna.` });
  }

  // Bokslut, årsredovisning och deklaration för det senast avslutade året.
  const lastYear = await safe(() => withClients(db, [clientId], async (tx) => (await tx.query(
    `SELECT year_id, to_char(to_date,'YYYY-MM-DD') AS to FROM ledger_years WHERE to_date < $1 ORDER BY to_date DESC LIMIT 1`, [today])).rows[0] as { year_id: string; to: string } | undefined));
  if (lastYear && days(lastYear.to, today) < 400) {
    const ys = await safe(() => yearEndStatus(db, clientId, lastYear.year_id, today));
    const ye = ys && 'phase' in ys ? ys : null;
    const due = annualReportDue(lastYear.to);
    const ink2 = ink2Due(lastYear.to);
    const y = lastYear.year_id;
    if (ye && ye.phase !== 'done') {
      add({ area: 'bokslut', title: `Bokslut för ${y}`, due: due.meeting, level: due.meeting < today ? 'fail' : 'todo', href: `${k}/bokslut/${y}`, detail: 'Bokför bokslutet, så att årsredovisningen och deklarationen kan göras.' });
    }
    if (today <= due.filing) {
      add({ area: 'bokslut', title: `Årsredovisning ${y} till Bolagsverket`, due: due.filing, level: ye?.phase === 'done' ? 'todo' : 'info', href: `${k}/arsredovisning/${y}`,
        detail: `Årsstämman senast ${due.meeting}, sedan skickas den underskrivna årsredovisningen in.` });
    }
    if (today <= ink2) {
      add({ area: 'bokslut', title: `Inkomstdeklaration 2 för ${y}`, due: ink2, level: ye?.phase === 'done' ? 'todo' : 'info', href: `${k}/arsredovisning/${y}`, detail: 'Beloppen finns under Årsredovisning. Lämnas den digitalt kan senare datum gälla.' });
    }
  }

  const order = { fail: 0, todo: 1, info: 2, done: 3 };
  tasks.sort((a, b) => order[a.level] - order[b.level] || (a.due ?? '9999').localeCompare(b.due ?? '9999'));
  const soon = tasks.filter((t) => t.due && t.due >= today && days(today, t.due) <= 31);
  return { today, tasks, counts: { fail: tasks.filter((t) => t.level === 'fail').length, todo: tasks.filter((t) => t.level === 'todo').length, info: tasks.filter((t) => t.level === 'info').length }, next: soon.sort((a, b) => a.due!.localeCompare(b.due!))[0] ?? null };
}
