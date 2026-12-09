import { audit, withClients, type Db, type Tx } from '../db/pool.js';
import {
  LedgerRejected,
  LedgerUncertain,
  type LedgerPort,
  type LedgerRef,
  type SupplierInvoicePayload,
  type SupplierPaymentPayload,
  type CustomerPaymentPayload,
  type VoucherPayload,
} from '../ledger/port.js';
import type { DocumentStore } from '../storage/documents.js';

/**
 * Utkorgen. Varje bokning går genom tillstånden:
 *
 *   planned ──skicka──▶ sending ──svar──▶ created ──bokför + bifoga──▶ booked
 *                         │
 *                         └─timeout/5xx─▶ unknown ──hittad──▶ created
 *                                            └─inte hittad efter flera sökningar─▶ planned (nytt försök)
 *                                                                                 eller needs_human
 *
 * Med skrivspärren på (clients.write_approval) skapas skrivningar som inte en människa godkänt i held, och
 * utkorgen rör dem inte förrän de släpps till planned. Ett osäkert utfall skickas aldrig igen av sig själv:
 * det går till verify och en människa avgör. En betalning skickas inte heller om fakturan redan har en
 * betalning med samma belopp nära i tid, eller om det som återstår på fakturan är mindre än beloppet.
 *
 * Grundregel: ett skrivande anrop som kan ha gått igenom görs aldrig om förrän
 * vi har sökt i Fortnox efter vår marker och inte hittat den.
 */

export interface IntentPayload {
  supplierInvoice?: SupplierInvoicePayload & { supplierId: string };
  voucher?: VoucherPayload;
  /** Betalning av en leverantörsfaktura vi själva bokfört. invoiceId är vår faktura. */
  /** invoiceId är null för en faktura som bara finns i Fortnox. */
  supplierPayment?: SupplierPaymentPayload & { invoiceId: string | null };
  /** Inbetalning på en kundfaktura i huvudboken. */
  customerPayment?: CustomerPaymentPayload;
  documentId?: string;
}

export interface WorkerOptions {
  leaseMs: number;
  /** Vänta så här länge efter en timeout innan första sökningen. */
  reconcileGraceMs: number;
  /** Antal sökningar utan träff innan ett nytt försök tillåts. */
  reconcileBeforeResend: number;
  maxSendAttempts: number;
  actor: string;
}

/** Betalningar med samma belopp på samma faktura så här nära i tid kan vara samma betalning. */
export const PAYMENT_NEAR_DAYS = 5;

const DEFAULTS: WorkerOptions = { leaseMs: 120_000, reconcileGraceMs: 30_000, reconcileBeforeResend: 2, maxSendAttempts: 3, actor: 'utkorg' };

type Row = {
  id: string; client_id: string; invoice_id: string | null; bank_transaction_id: string | null; marker: string; kind: 'supplier_invoice' | 'voucher' | 'supplier_payment' | 'customer_payment';
  payload: IntentPayload; state: string; send_attempts: number; reconcile_attempts: number; ledger_ref: LedgerRef | null;
  file_attached: boolean; state_changed_at: Date;
  /** Skrivspärren är på för bolaget. */
  gated: boolean;
};

export class OutboxWorker {
  private o: WorkerOptions;

  constructor(
    private db: Db,
    private ledgerFor: (clientId: string) => LedgerPort,
    private docs: DocumentStore,
    opts: Partial<WorkerOptions> = {},
  ) {
    this.o = { ...DEFAULTS, ...opts };
  }

  /** Bearbetar det som väntar. Returnerar antal rader som berördes. */
  async runOnce(): Promise<number> {
    const due = await this.db.query('SELECT id, client_id FROM pending_booking_intents($1)', [100]);
    for (const r of due.rows) await this.process(r.id, r.client_id);
    return due.rowCount ?? 0;
  }

  private tx<T>(clientId: string, fn: (tx: Tx) => Promise<T>) {
    return withClients(this.db, [clientId], fn);
  }

  /** Tar ett lås på raden. Returnerar null om någon annan redan arbetar med den. */
  private async claim(id: string, clientId: string): Promise<Row | null> {
    return this.tx(clientId, async (tx) => {
      const r = await tx.query(
        `UPDATE booking_intents SET lease_until = now() + ($2 || ' milliseconds')::interval
         WHERE id = $1 AND (lease_until IS NULL OR lease_until < now()) AND state IN ('planned','sending','unknown','created')
         RETURNING *, (SELECT c.write_approval FROM clients c WHERE c.id = booking_intents.client_id) AS gated`,
        [id, String(this.o.leaseMs)],
      );
      return (r.rows[0] as Row) ?? null;
    });
  }

  private async move(row: Row, state: string, extra: { ref?: LedgerRef; error?: string; resetReconcile?: boolean; fileAttached?: boolean; incSend?: boolean; incReconcile?: boolean; keepLease?: boolean } = {}) {
    await this.tx(row.client_id, async (tx) => {
      await tx.query(
        `UPDATE booking_intents SET state = $2,
           ledger_ref = coalesce($3::jsonb, ledger_ref),
           last_error = $4,
           reconcile_attempts = CASE WHEN $5 THEN 0 WHEN $8 THEN reconcile_attempts + 1 ELSE reconcile_attempts END,
           file_attached = file_attached OR $6,
           send_attempts = send_attempts + CASE WHEN $7 THEN 1 ELSE 0 END,
           lease_until = CASE WHEN $9 THEN lease_until ELSE NULL END,
           state_changed_at = CASE WHEN state = $2 THEN state_changed_at ELSE now() END
         WHERE id = $1`,
        [row.id, state, extra.ref ? JSON.stringify(extra.ref) : null, extra.error ?? null, !!extra.resetReconcile, !!extra.fileAttached, !!extra.incSend, !!extra.incReconcile, !!extra.keepLease],
      );
      if (state !== row.state) {
        await audit(tx, { clientId: row.client_id, actor: this.o.actor, entity: 'booking_intent', entityId: row.id, action: `${row.state}->${state}`, data: { marker: row.marker, ref: extra.ref, error: extra.error } });
      }
      if (row.invoice_id && (state === 'booked' || state === 'failed' || state === 'needs_human')) {
        const status = state === 'booked' ? 'booked' : 'awaiting_review';
        await tx.query('UPDATE invoices SET status = $2, version = version + 1 WHERE id = $1', [row.invoice_id, status]);
      }
      if (row.bank_transaction_id && (state === 'booked' || state === 'failed' || state === 'needs_human')) {
        // En misslyckad bankbokning går till konsulten med felet som anteckning.
        await tx.query(
          `UPDATE bank_transactions SET status = $2, note = CASE WHEN $2 = 'booked' THEN note ELSE $3 END, version = version + 1 WHERE id = $1`,
          [row.bank_transaction_id, state === 'booked' ? 'booked' : 'awaiting_review', extra.error ?? null],
        );
      }
    });
  }

  async process(id: string, clientId: string): Promise<void> {
    const row = await this.claim(id, clientId);
    if (!row) return;
    const ledger = this.ledgerFor(clientId);
    try {
      if (row.state === 'planned') return await this.send(row, ledger);
      // sending med utgånget lås betyder att en worker dog mitt i anropet.
      if (row.state === 'sending') return await this.move(row, 'unknown', { error: 'Worker avbröts under skickning' });
      if (row.state === 'unknown') return await this.reconcile(row, ledger);
      if (row.state === 'created') return await this.finalize(row, ledger);
    } catch (e) {
      // Oväntade fel: släpp låset och försök igen senare utan att byta tillstånd.
      await this.move(row, row.state, { error: (e as Error).message });
    }
  }

  private supplierNo(row: Row, ledger: LedgerPort): Promise<string> {
    const p = row.payload.supplierInvoice!;
    return ledger.ensureSupplier(p.supplier);
  }

  private async send(row: Row, ledger: LedgerPort) {
    if (row.send_attempts >= this.o.maxSendAttempts) {
      return this.move(row, 'needs_human', { error: `Gav upp efter ${row.send_attempts} försök` });
    }
    // Spara att vi skickar innan anropet görs. Kraschar vi efteråt vet vi att det kan ha gått igenom.
    await this.move(row, 'sending', { incSend: true, keepLease: true });
    row.state = 'sending';
    try {
      let ref: LedgerRef;
      if (row.kind === 'supplier_invoice') {
        const p = row.payload.supplierInvoice!;
        const supplierNo = await this.supplierNo(row, ledger);
        await this.saveSupplierNo(row, p.supplierId, supplierNo);
        // Kan redan vara registrerad direkt i Fortnox (t.ex. från inkorgen). Samma leverantör, fakturanummer och belopp
        // är samma faktura: den bokförs inte igen. Annat belopp stoppas för en människa.
        ref = (await ledger.findSupplierInvoice(p, supplierNo, row.marker)) ?? (await ledger.createSupplierInvoice(p, supplierNo, row.marker));
      } else if (row.kind === 'supplier_payment') {
        // Kan redan vara registrerad, t.ex. av Fortnox egen bankkoppling: registrera den inte två gånger.
        const found = await ledger.findSupplierPayment(row.payload.supplierPayment!, row.marker);
        if (!found && row.gated) { const why = await this.paymentDoubt(row, ledger); if (why) return this.move(row, 'verify', { error: why }); }
        ref = found ?? (await ledger.createSupplierPayment(row.payload.supplierPayment!, row.marker));
      } else if (row.kind === 'customer_payment') {
        if (!ledger.createCustomerPayment) throw new LedgerRejected('Huvudboken kan inte registrera inbetalningar på kundfakturor');
        // Fortnox egen bankkoppling kan redan ha prickat av fakturan: registrera den inte två gånger.
        const found = await ledger.findCustomerPayment?.(row.payload.customerPayment!, row.marker) ?? null;
        if (!found && row.gated) { const why = await this.paymentDoubt(row, ledger); if (why) return this.move(row, 'verify', { error: why }); }
        ref = found ?? (await ledger.createCustomerPayment(row.payload.customerPayment!, row.marker));
      } else {
        await this.assertInboxFileUnused(row, ledger);
        ref = await ledger.createVoucher(row.payload.voucher!, row.marker);
      }
      await this.move(row, 'created', { ref, keepLease: true });
      row.state = 'created';
      row.ledger_ref = ref;
      await this.finalize(row, ledger);
    } catch (e) {
      if (e instanceof LedgerRejected) return this.move(row, 'failed', { error: e.message });
      if (e instanceof LedgerUncertain) return this.move(row, 'unknown', { error: e.message, resetReconcile: true });
      // Fel innan anropet (t.ex. leverantörssökning) räknas också som osäkert.
      return this.move(row, 'unknown', { error: (e as Error).message, resetReconcile: true });
    }
  }

  /**
   * Skäl att inte registrera en betalning utan att en människa tittat: en betalning med samma belopp
   * högst PAYMENT_NEAR_DAYS dagar isär finns redan på fakturan (t.ex. registrerad av Fortnox bankkoppling
   * med valutadag i stället för bokföringsdag), eller så återstår mindre än beloppet. Null om inget talar emot.
   */
  private async paymentDoubt(row: Row, ledger: LedgerPort): Promise<string | null> {
    const sp = row.payload.supplierPayment, cp = row.payload.customerPayment;
    const kind = sp ? 'supplier' as const : 'customer' as const;
    const ref = sp ? sp.invoiceRef : cp!.invoiceNumber;
    const amount = (sp ?? cp)!.amountOre, date = (sp ?? cp)!.paymentDate;
    const kr = (o: number) => `${(o / 100).toLocaleString('sv-SE', { minimumFractionDigits: 2 })} kr`;
    if (ledger.paymentsOn) {
      const near = (await ledger.paymentsOn(kind, ref)).filter((x) => x.amountOre === amount && Math.abs(Date.parse(x.date) - Date.parse(date)) <= PAYMENT_NEAR_DAYS * 86_400_000);
      if (near.length) return `Fakturan ${ref} har redan ${near.length === 1 ? 'en betalning' : `${near.length} betalningar`} på ${kr(amount)} (${near.map((x) => `nr ${x.number} den ${x.date}`).join(', ')}). Kontrollera om det är samma betalning.`;
    }
    if (sp && ledger.unpaidSupplierInvoices) {
      const inv = (await ledger.unpaidSupplierInvoices()).find((x) => x.givenNumber === ref);
      if (!inv) return `Leverantörsfakturan ${ref} är inte längre obetald i Fortnox.`;
      if (inv.balanceOre < amount) return `Det återstår ${kr(inv.balanceOre)} på leverantörsfakturan ${ref}, mindre än betalningen på ${kr(amount)}.`;
    }
    if (cp && ledger.customerInvoices) {
      const inv = (await ledger.customerInvoices(date)).unpaid.find((x) => x.number === ref);
      if (!inv) return `Kundfakturan ${ref} är inte längre obetald i Fortnox.`;
      if (inv.balanceOre < amount) return `Det återstår ${kr(inv.balanceOre)} på kundfakturan ${ref}, mindre än inbetalningen på ${kr(amount)}.`;
    }
    return null;
  }

  /**
   * Ett kvitto från Fortnox inkorg som inte längre ligger där har kopplats i Fortnox, alltså troligen bokförts där.
   * Då skapas ingen verifikation: en människa får avgöra.
   */
  private async assertInboxFileUnused(row: Row, ledger: LedgerPort) {
    if (!row.payload.documentId || !ledger.inboxFiles || row.file_attached) return;
    const fileId = await this.tx(row.client_id, async (tx) =>
      (await tx.query('SELECT ledger_file_id FROM documents WHERE id = $1', [row.payload.documentId])).rows[0]?.ledger_file_id as string | null,
    );
    if (!fileId) return;
    const inbox = await ledger.inboxFiles();
    if (!inbox.some((f) => f.id === fileId)) {
      throw new LedgerRejected('Underlaget finns inte längre i Fortnox inkorg. Det har troligen bokförts direkt i Fortnox. Kontrollera innan du bokför det i Bok.');
    }
  }

  private async saveSupplierNo(row: Row, supplierId: string, no: string) {
    await this.tx(row.client_id, (tx) =>
      tx.query('UPDATE suppliers SET ledger_supplier_no = $2 WHERE id = $1 AND ledger_supplier_no IS DISTINCT FROM $2', [supplierId, no]),
    );
    row.payload.supplierInvoice!.supplier.ledgerSupplierNo = no;
  }

  private async reconcile(row: Row, ledger: LedgerPort) {
    if (Date.now() - new Date(row.state_changed_at).getTime() < this.o.reconcileGraceMs) {
      return this.move(row, 'unknown', { error: 'Väntar innan sökning i Fortnox' });
    }
    try {
      let found: LedgerRef | null;
      if (row.kind === 'supplier_invoice') {
        const p = row.payload.supplierInvoice!;
        const supplierNo = await this.supplierNo(row, ledger);
        found = await ledger.findSupplierInvoice(p, supplierNo, row.marker);
      } else if (row.kind === 'supplier_payment') {
        found = await ledger.findSupplierPayment(row.payload.supplierPayment!, row.marker);
      } else if (row.kind === 'customer_payment') {
        if (!ledger.findCustomerPayment) throw new LedgerRejected('Huvudboken kan inte söka inbetalningar på kundfakturor');
        found = await ledger.findCustomerPayment(row.payload.customerPayment!, row.marker);
      } else {
        found = await ledger.findVoucher(row.payload.voucher!, row.marker);
      }
      if (found) {
        await this.move(row, 'created', { ref: found, keepLease: true });
        row.state = 'created';
        row.ledger_ref = found;
        return await this.finalize(row, ledger);
      }
      if (row.reconcile_attempts + 1 >= this.o.reconcileBeforeResend && row.gated) {
        // Med spärren skickas inget igen av sig själv: en människa kontrollerar i Fortnox.
        return this.move(row, 'verify', { error: 'Svaret från Fortnox uteblev och skrivningen hittas inte. Kontrollera i Fortnox innan den skickas igen.', resetReconcile: true });
      }
      if (row.reconcile_attempts + 1 >= this.o.reconcileBeforeResend) {
        // Säkert efter flera sökningar utan träff: bokningen skapades inte.
        return this.move(row, 'planned', { error: 'Inte hittad i Fortnox, nytt försök tillåts', resetReconcile: true });
      }
      return this.move(row, 'unknown', { error: 'Inte hittad i Fortnox ännu', incReconcile: true });
    } catch (e) {
      if (e instanceof LedgerRejected) return this.move(row, 'needs_human', { error: e.message });
      return this.move(row, 'unknown', { error: (e as Error).message });
    }
  }

  private async finalize(row: Row, ledger: LedgerPort) {
    const ref = row.ledger_ref!;
    try {
      if (ref.kind === 'supplier_invoice') await ledger.bookkeepSupplierInvoice(ref);
      if (ref.kind === 'supplier_payment') await ledger.bookkeepSupplierPayment(ref);
      if (ref.kind === 'customer_payment') await ledger.bookkeepCustomerPayment?.(ref);
      let attached = row.file_attached;
      if (!attached && row.payload.documentId) {
        const doc = await this.tx(row.client_id, async (tx) =>
          (await tx.query('SELECT storage_key, filename, mime, ledger_file_id FROM documents WHERE id = $1', [row.payload.documentId])).rows[0],
        );
        if (doc) {
          await ledger.attachFile(ref, { filename: doc.filename, mime: doc.mime, bytes: await this.docs.get(doc.storage_key), ledgerFileId: doc.ledger_file_id ?? undefined });
          attached = true;
          // Spara direkt, så att filen inte bifogas två gånger om nästa steg misslyckas.
          await this.move(row, 'created', { fileAttached: true, keepLease: true });
        }
      }
      await this.move(row, 'booked', { fileAttached: attached });
    } catch (e) {
      if (e instanceof LedgerRejected) return this.move(row, 'needs_human', { error: e.message });
      return this.move(row, 'created', { error: (e as Error).message });
    }
  }
}
