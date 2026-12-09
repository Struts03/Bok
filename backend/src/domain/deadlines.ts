/**
 * Tidsgränser för aktiebolagets årliga uppgifter. Rena funktioner.
 * VERIFIERA mot Skatteverket och Bolagsverket (gick inte att nå när detta skrevs).
 */

const endOfMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);

/** Årsstämman inom sex månader och årsredovisningen till Bolagsverket inom en månad därefter. */
export function annualReportDue(yearEnd: string) {
  const y = Number(yearEnd.slice(0, 4));
  const m = Number(yearEnd.slice(5, 7));
  return { meeting: endOfMonth(y, m + 6), filing: endOfMonth(y, m + 7) };
}

/**
 * Inkomstdeklaration 2 på papper, efter månaden räkenskapsåret slutar (Skatteverkets tabell).
 * Lämnas den digitalt kan den få senare datum.
 */
export function ink2Due(yearEnd: string): string {
  const y = Number(yearEnd.slice(0, 4));
  const m = Number(yearEnd.slice(5, 7));
  if (m <= 4) return `${y}-11-15`;
  if (m <= 6) return `${y}-12-15`;
  if (m <= 8) return `${y + 1}-01-15`;
  return `${y + 1}-07-01`;
}
