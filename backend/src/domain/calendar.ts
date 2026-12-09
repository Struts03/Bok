/**
 * Kalender med bolagets tidsgränser, som iCalendar (RFC 5545) att prenumerera på i telefonens kalender.
 * Rena funktioner: vilka dagar som gäller, och hur filen skrivs.
 */
import { annualReportDue, ink2Due } from './deadlines.js';
import { monthlyDue } from './taxaccount.js';
import { periodContaining, type VatPeriodKind } from './vat.js';

export interface CalendarEvent {
  uid: string;
  date: string;
  title: string;
  detail?: string;
  /** Sida i Bok, relativ (#/k/...). */
  href?: string;
  /** Påminnelse så många dagar före, utöver på dagen. */
  remindDays: number;
}

const MONTHS = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december'];
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const nextMonth = (m: string) => { const [y, mo] = m.split('-').map(Number) as [number, number]; return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`; };
const monthName = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

/**
 * Återkommande tidsgränser från en månad bakåt till ett år framåt: moms, skattekontot (F-skatt och,
 * med anställda, arbetsgivardeklarationen) och årets uppgifter efter varje räkenskapsår.
 */
export function recurringDeadlines(i: { today: string; clientId: string; vatKind: VatPeriodKind; hasEmployees: boolean; yearEnds: string[] }): CalendarEvent[] {
  const k = `#/k/${i.clientId}`;
  const from = addDays(i.today, -31);
  const to = addDays(i.today, 366);
  const out: CalendarEvent[] = [];

  // Moms: perioder vars deadline ligger i fönstret.
  let p = periodContaining(i.vatKind, addDays(i.today, -400));
  for (let n = 0; n < 40 && p.deadline <= to; n++) {
    if (p.deadline >= from) {
      out.push({ uid: `moms-${p.start}`, date: p.deadline, title: `Moms ${p.label}: deklarera och betala`, remindDays: 5, href: `${k}/moms/${p.start}`,
        detail: 'Sista dag att lämna momsdeklarationen och att pengarna finns på skattekontot.' });
    }
    p = periodContaining(i.vatKind, addDays(p.end, 1));
  }

  // Skattekontot varje månad. Arbetsgivardeklarationen gäller månaden före.
  let m = from.slice(0, 7);
  for (let n = 0; n < 15; n++, m = nextMonth(m)) {
    const prev = m;
    const due = monthlyDue(prev);
    if (due < from || due > to) continue;
    out.push(i.hasEmployees
      ? { uid: `agi-${prev}`, date: due, title: `Arbetsgivardeklaration för ${monthName(prev)} och betalning till skattekontot`, remindDays: 3, href: `${k}/lon`,
        detail: 'Lämna arbetsgivardeklarationen. Avdragen skatt, arbetsgivaravgifter och F-skatt ska finnas på skattekontot.' }
      : { uid: `skatt-${prev}`, date: due, title: 'Betalning till skattekontot (F-skatt)', remindDays: 3, href: `${k}/skattekonto`,
        detail: 'Preliminärskatten dras från skattekontot. Kontrollera att saldot räcker.' });
  }

  // Efter varje räkenskapsår.
  for (const end of i.yearEnds) {
    const y = end.slice(0, 4);
    const a = annualReportDue(end);
    const year = [
      { uid: `stamma-${end}`, date: a.meeting, title: `Årsstämma för ${y} senast i dag`, remindDays: 30, href: `${k}/bokslut`, detail: 'Bokslut och årsredovisning ska vara klara och fastställas på årsstämman.' },
      { uid: `arsred-${end}`, date: a.filing, title: `Årsredovisningen för ${y} ska vara hos Bolagsverket`, remindDays: 14, href: `${k}/arsredovisning`, detail: 'Skicka in den fastställda årsredovisningen med fastställelseintyget.' },
      { uid: `ink2-${end}`, date: ink2Due(end), title: `Inkomstdeklaration 2 för ${y}`, remindDays: 14, href: `${k}/arsredovisning`, detail: 'Sista dag på papper. Digitalt kan ett senare datum gälla.' },
    ];
    // Ägarens egen deklaration med K10 för kalenderåret. VERIFIERA datumet.
    if (Number(y) >= 2026 && end.endsWith('-12-31')) {
      year.push({ uid: `k10-${y}`, date: `${Number(y) + 1}-05-02`, title: `Din deklaration med K10 för ${y}`, remindDays: 14, href: `${k}/k10/${y}`, detail: 'K10 visar gränsbeloppet, utdelningen och det sparade utrymmet. Lämnas med din inkomstdeklaration.' });
    }
    for (const e of year) if (e.date >= from && e.date <= to) out.push(e);
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/* ---------- iCalendar ---------- */

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

/** Rader längre än 75 oktetter delas, utan att ett tecken delas mitt i. */
function fold(line: string): string {
  const out: string[] = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = Buffer.byteLength(ch);
    if (bytes + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; bytes = 0; }
    cur += ch;
    bytes += b;
  }
  out.push(cur);
  return out.join('\r\n ');
}

const ymd = (d: string) => d.replace(/-/g, '');

export function toIcs(events: CalendarEvent[], o: { name: string; baseUrl: string; now: Date; domain?: string }): string {
  const stamp = o.now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const domain = o.domain ?? new URL(o.baseUrl).hostname;
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Bok//Tidsgränser//SV', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${esc(o.name)}`, 'X-WR-TIMEZONE:Europe/Stockholm', 'REFRESH-INTERVAL;VALUE=DURATION:PT6H', 'X-PUBLISHED-TTL:PT6H',
  ];
  for (const e of events) {
    const url = e.href ? `${o.baseUrl}/${e.href}` : null;
    lines.push(
      'BEGIN:VEVENT', `UID:${e.uid}@${domain}`, `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${ymd(e.date)}`, `DTEND;VALUE=DATE:${ymd(addDays(e.date, 1))}`,
      `SUMMARY:${esc(e.title)}`, 'TRANSP:TRANSPARENT',
    );
    const desc = [e.detail, url ? `Öppna i Bok: ${url}` : null].filter(Boolean).join('\n');
    if (desc) lines.push(`DESCRIPTION:${esc(desc)}`);
    if (url) lines.push(`URL:${url}`);
    // Heldag: påminnelse kl 9 några dagar före, och kl 9 på dagen.
    // Midnatt minus 15 timmar är kl 9 dagen före.
    const before = e.remindDays > 1 ? `-P${e.remindDays - 1}DT15H` : '-PT15H';
    for (const [trig, when] of [[before, e.remindDays === 1 ? 'i morgon' : `om ${e.remindDays} dagar`], ['PT9H', 'i dag']] as const) {
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', `TRIGGER:${trig}`, `DESCRIPTION:${esc(`${e.title} (${when})`)}`, 'END:VALARM');
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
