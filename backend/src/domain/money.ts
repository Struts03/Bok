/**
 * Belopp hanteras alltid som heltal i öre. Aldrig flyttal för pengar.
 */

export type Ore = number;

/** Tolkar "12 500,00", "12500.00", "−4 100,00" eller "-4100" till öre. */
export function parseSek(input: string): Ore {
  const s = input
    .replace(/−/g, '-')
    .replace(/[\s  ]/g, '')
    .replace(/kr|sek/gi, '');
  const m = /^(-)?(\d+)(?:[.,](\d{1,2}))?$/.exec(s);
  if (!m) throw new Error(`Ogiltigt belopp: "${input}"`);
  const ore = Number(m[2]) * 100 + Number((m[3] ?? '0').padEnd(2, '0'));
  return m[1] ? -ore : ore;
}

/** Moms på ett nettobelopp, avrundat till närmaste öre. rate i procent, t.ex. 25. */
export function vatOn(net: Ore, ratePercent: number): Ore {
  // Räkna i hundradels procent för att undvika flyttalsfel (12,5 % stöds också).
  const bp = Math.round(ratePercent * 100);
  const raw = net * bp;
  const q = Math.trunc(raw / 10000);
  const rest = Math.abs(raw % 10000);
  return rest >= 5000 ? q + Math.sign(raw) : q;
}

const fmt = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatSek(ore: Ore): string {
  return fmt.format(ore / 100);
}

/** Säkerställer att ett värde är ett heltal i öre. */
export function assertOre(v: number, what: string): Ore {
  if (!Number.isSafeInteger(v)) throw new Error(`${what} måste vara ett heltal i öre, fick ${v}`);
  return v;
}
