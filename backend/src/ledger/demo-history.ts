/**
 * Påhittad historik för demohuvudboken (LEDGER=memory): leverantörsfakturor som om de
 * bokförts i Fortnox före Bok. Alla namn och nummer är syntetiska.
 */
import type { HistoryInvoice, HistoryVoucher } from '../domain/history.js';
import type { CustomerInvoice } from './port.js';

/** Org.nr med giltig kontrollsiffra ur nio siffror. */
function orgnr(nine: string) {
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    const d = Number(nine[i]) * (i % 2 === 0 ? 2 : 1);
    sum += d > 9 ? d - 9 : d;
  }
  return `${nine.slice(0, 6)}-${nine.slice(6)}${(10 - (sum % 10)) % 10}`;
}

const SUPPLIERS = [
  { no: '11', name: 'Nordvik Kontorsmaterial AB', org: orgnr('556712340'), account: 6110, rate: 25, every: 1, net: [96000, 148000] },
  { no: '12', name: 'Bergström IT-drift AB', org: orgnr('559023411'), account: 6540, rate: 25, every: 1, net: [399200, 399200] },
  { no: '13', name: 'Fjällhyra Fastigheter AB', org: orgnr('556981127'), account: 5010, rate: 25, every: 3, net: [2880000, 2880000] },
  { no: '14', name: 'Ljungby Telekom AB', org: orgnr('556640218'), account: 6212, rate: 25, every: 1, net: [55900, 71200] },
  { no: '15', name: 'Kustväg Transport AB', org: orgnr('559187602'), account: 0, rate: 0, every: 2, net: [180000, 260000] },
  { no: '16', name: 'Hallands Revision KB', org: orgnr('969775103'), account: 6530, rate: 25, every: 12, net: [1850000, 1850000] },
  { no: '17', name: 'Cloudnest Ltd', org: null, account: 6540, rate: 0, every: 1, net: [42000, 42000] },
] as const;

export function demoLedgerHistory(today = new Date()): HistoryInvoice[] {
  const out: HistoryInvoice[] = [];
  let n = 4000;
  for (let m = 23; m >= 1; m--) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - m, 5));
    for (const s of SUPPLIERS) {
      if (m % s.every !== 0) continue;
      const net = s.net[0] + ((m * 7919) % (s.net[1] - s.net[0] + 1));
      // Transporterna är bokförda på olika konton och med olika moms: där lärs inget.
      const account = s.account || (m % 4 === 0 ? 5611 : 5800);
      const rate = s.account ? s.rate : m % 4 === 0 ? 25 : 6;
      const vat = Math.round((net * rate) / 100);
      out.push({
        externalId: String(n++), supplierNo: s.no, supplierOrgnr: s.org, supplierName: s.name, date: d.toISOString().slice(0, 10),
        currency: s.org ? 'SEK' : 'EUR', totalOre: net + vat, vatOre: vat,
        rows: [{ account, debitOre: net, creditOre: 0 }, ...(vat ? [{ account: 2641, debitOre: vat, creditOre: 0 }] : []), { account: 2440, debitOre: 0, creditOre: net + vat }],
      });
    }
  }
  return out;
}

/** Kortköp och autogiron som bokförts som verifikationer, utan leverantörsfaktura. */
const VOUCHER_COSTS = [
  { text: 'Kortköp SKRIVLY', account: 6540, rate: 25, net: 23900 },
  { text: 'Autogiro TELVIK MOBIL', account: 6212, rate: 25, net: 39920 },
  { text: 'Kortköp PARKAB', account: 5615, rate: 25, net: 12000 },
] as const;

export function demoVoucherHistory(today = new Date()): HistoryVoucher[] {
  const out: HistoryVoucher[] = [];
  for (let m = 23; m >= 1; m--) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - m, 12)).toISOString().slice(0, 10);
    VOUCHER_COSTS.forEach((c, i) => {
      const net = c.net + ((m * 131 * (i + 1)) % 900);
      const vat = Math.round((net * c.rate) / 100);
      out.push({
        externalId: `1:A${m * 10 + i}`, date: d, description: `${c.text} ${d}`, referenceType: 'MANUAL',
        rows: [{ account: c.account, debitOre: net, creditOre: 0 }, { account: 2641, debitOre: vat, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: net + vat }],
      });
    });
    // Försäljning varje månad, och en molntjänst från ett annat EU-land (omvänd skattskyldighet).
    const sale = 18500000 + ((m * 7717) % 2400000);
    out.push({
      externalId: `1:F${m}`, date: d, description: `Kundfaktura ${2000 + m}`, referenceType: 'INVOICE',
      rows: [{ account: 1510, debitOre: Math.round(sale * 1.25), creditOre: 0 }, { account: 3001, debitOre: 0, creditOre: sale }, { account: 2611, debitOre: 0, creditOre: Math.round(sale * 0.25) }],
    });
    out.push({
      externalId: `1:E${m}`, date: d, description: 'Kortköp CLOUDNEST EU', referenceType: 'MANUAL',
      rows: [{ account: 6540, debitOre: 42000, creditOre: 0 }, { account: 2645, debitOre: 10500, creditOre: 0 }, { account: 2614, debitOre: 0, creditOre: 10500 }, { account: 1930, debitOre: 0, creditOre: 42000 }],
    });
  }
  return out;
}

/** Kundfakturor för demon: några obetalda (två förfallna) och ett halvår betalda. */
export function demoCustomerInvoices(today = new Date()): { unpaid: CustomerInvoice[]; paid: CustomerInvoice[] } {
  const day = (offset: number) => new Date(today.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
  const inv = (no: number, customer: string, dateOff: number, totalOre: number, paidOff: number | null, partial = 0): CustomerInvoice => ({
    number: String(no), customer, date: day(dateOff), dueDate: day(dateOff + 30), currency: 'SEK', totalOre,
    balanceOre: paidOff == null ? totalOre - partial : 0, sent: true, paidDate: paidOff == null ? null : day(dateOff + 30 + paidOff),
  });
  const unpaid = [
    inv(2041, 'Lindqvist Fastighetsförvaltning AB', -52, 8750000, null),
    inv(2044, 'Härnö Bygg AB', -41, 3125000, null, 1000000),
    inv(2047, 'Vänerstrand Bostäder AB', -24, 14062500, null),
    inv(2049, 'Lindqvist Fastighetsförvaltning AB', -10, 6250000, null),
    inv(2050, 'Ekbacken Förvaltning AB', -3, 4687500, null),
  ];
  const customers = ['Lindqvist Fastighetsförvaltning AB', 'Härnö Bygg AB', 'Vänerstrand Bostäder AB', 'Ekbacken Förvaltning AB'];
  const lateness = [14, 2, -1, 0];
  const paid: CustomerInvoice[] = [];
  for (let i = 0; i < 14; i++) {
    const c = i % 4;
    paid.push(inv(2026 + i, customers[c]!, -175 + i * 10, 5000000 + ((i * 7919) % 6000000), lateness[c]! + (i % 3)));
  }
  return { unpaid, paid };
}

/**
 * Hela demohuvudboken som verifikationer: historiken ovan, betalningar av leverantörs- och
 * kundfakturor, och momsredovisning varje kvartal utom det senast avslutade (så att avstämningen
 * har något att påpeka).
 */
export function demoLedgerVouchers(history: HistoryInvoice[], vouchers: HistoryVoucher[], booked: HistoryVoucher[], today = new Date()): HistoryVoucher[] {
  const t = today.toISOString().slice(0, 10);
  const plus = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
  const out: HistoryVoucher[] = [...vouchers, ...booked];
  // Två datorer köpta förra året: skrivs av på fem år i bokslutet.
  const y1 = today.getUTCFullYear() - 1;
  out.push({ externalId: `D${y1}`, date: `${y1}-03-10`, description: 'Datorer, Kontorsdata Norden AB', referenceType: 'MANUAL',
    rows: [{ account: 1250, debitOre: 3_480_000, creditOre: 0 }, { account: 2641, debitOre: 870_000, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: 4_350_000 }] });
  for (const i of history.filter((x) => x.currency === 'SEK')) {
    out.push({ externalId: `L${i.externalId}`, date: i.date, description: `Leverantörsfaktura ${i.supplierName}`, referenceType: 'SUPPLIERINVOICE', rows: i.rows });
    if (plus(i.date, 25) < t) {
      out.push({ externalId: `LB${i.externalId}`, date: plus(i.date, 25), description: `Betalning ${i.supplierName}`, referenceType: 'SUPPLIERPAYMENT',
        rows: [{ account: 2440, debitOre: i.totalOre, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: i.totalOre }] });
    }
  }
  for (const v of vouchers.filter((x) => x.referenceType === 'INVOICE')) {
    const amount = v.rows.find((r) => r.account === 1510)!.debitOre;
    if (plus(v.date, 60) < t) {
      out.push({ externalId: `KB${v.externalId}`, date: plus(v.date, 32), description: `Inbetalning ${v.description}`, referenceType: 'INVOICEPAYMENT',
        rows: [{ account: 1930, debitOre: amount, creditOre: 0 }, { account: 1510, debitOre: 0, creditOre: amount }] });
    }
  }
  // Momsredovisning per kvartal: 2610–2649 förs till 2650, och betalas från skattekontot.
  const quarters: string[] = [];
  for (let d = new Date(Date.UTC(today.getUTCFullYear() - 2, 0, 1)); ; d.setUTCMonth(d.getUTCMonth() + 3)) {
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 3, 0)).toISOString().slice(0, 10);
    if (end >= t) break;
    quarters.push(end);
  }
  let from = '0000-00-00';
  for (const end of quarters.slice(0, -1)) {
    const net = new Map<number, number>();
    for (const v of out) if (v.date > from && v.date <= end) for (const r of v.rows) if (r.account >= 2610 && r.account <= 2649) net.set(r.account, (net.get(r.account) ?? 0) + r.debitOre - r.creditOre);
    const rows = [...net].filter(([, n]) => n !== 0).map(([account, n]) => ({ account, debitOre: n < 0 ? -n : 0, creditOre: n > 0 ? n : 0 }));
    const total = [...net.values()].reduce((s, n) => s + n, 0);
    rows.push({ account: 2650, debitOre: total > 0 ? total : 0, creditOre: total < 0 ? -total : 0 });
    out.push({ externalId: `M${end}`, date: end, description: `Momsredovisning ${end}`, referenceType: 'MANUAL', rows });
    if (total < 0) out.push({ externalId: `MI${end}`, date: plus(end, 40), description: 'Inbetalning till skattekontot', referenceType: 'MANUAL',
      rows: [{ account: 1630, debitOre: -total, creditOre: 0 }, { account: 1930, debitOre: 0, creditOre: -total }] });
    out.push({ externalId: `MS${end}`, date: plus(end, 43), description: 'Moms dragen från skattekontot', referenceType: 'MANUAL',
      rows: [{ account: 2650, debitOre: total < 0 ? -total : 0, creditOre: total > 0 ? total : 0 }, { account: 1630, debitOre: total > 0 ? total : 0, creditOre: total < 0 ? -total : 0 }] });
    from = end;
  }
  return out.filter((v) => v.date < t);
}

/** Kontonamn i demon, enligt BAS. */
export const DEMO_ACCOUNT_NAMES: Record<number, string> = {
  1510: 'Kundfordringar', 1630: 'Avräkning för skatter och avgifter (skattekonto)', 1930: 'Företagskonto', 2081: 'Aktiekapital', 2091: 'Balanserad vinst eller förlust',
  1250: 'Datorer', 1259: 'Ackumulerade avskrivningar på datorer', 1790: 'Övriga förutbetalda kostnader och upplupna intäkter', 2099: 'Årets resultat', 2512: 'Beräknad inkomstskatt', 2990: 'Övriga upplupna kostnader och förutbetalda intäkter', 2440: 'Leverantörsskulder', 2611: 'Utgående moms på försäljning inom Sverige, 25 %', 2614: 'Utgående moms omvänd skattskyldighet, 25 %', 2641: 'Debiterad ingående moms',
  2645: 'Beräknad ingående moms på förvärv från utlandet', 2650: 'Redovisningskonto för moms', 2893: 'Skulder till närstående personer',
  3001: 'Försäljning inom Sverige, 25 % moms', 5010: 'Lokalhyra', 5410: 'Förbrukningsinventarier', 5611: 'Drivmedel för personbilar', 5615: 'Leasing av personbilar',
  5800: 'Resekostnader', 6110: 'Kontorsmateriel', 6212: 'Mobiltelefon', 6530: 'Redovisningstjänster', 6540: 'IT-tjänster',
};
