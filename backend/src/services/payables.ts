/**
 * Leverantörsreskontran i Fortnox: obetalda leverantörsfakturor, oavsett om de kom via Bok eller registrerades
 * direkt i Fortnox. Läses färskt, så att det som redan betalats i Fortnox inte matchas igen.
 */
import type { LedgerPayable, LedgerPort } from '../ledger/port.js';

/** Obetalda leverantörsfakturor, eller null om de inte går att läsa just nu. */
export async function ledgerPayables(ledger: LedgerPort): Promise<LedgerPayable[] | null> {
  if (!ledger.unpaidSupplierInvoices) return null;
  try {
    return await ledger.unpaidSupplierInvoices();
  } catch {
    return null;
  }
}

/** Det som återstår att betala på bokförda fakturor, för jämförelse med 2440. Null om någon är i annan valuta. */
export function payablesOutstandingOre(list: LedgerPayable[] | null): number | null {
  if (!list) return null;
  const booked = list.filter((x) => x.booked);
  if (booked.some((x) => x.currency !== 'SEK')) return null;
  return booked.reduce((a, x) => a + x.balanceOre, 0);
}
