/**
 * Skattekontot hos Skatteverket: inläsning av transaktioner som klistrats in från e-tjänsten,
 * kontering enligt BAS, matchning mot konto 1630 i bokföringen och vad som dras härnäst.
 * Rena funktioner.
 */

export interface TaxEntry { date: string; text: string; amountOre: number; balanceOre: number | null }

const DATE = /^(\d{4}-\d{2}-\d{2}|\d{6}|\d{8})\b/;
const normDate = (d: string) => (d.length === 6 ? `20${d.slice(0, 2)}-${d.slice(2, 4)}-${d.slice(4, 6)}` : d.length === 8 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : d);

/** "−12 345,50 kr" → -1234550. */
export function parseAmount(s: string): number | null {
  const t = s.replace(/kr/gi, '').replace(/[−–]/g, '-').replace(/[\s ]/g, '').replace(',', '.');
  if (!/^[-+]?\d+(\.\d{1,2})?$/.test(t)) return null;
  return Math.round(Number(t) * 100);
}

/**
 * Högst två belopp (belopp och saldo) i slutet av en rad där tusental skiljs med mellanslag:
 * "Moms okt 2026 -12 345 5 432" → [-1234500, 543200]. Läses bakifrån: grupper om tre siffror hör
 * till talet, och talet börjar på en grupp med en till tre siffror eller ett tecken. Fyra siffror
 * eller fler utan tecken och decimaler (t.ex. ett årtal) räknas som text.
 */
function trailingAmounts(s: string): { rest: string; amounts: number[] } {
  const tokens = s.replace(/[\u2212\u2013]/g, '-').replace(/\bkr\b/gi, ' ').trim().split(/[\s\u00a0]+/).filter(Boolean);
  const amounts: number[] = [];
  const group = /^\d{3}(,\d{2})?$/;
  const head = /^[-+]?\d{1,3}(,\d{2})?$|^[-+]\d+(,\d{2})?$|^\d+,\d{2}$/;
  while (tokens.length && amounts.length < 2) {
    const parts: string[] = [];
    let k = tokens.length - 1;
    // Grupper om tre siffror bakifrån; bara den sista får ha decimaler.
    while (k >= 0 && group.test(tokens[k]!) && (parts.length === 0 || !tokens[k]!.includes(','))) { parts.unshift(tokens[k]!); k--; }
    if (k >= 0 && head.test(tokens[k]!) && !(parts.length && tokens[k]!.includes(','))) { parts.unshift(tokens[k]!); k--; }
    else if (parts.length > 1) { /* den första gruppen är talets början */ }
    else if (!parts.length) break;
    const n = parseAmount(parts.join(''));
    if (n === null) break;
    amounts.unshift(n);
    tokens.length = k + 1;
  }
  return { rest: tokens.join(' '), amounts };
}

/**
 * Rader inklistrade från skattekontot i Skatteverkets e-tjänst. Kolumner med tab (som när en tabell
 * kopieras) tolkas säkrast: datum, text, belopp och eventuellt saldo. Rader utan datum hoppas över.
 */
export function parseTaxAccount(text: string): { entries: TaxEntry[]; skipped: string[] } {
  const entries: TaxEntry[] = [];
  const skipped: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = DATE.exec(line);
    if (!m) { skipped.push(line); continue; }
    const date = normDate(m[1]!);
    const cols = line.split('\t').map((c) => c.trim()).filter(Boolean);
    let textPart: string;
    let amounts: number[];
    if (cols.length >= 3) {
      const nums = cols.slice(1).map(parseAmount);
      const firstNum = nums.findIndex((n) => n !== null);
      textPart = cols.slice(1, firstNum < 0 ? undefined : firstNum + 1).join(' ');
      amounts = nums.slice(firstNum).filter((n): n is number => n !== null);
    } else {
      const t = trailingAmounts(line.slice(m[0].length));
      textPart = t.rest;
      amounts = t.amounts;
    }
    if (!amounts.length || !textPart) { skipped.push(line); continue; }
    entries.push({ date, text: textPart.replace(/\s+/g, ' ').slice(0, 200), amountOre: amounts[0]!, balanceOre: amounts[1] ?? null });
  }
  return { entries, skipped };
}

/** Motkonto enligt BAS för vanliga transaktioner på skattekontot. null: bokförs för hand. */
const RULES: Array<{ re: RegExp; account: number | 'bank'; label: string }> = [
  { re: /intäktsränta/i, account: 8314, label: 'Intäktsränta, skattefri' },
  { re: /kostnadsränta/i, account: 8423, label: 'Kostnadsränta, ej avdragsgill' },
  { re: /inbetalning|utbetalning/i, account: 'bank', label: 'Överföring mot banken' },
  { re: /moms/i, account: 2650, label: 'Moms' },
  { re: /arbetsgivaravgift/i, account: 2731, label: 'Arbetsgivaravgifter' },
  { re: /avdragen skatt/i, account: 2710, label: 'Personalens källskatt' },
  { re: /prelimin[äa]r ?skatt|debiterad prel/i, account: 2518, label: 'Debiterad preliminärskatt' },
];

export function classify(text: string, bankAccount: number) {
  const r = RULES.find((x) => x.re.test(text));
  if (!r) return null;
  return { account: r.account === 'bank' ? bankAccount : r.account, label: r.label };
}

/** Verifikationsrader: insättning på skattekontot är debet 1630. */
export function entryLines(amountOre: number, counter: number) {
  const a = Math.abs(amountOre);
  return amountOre > 0
    ? [{ account: 1630, debitOre: a, creditOre: 0 }, { account: counter, debitOre: 0, creditOre: a }]
    : [{ account: counter, debitOre: a, creditOre: 0 }, { account: 1630, debitOre: 0, creditOre: a }];
}

const days = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;

/**
 * Para ihop skattekontots transaktioner med rader på 1630 i bokföringen: samma belopp, högst
 * `window` dagar isär. Varje bokföringsrad används en gång. Returnerar index i `entries` som har en träff.
 */
export function matchEntries(entries: Array<{ date: string; amountOre: number }>, ledger: Array<{ date: string; amountOre: number }>, window = 7) {
  const used = new Set<number>();
  const matched = new Set<number>();
  // Närmast i tid först, så att två lika belopp paras rätt.
  const pairs: Array<[number, number, number]> = [];
  entries.forEach((e, i) => ledger.forEach((l, j) => { if (l.amountOre === e.amountOre && days(e.date, l.date) <= window) pairs.push([days(e.date, l.date), i, j]); }));
  pairs.sort((a, b) => a[0] - b[0]);
  for (const [, i, j] of pairs) {
    if (matched.has(i) || used.has(j)) continue;
    matched.add(i);
    used.add(j);
  }
  return matched;
}

/** Den 12:e månaden efter, men den 17:e i januari och augusti. Gäller arbetsgivardeklaration och F-skatt. */
export function monthlyDue(month: string) {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const nm = m === 12 ? 1 : m + 1;
  const ny = m === 12 ? y + 1 : y;
  return `${ny}-${String(nm).padStart(2, '0')}-${nm === 1 || nm === 8 ? 17 : 12}`;
}
