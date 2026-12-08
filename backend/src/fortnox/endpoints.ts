/**
 * Alla Fortnox-adresser och fältnamn som systemet använder, samlade på ett ställe.
 *
 * VERIFIERA: allt i den här filen bygger på Fortnox API så som vi känner till det,
 * men har inte kunnat kontrolleras mot den aktuella API-referensen
 * (https://apps.fortnox.se/apidocs) eller mot ett testbolag. Etapp 0 ska gå igenom
 * varje rad, markera den som verifierad och rätta det som skiljer sig.
 */

export const FORTNOX = {
  apiBase: 'https://api.fortnox.se/3',
  // VERIFIERA: OAuth-adresser, livslängd för token och att refresh-token roterar vid varje förnyelse.
  authorizeUrl: 'https://apps.fortnox.se/oauth-v1/auth',
  tokenUrl: 'https://apps.fortnox.se/oauth-v1/token',
  // VERIFIERA: exakta scopenamn. Bekräftat i Fortnox guide: bookkeeping, supplierinvoice, payment.
  scopes: ['bookkeeping', 'supplierinvoice', 'supplier', 'payment', 'inbox', 'connectfile', 'settings', 'companyinformation'],
  // Enligt Fortnox OpenAPI-specifikation: 25 anrop per 5 sekunder och access-token.
  rateLimit: { requests: 25, perMs: 5000 },
  requestTimeoutMs: 20000,
} as const;

export const PATHS = {
  suppliers: '/suppliers',
  supplier: (no: string) => `/suppliers/${encodeURIComponent(no)}`,
  supplierInvoices: '/supplierinvoices',
  supplierInvoice: (givenNumber: string) => `/supplierinvoices/${encodeURIComponent(givenNumber)}`,
  // VERIFIERA: bokföring av leverantörsfaktura som PUT-action.
  supplierInvoiceBookkeep: (givenNumber: string) => `/supplierinvoices/${encodeURIComponent(givenNumber)}/bookkeep`,
  vouchers: '/vouchers',
  // VERIFIERA: hur en enskild verifikation hämtas (serie, nummer och räkenskapsår).
  voucher: (series: string, no: number, year: number) => `/vouchers/${encodeURIComponent(series)}/${no}?financialyear=${year}`,
  // VERIFIERA: filuppladdning till inkorgen och kopplingar mellan fil och faktura/verifikation.
  inbox: '/inbox',
  supplierInvoiceFileConnections: '/supplierinvoicefileconnections',
  voucherFileConnections: '/voucherfileconnections',
  // VERIFIERA: att låst period kan läsas här och att svaret har EndDate.
  lockedPeriod: '/settings/lockedperiod',
  financialYears: '/financialyears',
  // VERIFIERA: betalning av leverantörsfaktura. InvoiceNumber är fakturans GivenNumber,
  // och betalningen bokförs med en separat PUT-action precis som fakturan.
  supplierInvoicePayments: '/supplierinvoicepayments',
  supplierInvoicePayment: (no: string) => `/supplierinvoicepayments/${encodeURIComponent(no)}`,
  supplierInvoicePaymentBookkeep: (no: string) => `/supplierinvoicepayments/${encodeURIComponent(no)}/bookkeep`,
} as const;

/**
 * Fält i Fortnox där vi skriver vårt eget id (marker) så att en bokning kan
 * hittas efter en timeout. VERIFIERA att fälten finns, är skrivbara och syns i läsning.
 */
export const MARKER_FIELDS = {
  supplierInvoice: 'Comments',
  voucher: 'Description',
  // VERIFIERA: att Information finns på betalningen. Sökningen efter en betalning
  // använder faktura, belopp och datum, så markern är bara ett extra spår.
  supplierPayment: 'Information',
} as const;
