/**
 * Alla Fortnox-adresser och fältnamn som systemet använder, samlade på ett ställe.
 *
 * Kontrollerat 2026-12-08 mot Fortnox OpenAPI-specifikation (https://apps.fortnox.se/apidocs)
 * och guiderna om behörighet, scopes och rate limits på fortnox.se/developer: sökvägar,
 * fältnamn och scopenamn nedan finns där. Det som står kvar som VERIFIERA går bara att
 * avgöra mot ett riktigt bolag (beteende, inte format).
 */

export const FORTNOX = {
  apiBase: 'https://api.fortnox.se/3',
  // Enligt guiden: token gäller 3 600 s. VERIFIERA: om refresh-token roterar (vi sparar alltid den nya).
  authorizeUrl: 'https://apps.fortnox.se/oauth-v1/auth',
  tokenUrl: 'https://apps.fortnox.se/oauth-v1/token',
  // Scopenamnen enligt Fortnox scope-tabell. settings täcker låst period och betalsätt.
  // invoice: kundfakturorna läses (obetalda och nyss betalda). Inget skrivs.
  scopes: ['bookkeeping', 'supplierinvoice', 'supplier', 'payment', 'inbox', 'connectfile', 'settings', 'companyinformation', 'invoice'],
  // Enligt guiden: 300 anrop per minut per client id och bolag, glidande fönster på 5 s.

  rateLimit: { requests: 25, perMs: 5000 },
  requestTimeoutMs: 20000,
} as const;

export const PATHS = {
  suppliers: '/suppliers',
  supplier: (no: string) => `/suppliers/${encodeURIComponent(no)}`,
  supplierInvoices: '/supplierinvoices',
  supplierInvoice: (givenNumber: string) => `/supplierinvoices/${encodeURIComponent(givenNumber)}`,
  supplierInvoiceBookkeep: (givenNumber: string) => `/supplierinvoices/${encodeURIComponent(givenNumber)}/bookkeep`,
  vouchers: '/vouchers',
  // financialyear är räkenskapsårets id, samma som Voucher.Year i svaren.
  voucher: (series: string, no: number, year: number) => `/vouchers/${encodeURIComponent(series)}/${no}?financialyear=${year}`,
  // Uppladdning som multipart med fältet file. Svaret har File.Id, som kopplas till fakturan eller verifikationen.
  inbox: '/inbox',
  inboxItem: (id: string) => `/inbox/${encodeURIComponent(id)}`,
  supplierInvoiceFileConnections: '/supplierinvoicefileconnections',
  voucherFileConnections: '/voucherfileconnections',
  // Svaret: { LockedPeriod: { EndDate } }.
  lockedPeriod: '/settings/lockedperiod',
  financialYears: '/financialyears',
  // Betalning av leverantörsfaktura, bokförs med en separat PUT-action. Kontot styrs av
  // betalsättet (ModeOfPayment); fältet för konto finns inte på betalningen.
  // VERIFIERA i ett bolag: att InvoiceNumber ska vara fakturans GivenNumber.
  supplierInvoicePayments: '/supplierinvoicepayments',
  supplierInvoicePayment: (no: string) => `/supplierinvoicepayments/${encodeURIComponent(no)}`,
  supplierInvoicePaymentBookkeep: (no: string) => `/supplierinvoicepayments/${encodeURIComponent(no)}/bookkeep`,
  modesOfPayments: '/modesofpayments',
  // Kundfakturor. filter=unpaid ger obetalda (även förfallna), filter=fullypaid helt betalda.
  invoices: '/invoices',
  invoicePayments: '/invoicepayments',
  invoicePayment: (no: string) => `/invoicepayments/${encodeURIComponent(no)}`,
  invoicePaymentBookkeep: (no: string) => `/invoicepayments/${encodeURIComponent(no)}/bookkeep`,
} as const;

/**
 * Fält i Fortnox där vi skriver vårt eget id (marker) så att en bokning kan
 * hittas efter en timeout. Fälten finns och är skrivbara enligt specifikationen.
 * VERIFIERA i ett bolag: att de syns när posten läses tillbaka.
 */
export const MARKER_FIELDS = {
  supplierInvoice: 'Comments',
  voucher: 'Description',
  // Sökningen efter en betalning använder faktura, belopp och datum, så markern är bara ett extra spår.
  supplierPayment: 'Information',
} as const;
