/**
 * Utfallet i skuggläge och automatik: hur ofta förslagen stämde, vad som gick automatiskt,
 * vad som blev fel, och vad det betyder för nästa steg. Rena funktioner, testas utan databas.
 */

/** En faktura eller ett kvitto i perioden, med senaste förslaget och vad som hände sedan. */
export interface OutcomeRow {
  id: string;
  createdAt: string;
  status: string;
  totalOre: number;
  supplierId: string | null;
  supplierName: string;
  /** Förslagets utfall: auto, consultant, ask_customer eller block. */
  outcome: string | null;
  reasons: string[];
  /** Kostnadskontot i förslaget, om förslaget hade ett. */
  proposedAccount: number | null;
  ruleMode: string | null;
  /** true om en människa godkände bokningen, false om den gick automatiskt, null om den inte bokats. */
  approvedByHuman: boolean | null;
  /** Konsulten valde ett annat konto än förslaget. */
  accountChanged: boolean;
  /** En automatisk bokning som markerats som fel. */
  autoError: boolean;
}

export interface BankCounts { total: number; auto: number; human: number; customer: number; open: number }
export interface DocCounts { total: number; byChannel: Record<string, number>; readWithoutHelp: number; needsHuman: number }

/** Skäl som bara handlar om gränser och regelns läge, inte om att något var oklart. */
const LIMIT_ONLY = new Set(['OVER_CLIENT_LIMIT', 'OVER_RULE_LIMIT', 'RULE_NOT_AUTO']);
/** Färre avgjorda underlag än så räcker inte för en slutsats. */
export const MIN_DECIDED = 10;
/** Så många rätta förslag i rad krävs innan en regel föreslås bli automatisk. */
export const RULE_STREAK = 3;

export interface Summary {
  invoices: number;
  decided: number;
  auto: number;
  autoWrong: number;
  reviewed: number;
  reviewedUnchanged: number;
  reviewedChanged: number;
  reviewedWithoutProposal: number;
  rejected: number;
  waiting: number;
  /** Andel av de avgjorda som gick automatiskt. */
  autoShare: number | null;
  /** Andel förslag med konto som konsulten godkände utan ändring. */
  proposalAccuracy: number | null;
  /** Granskade, rätt förslag, och bara en gräns eller regelns läge stod i vägen. */
  couldHaveBeenAuto: Array<{ id: string; supplierName: string; totalOre: number; reasons: string[] }>;
}

export function summarize(rows: OutcomeRow[]): Summary {
  const auto = rows.filter((r) => r.approvedByHuman === false);
  const reviewed = rows.filter((r) => r.approvedByHuman === true);
  const unchanged = reviewed.filter((r) => r.proposedAccount != null && !r.accountChanged);
  // Ett konto som anges när förslaget saknade konto är inte en ändring.
  const changed = reviewed.filter((r) => r.accountChanged && r.proposedAccount != null);
  const rejected = rows.filter((r) => r.status === 'rejected');
  const decided = auto.length + reviewed.length + rejected.length;
  return {
    invoices: rows.length,
    decided,
    auto: auto.length,
    autoWrong: auto.filter((r) => r.autoError).length,
    reviewed: reviewed.length,
    reviewedUnchanged: unchanged.length,
    reviewedChanged: changed.length,
    reviewedWithoutProposal: reviewed.filter((r) => r.proposedAccount == null).length,
    rejected: rejected.length,
    waiting: rows.filter((r) => ['awaiting_review', 'awaiting_customer', 'blocked', 'extracted', 'proposed'].includes(r.status)).length,
    autoShare: decided ? auto.length / decided : null,
    proposalAccuracy: unchanged.length + changed.length ? unchanged.length / (unchanged.length + changed.length) : null,
    couldHaveBeenAuto: unchanged
      .filter((r) => r.reasons.length > 0 && r.reasons.every((x) => LIMIT_ONLY.has(x)))
      .map((r) => ({ id: r.id, supplierName: r.supplierName, totalOre: r.totalOre, reasons: r.reasons })),
  };
}

/** Måndagen i veckan, som YYYY-MM-DD. */
export function weekOf(iso: string): string {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
}

export function weekly(rows: OutcomeRow[], weeks: number, now: Date): Array<{ week: string } & Pick<Summary, 'invoices' | 'auto' | 'autoWrong' | 'reviewedUnchanged' | 'reviewedChanged' | 'autoShare' | 'proposalAccuracy'>> {
  const out = [];
  const start = new Date(weekOf(now.toISOString()));
  for (let i = weeks - 1; i >= 0; i--) {
    const w = new Date(start);
    w.setUTCDate(w.getUTCDate() - 7 * i);
    const week = w.toISOString().slice(0, 10);
    const s = summarize(rows.filter((r) => weekOf(r.createdAt) === week));
    out.push({ week, invoices: s.invoices, auto: s.auto, autoWrong: s.autoWrong, reviewedUnchanged: s.reviewedUnchanged, reviewedChanged: s.reviewedChanged, autoShare: s.autoShare, proposalAccuracy: s.proposalAccuracy });
  }
  return out;
}

export interface Advice {
  level: 'block' | 'review' | 'ok' | 'info';
  text: string;
  /** Vart knappen leder: leverantörer eller inställningar. */
  action?: 'suppliers' | 'settings';
}

export interface RuleCandidate { supplierId: string; supplierName: string; streak: number }

/**
 * Leverantörer med en regel som bara föreslår, där förslaget stämt de senaste gångerna utan
 * en enda ändring. De kan bli automatiska.
 */
export function ruleCandidates(rows: OutcomeRow[]): RuleCandidate[] {
  const by = new Map<string, OutcomeRow[]>();
  for (const r of rows) {
    if (!r.supplierId || r.approvedByHuman !== true || r.proposedAccount == null) continue;
    if (r.ruleMode !== 'suggest' && r.ruleMode !== 'shadow') continue;
    by.set(r.supplierId, [...(by.get(r.supplierId) ?? []), r]);
  }
  const out: RuleCandidate[] = [];
  for (const [supplierId, rs] of by) {
    if (rs.some((r) => r.accountChanged)) continue; // rs har bara rader med förslag
    if (rs.length >= RULE_STREAK) out.push({ supplierId, supplierName: rs[0]!.supplierName, streak: rs.length });
  }
  return out.sort((a, b) => b.streak - a.streak);
}

const kr = (ore: number) => new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 }).format(ore / 100);
const list = (names: string[]) => {
  const u = [...new Set(names)];
  return u.length <= 2 ? u.join(' och ') : `${u.slice(0, 2).join(', ')} och ${u.length - 2} till`;
};

/** Nästa steg, strängaste först. */
export function advise(s: Summary, rows: OutcomeRow[], ctx: { autoLimitOre: number; days: number }): Advice[] {
  const out: Advice[] = [];
  const wrong = rows.filter((r) => r.autoError);
  if (wrong.length) {
    out.push({
      level: 'block', action: 'suppliers',
      text: `${wrong.length} automatisk${wrong.length === 1 ? ' bokning' : 'a bokningar'} var fel (${list(wrong.map((r) => r.supplierName))}). ${new Set(wrong.map((r) => r.supplierId)).size === 1 ? 'Regeln sattes' : 'Reglerna sattes'} på förslag igen. Höj inte gränsen förrän det varit felfritt i fyra veckor.`,
    });
  }
  const changed = rows.filter((r) => r.accountChanged && r.ruleMode && r.proposedAccount != null);
  if (changed.length) {
    out.push({ level: 'review', action: 'suppliers', text: `Kontot i förslaget ändrades ${changed.length} gång${changed.length === 1 ? '' : 'er'} för leverantörer med regel (${list(changed.map((r) => r.supplierName))}). Se över de reglerna.` });
  }
  if (s.decided < MIN_DECIDED) {
    out.push({ level: 'info', text: `${s.decided} avgjord${s.decided === 1 ? 't' : 'a'} underlag de senaste ${ctx.days} dagarna. Det behövs minst ${MIN_DECIDED} för att dra slutsatser, så fortsätt som nu.` });
    return out;
  }
  for (const c of ruleCandidates(rows)) {
    if (wrong.some((r) => r.supplierId === c.supplierId)) continue;
    out.push({ level: 'ok', action: 'suppliers', text: `Förslaget för ${c.supplierName} har stämt ${c.streak} av ${c.streak} gånger. Regeln kan bli automatisk.` });
  }
  const overLimit = s.couldHaveBeenAuto.filter((x) => x.reasons.includes('OVER_CLIENT_LIMIT'));
  if (!wrong.length && s.reviewedChanged === 0 && overLimit.length >= 3) {
    const max = Math.max(...overLimit.map((x) => x.totalOre));
    const limit = Math.ceil(max / 50_000) * 50_000;
    if (limit > ctx.autoLimitOre) {
      out.push({ level: 'ok', action: 'settings', text: `Med gränsen ${kr(limit)} kr hade ${overLimit.length} underlag till gått automatiskt, och förslaget var rätt på alla. Gränsen är ${kr(ctx.autoLimitOre)} kr nu.` });
    }
  }
  if (!out.length) out.push({ level: 'info', text: 'Inget att ändra just nu. Allt som granskats har stämt, och inget pekar på en högre gräns än i dag.' });
  return out;
}
