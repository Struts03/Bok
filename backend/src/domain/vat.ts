/**
 * Moms: redovisningsperioder, deadlines och momsdeklarationens rutor ur bokföringen.
 *
 * Rutorna räknas fram ur kontona enligt BAS standardkontoplan. Fortnox momsrapport är den som
 * lämnas in. Det här är Boks kontroll av att perioden är komplett och att siffrorna är rimliga.
 */

export type VatPeriodKind = 'month' | 'quarter' | 'year';

export interface VatPeriod {
  kind: VatPeriodKind;
  /** Första och sista dag, YYYY-MM-DD. */
  start: string;
  end: string;
  label: string;
  /** Sista dag att lämna deklarationen och betala, YYYY-MM-DD. */
  deadline: string;
}

const MONTHS = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december'];
const pad = (n: number) => String(n).padStart(2, '0');
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/**
 * Deadline enligt Skatteverket för den som omsätter högst 40 miljoner kronor:
 * den 12:e i andra månaden efter perioden, men den 17:e i januari och augusti.
 * Helårsredovisning (kalenderår, elektroniskt): den 26 februari året efter.
 */
export function deadlineFor(kind: VatPeriodKind, end: string): string {
  const y = Number(end.slice(0, 4));
  const m = Number(end.slice(5, 7));
  if (kind === 'year') return `${y + 1}-02-26`;
  const dm = ((m + 1) % 12) + 1;
  const dy = m + 2 > 12 ? y + 1 : y;
  return `${dy}-${pad(dm)}-${dm === 1 || dm === 8 ? 17 : 12}`;
}

/** Perioden som innehåller datumet. */
export function periodContaining(kind: VatPeriodKind, date: string): VatPeriod {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  let fm: number;
  let lm: number;
  let label: string;
  if (kind === 'month') { fm = m; lm = m; label = `${MONTHS[m - 1]} ${y}`; }
  else if (kind === 'quarter') {
    const q = Math.ceil(m / 3);
    fm = q * 3 - 2; lm = q * 3;
    label = `kvartal ${q} ${y} (${MONTHS[fm - 1]!.slice(0, 3)}–${MONTHS[lm - 1]!.slice(0, 3)})`;
  } else { fm = 1; lm = 12; label = `helåret ${y}`; }
  const start = `${y}-${pad(fm)}-01`;
  const end = `${y}-${pad(lm)}-${pad(lastDay(y, lm))}`;
  return { kind, start, end, label, deadline: deadlineFor(kind, end) };
}

/** Perioden före. */
export function previousPeriod(p: VatPeriod): VatPeriod {
  const d = new Date(`${p.start}T00:00:00Z`);
  d.setUTCDate(0);
  return periodContaining(p.kind, d.toISOString().slice(0, 10));
}

/** De senaste perioderna, nyast först. Den pågående är med. */
export function recentPeriods(kind: VatPeriodKind, today: string, n = 4): VatPeriod[] {
  const out = [periodContaining(kind, today)];
  while (out.length < n) out.push(previousPeriod(out.at(-1)!));
  return out;
}

/* ---------- Rutorna ---------- */

export interface LedgerRow { account: number; debitOre: number; creditOre: number }

export type Box = '05' | '10' | '11' | '12' | '20' | '21' | '22' | '23' | '24' | '30' | '31' | '32' | '35' | '36' | '39' | '40' | '42' | '48' | '49' | '50' | '60' | '61' | '62';

export const BOX_TEXT: Record<Box, string> = {
  '05': 'Momspliktig försäljning',
  '10': 'Utgående moms 25 %',
  '11': 'Utgående moms 12 %',
  '12': 'Utgående moms 6 %',
  '20': 'Inköp av varor från annat EU-land',
  '21': 'Inköp av tjänster från annat EU-land',
  '22': 'Inköp av tjänster från land utanför EU',
  '23': 'Inköp av varor i Sverige, omvänd skattskyldighet',
  '24': 'Övriga inköp av tjänster, omvänd skattskyldighet',
  '30': 'Utgående moms 25 % på inköp i ruta 20–24',
  '31': 'Utgående moms 12 % på inköp i ruta 20–24',
  '32': 'Utgående moms 6 % på inköp i ruta 20–24',
  '35': 'Försäljning av varor till annat EU-land',
  '36': 'Försäljning av varor utanför EU',
  '39': 'Försäljning av tjänster till annat EU-land',
  '40': 'Övrig försäljning av tjänster utomlands',
  '42': 'Övrig försäljning, momsfri',
  '48': 'Ingående moms att dra av',
  '49': 'Moms att betala eller få tillbaka',
  '50': 'Beskattningsunderlag vid import',
  '60': 'Utgående moms 25 % vid import',
  '61': 'Utgående moms 12 % vid import',
  '62': 'Utgående moms 6 % vid import',
};

/** Rutan för ett konto enligt BAS, eller null om kontot inte hör till momsdeklarationen. */
export function boxFor(a: number): Box | null {
  // Utgående moms: 26x4 omvänd skattskyldighet, 26x5 import, övriga försäljning.
  if (a >= 2610 && a <= 2639) {
    const rate = a < 2620 ? 0 : a < 2630 ? 1 : 2;
    const last = a % 10;
    if (last === 4) return (['30', '31', '32'] as const)[rate];
    if (last === 5) return (['60', '61', '62'] as const)[rate];
    return (['10', '11', '12'] as const)[rate];
  }
  if (a >= 2640 && a <= 2649) return '48';
  const fixed: Record<number, Box> = {
    3004: '42', 3100: '42', 3105: '36', 3106: '35', 3108: '35', 3305: '40', 3308: '39',
    4515: '20', 4516: '20', 4517: '20', 4535: '21', 4536: '21', 4537: '21', 4531: '22', 4532: '22', 4533: '22',
    4415: '23', 4416: '23', 4417: '23', 4425: '24', 4426: '24', 4427: '24', 4545: '50', 4546: '50', 4547: '50',
  };
  if (fixed[a]) return fixed[a]!;
  if ((a >= 3000 && a <= 3099) || (a >= 3300 && a <= 3399) || (a >= 3500 && a <= 3799)) return '05';
  return null;
}

export interface VatResult {
  /** Belopp i öre per ruta. Försäljning och utgående moms positiva, ingående moms positiv i ruta 48. */
  boxes: Partial<Record<Box, number>>;
  /** Ruta 49: positivt = att betala, negativt = att få tillbaka. */
  toPayOre: number;
  warnings: string[];
}

const PURCHASE_BOXES: Box[] = ['20', '21', '22', '23', '24'];
const OUT_BOXES: Box[] = ['10', '11', '12', '30', '31', '32', '60', '61', '62'];

/** Rutorna ur periodens verifikationsrader. */
export function vatBoxes(rows: LedgerRow[]): VatResult {
  const boxes: Partial<Record<Box, number>> = {};
  for (const r of rows) {
    const b = boxFor(r.account);
    if (!b) continue;
    // Intäkter och utgående moms är kredit, inköp och ingående moms är debet.
    const credit = r.creditOre - r.debitOre;
    const amount = b === '48' || PURCHASE_BOXES.includes(b) || b === '50' ? -credit : credit;
    boxes[b] = (boxes[b] ?? 0) + amount;
  }
  for (const k of Object.keys(boxes) as Box[]) if (boxes[k] === 0) delete boxes[k];
  const out = OUT_BOXES.reduce((s, b) => s + (boxes[b] ?? 0), 0);
  const toPayOre = out - (boxes['48'] ?? 0);
  boxes['49'] = toPayOre;

  const warnings: string[] = [];
  const reverse = (boxes['30'] ?? 0) + (boxes['31'] ?? 0) + (boxes['32'] ?? 0);
  if (reverse && !PURCHASE_BOXES.some((b) => boxes[b])) {
    warnings.push('Det finns utgående moms på inköp från utlandet (ruta 30–32) men inget inköp i ruta 20–24. Inköpet är troligen bokfört på ett vanligt kostnadskonto. Kontrollera ruta 20–24 i Fortnox momsrapport innan du lämnar in.');
  }
  if ((boxes['05'] ?? 0) > 0 && !(boxes['10'] || boxes['11'] || boxes['12'])) {
    warnings.push('Det finns momspliktig försäljning men ingen utgående moms. Kontrollera att försäljningen är bokförd med moms.');
  }
  const sales = (boxes['05'] ?? 0);
  const outSales = (boxes['10'] ?? 0) + (boxes['11'] ?? 0) + (boxes['12'] ?? 0);
  if (sales > 0 && outSales > sales * 0.25 + 100) {
    warnings.push('Den utgående momsen är högre än 25 % av försäljningen. Något är troligen bokfört på fel konto.');
  }
  for (const b of ['10', '11', '12', '48'] as Box[]) {
    if ((boxes[b] ?? 0) < 0) warnings.push(`Ruta ${b} (${BOX_TEXT[b].toLowerCase()}) är negativ. Kontrollera rättelser och krediteringar i perioden.`);
  }
  return { boxes, toPayOre, warnings };
}

/** Skatteverket vill ha hela kronor; ören stryks. */
export const wholeKr = (ore: number) => Math.trunc(ore / 100);
