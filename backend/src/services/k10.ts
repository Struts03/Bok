/**
 * K10, blanketten för kvalificerade andelar i fåmansföretag, som ägaren lämnar med sin egen deklaration.
 * Löneunderlaget tas från räkenskapsåret som slutar året före, utdelningen ur utbetalningar från 2898
 * under inkomståret, eller anges för hand. Ägarandel, sparat utrymme och räntebaserat utrymme kommer
 * från uppgifterna under Lön eller utdelning.
 */
import { withClients, type Db } from '../db/pool.js';
import { IBB, K10_FIRST_YEAR, k10 } from '../domain/owner.js';
import { NotAllowedError } from './invoices.js';
import { ownerAdvice } from './owner.js';


/** Inkomståret att visa: före maj året efter är det förra årets K10 som ska lämnas, annars årets. */
export function defaultK10Year(today: string) {
  const y = Number(today.slice(0, 4));
  return Math.max(K10_FIRST_YEAR, Number(today.slice(5, 7)) <= 5 ? y - 1 : y);
}

export async function k10Report(db: Db, clientId: string, year: number, today = new Date().toISOString().slice(0, 10)) {
  const adv = await ownerAdvice(db, clientId, today);
  const inputs = adv.inputs;
  const data = await withClients(db, [clientId], async (tx) => {
    const sumRows = async (where: string, params: unknown[]) => Number((await tx.query(
      `SELECT coalesce(sum(r.debit_ore - r.credit_ore),0)::bigint AS s FROM ledger_rows r JOIN ledger_vouchers v ON v.id = r.voucher_id
       JOIN ledger_years y ON y.year_id = v.year_id WHERE ${where}`, params)).rows[0].s);
    // Löneunderlaget: räkenskapsåret som slutar året före inkomståret.
    const prev = (await tx.query(
      `SELECT year_id, to_char(from_date,'YYYY-MM-DD') AS from, to_char(to_date,'YYYY-MM-DD') AS to FROM ledger_years
       WHERE extract(year FROM to_date) = $1 ORDER BY to_date DESC LIMIT 1`, [year - 1])).rows[0] ?? null;
    const salaries = prev ? await sumRows('v.year_id = $1 AND r.account BETWEEN 7000 AND 7299', [prev.year_id]) : null;
    const own = prev ? await sumRows('v.year_id = $1 AND r.account BETWEEN 7220 AND 7229', [prev.year_id]) : null;
    // Utdelning som betalats ut under inkomståret: debet på 2898 (outtagen vinstutdelning).
    const covered = (await tx.query(
      `SELECT bool_or(from_date <= make_date($1,1,1)) AND bool_or(to_date >= make_date($1,12,31)) AS ok FROM ledger_years`, [year])).rows[0]?.ok ?? false;
    const paid = await sumRows('v.voucher_date BETWEEN make_date($1,1,1) AND make_date($1,12,31) AND r.account = 2898 AND r.debit_ore > 0', [year]);
    const override = (await tx.query('SELECT dividend_ore, updated_by, updated_at FROM k10_inputs WHERE year = $1', [year])).rows[0] ?? null;
    return { prev, salaries, own, paid, covered: !!covered, override };
  });

  const warnings: string[] = [];
  if (year < K10_FIRST_YEAR) return { year, available: false as const, reason: `Bok räknar K10 från inkomståret ${K10_FIRST_YEAR}. För tidigare år gäller de gamla 3:12-reglerna.` };
  if (!IBB[year - 1]) return { year, available: false as const, reason: `Inkomstbasbeloppet för ${year - 1} saknas i Boks regeltabell.` };
  if (!data.prev) warnings.push(`Bokföringen för räkenskapsåret som slutar ${year - 1} finns inte i Boks kopia. Löneunderlaget räknas som noll, så det lönebaserade utrymmet kan bli för lågt.`);
  const share = inputs.ownershipPct / 100;
  const companyDividend = data.override?.dividend_ore != null ? null : data.paid;
  const dividend = data.override?.dividend_ore != null ? Number(data.override.dividend_ore) : Math.round(data.paid * share);
  if (data.override?.dividend_ore == null && !data.covered) warnings.push(`Boks kopia av bokföringen täcker inte hela ${year}. Ange utdelningen för hand om den inte stämmer.`);
  if (year >= Number(today.slice(0, 4))) warnings.push(`${year} är inte slut. Siffrorna gäller i dag och ändras om mer delas ut eller lön betalas före årsskiftet.`);
  const salariesPrev = data.salaries ?? 0;
  const ownPrev = data.own || (inputs.ownershipPct >= 100 ? salariesPrev : 0);
  const r = k10(year, { ownershipPct: inputs.ownershipPct, salariesPrevOre: salariesPrev, ownSalaryPrevOre: ownPrev, savedOre: inputs.savedOre, interestSpaceOre: inputs.interestSpaceOre, dividendOre: dividend, municipalPct: inputs.municipalPct });
  if (r.asWorkOre > 0) warnings.push('Utdelningen är större än gränsbeloppet. Det som överstiger beskattas som lön (inkomst av tjänst), upp till 90 inkomstbasbelopp.');
  if (inputs.savedOre === 0) warnings.push('Sparat utdelningsutrymme är 0. Har du sparat utrymme från tidigare K10, ange det under Lön eller utdelning → Dina uppgifter.');
  if (inputs.ownershipPct < 100) warnings.push('Varje delägare lämnar en egen K10. Den här gäller ägarandelen under Dina uppgifter.');
  return {
    year, available: true as const, k10: r, inputs: { ownershipPct: inputs.ownershipPct, savedOre: inputs.savedOre, interestSpaceOre: inputs.interestSpaceOre, municipalPct: inputs.municipalPct },
    basis: { salaryYear: data.prev ? { from: data.prev.from, to: data.prev.to } : null, salariesOre: salariesPrev, ownSalaryOre: ownPrev },
    dividend: { manual: data.override?.dividend_ore != null, companyPaidOre: companyDividend, updatedBy: data.override?.updated_by ?? null, updatedAt: data.override?.updated_at ?? null },
    // Inkomstdeklaration 1 lämnas senast 2 maj året efter. VERIFIERA.
    due: `${year + 1}-05-02`,
    warnings,
  };
}

export async function saveK10Dividend(db: Db, clientId: string, year: number, dividendOre: number | null, actor: string) {
  if (year < K10_FIRST_YEAR) throw new NotAllowedError(`Bok räknar K10 från inkomståret ${K10_FIRST_YEAR}`);
  await withClients(db, [clientId], (tx) => tx.query(
    `INSERT INTO k10_inputs (client_id, year, dividend_ore, updated_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (client_id, year) DO UPDATE SET dividend_ore = EXCLUDED.dividend_ore, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [clientId, year, dividendOre, actor]));
}
