import { randomBytes } from 'node:crypto';
import { decide } from '../domain/decision.js';
import type { DecisionContext, InvoiceFacts, Outcome, PaidWith, RuleVersion, VoucherLine } from '../domain/types.js';
import { assertBalanced, linesFor } from '../domain/voucher.js';
import { audit, withClients, type Db, type Tx } from '../db/pool.js';
import type { LedgerPort } from '../ledger/port.js';
import type { IntentPayload } from '../outbox/worker.js';
import type { DocumentStore } from '../storage/documents.js';
import { assertCard, receiptCreditAccount } from './cards.js';
import { ensureQuestion, questionForChecks } from './customer.js';
import { ruleFromVoucherHistory, suggestRuleFromHistory } from './rules.js';

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}
export class NotAllowedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotAllowedError';
  }
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
/** Vårt id som skrivs in i Fortnox, t.ex. BI-7F3KQ2MX. */
export function newMarker(): string {
  return 'BI-' + [...randomBytes(8)].map((b) => ALPHABET[b % ALPHABET.length]).join('');
}

export interface IncomingDocument {
  filename: string;
  mime: string;
  channel: 'email' | 'upload' | 'photo' | 'peppol' | 'fortnox';
  /** Filens id i Fortnox inkorg, när den hämtades därifrån. */
  ledgerFileId?: string;
  bytes: Buffer;
  /** För kvitton: hur köpet betalades, om uppladdaren sa det. */
  paidWith?: PaidWith;
  /** Kortet köpet gjordes med, om det inte var bankkortet. */
  cardId?: string | null;
}

/** Steg 1: spara originalet. Samma fil två gånger ger samma dokument. */
export async function registerDocument(db: Db, store: DocumentStore, clientId: string, d: IncomingDocument, actor: string) {
  const { key, sha256 } = await store.put(clientId, d.bytes);
  return withClients(db, [clientId], async (tx) => {
    if (d.cardId && d.paidWith === 'own_money') throw new NotAllowedError('Ett utlägg betalas inte med företagets kort');
    const card = await assertCard(tx, d.cardId);
    const ins = await tx.query(
      `INSERT INTO documents (client_id, sha256, storage_key, filename, mime, size_bytes, channel, paid_with, card_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (client_id, sha256) DO NOTHING RETURNING id`,
      [clientId, sha256, key, d.filename, d.mime, d.bytes.length, d.channel, card ? 'company_card' : d.paidWith ?? null, card?.id ?? null],
    );
    if (ins.rows[0]) {
      await audit(tx, { clientId, actor, entity: 'document', entityId: ins.rows[0].id, action: 'received', data: { filename: d.filename, sha256 } });
      return { documentId: ins.rows[0].id as string, duplicate: false };
    }
    const ex = await tx.query('SELECT id FROM documents WHERE client_id = $1 AND sha256 = $2', [clientId, sha256]);
    return { documentId: ex.rows[0].id as string, duplicate: true };
  });
}

export interface FieldSource {
  name: string;
  value: string;
  page?: number;
  bbox?: [number, number, number, number];
  sourceText?: string;
  method: string;
  confidence: number;
}

const DOC_TYPE_BY_KIND = { invoice: 'supplier_invoice', credit_note: 'credit_note', receipt: 'receipt' } as const;

/** Steg 2: spara det tolkningen läst ut, med källa per fält. Stoppar logiska dubbletter. */
export async function registerInvoice(db: Db, clientId: string, documentId: string, f: InvoiceFacts, sources: FieldSource[], actor: string) {
  return withClients(db, [clientId], async (tx) => {
    const kind = f.kind;
    const dup = await tx.query(
      'SELECT id FROM invoices WHERE client_id = $1 AND supplier_orgnr = $2 AND kind = $3 AND invoice_no = $4',
      [clientId, f.supplierOrgnr, kind, f.invoiceNo],
    );
    if (dup.rows[0]) {
      await tx.query("UPDATE documents SET doc_type = $2 WHERE id = $1", [documentId, DOC_TYPE_BY_KIND[kind]]);
      await audit(tx, { clientId, actor, entity: 'document', entityId: documentId, action: 'duplicate_invoice', data: { of: dup.rows[0].id } });
      return { invoiceId: dup.rows[0].id as string, duplicate: true };
    }
    const sup = await tx.query('SELECT id FROM suppliers WHERE client_id = $1 AND orgnr = $2', [clientId, f.supplierOrgnr]);
    const r = await tx.query(
      `INSERT INTO invoices (client_id, document_id, kind, supplier_id, supplier_orgnr, supplier_name, invoice_no, credit_for_invoice_no,
         invoice_date, due_date, currency, net_ore, vat_ore, total_ore, vat_rates, buyer_orgnr, bankgiro, ocr)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      [clientId, documentId, kind, sup.rows[0]?.id ?? null, f.supplierOrgnr, f.supplierName, f.invoiceNo, f.creditForInvoiceNo ?? null,
        f.invoiceDate, f.dueDate ?? null, f.currency, f.netOre, f.vatOre, f.totalOre, f.vatRates, f.buyerOrgnr ?? null, f.bankgiro ?? null, f.ocr ?? null],
    );
    const id = r.rows[0].id as string;
    await tx.query("UPDATE documents SET doc_type = $2, extraction_status = 'done', extraction_lease_until = NULL WHERE id = $1", [documentId, DOC_TYPE_BY_KIND[kind]]);
    for (const s of sources) {
      await tx.query(
        `INSERT INTO extracted_fields (client_id, invoice_id, name, value, page, bbox, source_text, method, confidence)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [clientId, id, s.name, s.value, s.page ?? null, s.bbox ? JSON.stringify(s.bbox) : null, s.sourceText ?? null, s.method, s.confidence],
      );
    }
    await audit(tx, { clientId, actor, entity: 'invoice', entityId: id, action: 'extracted', data: { invoiceNo: f.invoiceNo, totalOre: f.totalOre } });
    return { invoiceId: id, duplicate: false };
  });
}

const STATUS_BY_OUTCOME: Record<Outcome, string> = {
  auto: 'auto_approved', ask_customer: 'awaiting_customer', consultant: 'awaiting_review', block: 'blocked',
};

function rowToFacts(inv: Record<string, any>, fields: Array<{ name: string; confidence: string; bbox: unknown }>, channel: InvoiceFacts['channel']): InvoiceFacts {
  return {
    kind: inv.kind, supplierOrgnr: inv.supplier_orgnr, supplierName: inv.supplier_name, invoiceNo: inv.invoice_no,
    invoiceDate: inv.invoice_date, dueDate: inv.due_date ?? undefined, currency: inv.currency,
    netOre: Number(inv.net_ore), vatOre: Number(inv.vat_ore), totalOre: Number(inv.total_ore), vatRates: (inv.vat_rates as string[]).map(Number),
    buyerOrgnr: inv.buyer_orgnr ?? undefined, bankgiro: inv.bankgiro ?? undefined, ocr: inv.ocr ?? undefined, channel,
    // Tolkningen sparar ett fält per metod; samstämmighet kräver att alla metoder gav samma värde.
    fields: [...new Set(fields.map((x) => x.name))].map((name) => {
      const fs = fields.filter((x) => x.name === name);
      return {
        name,
        hasSource: fs.some((x) => x.bbox != null),
        confidence: Math.min(...fs.map((x) => Number(x.confidence))),
        methodsAgree: new Set(fs.map((x) => (x as any).value)).size === 1,
      };
    }),
  };
}

/**
 * Steg 3: kontering och beslut. Huvudbokens låsta period läses före transaktionen.
 * Vid utfallet auto skapas bokningen direkt i utkorgen.
 */
export async function propose(db: Db, ledger: LedgerPort, clientId: string, invoiceId: string, actor: string) {
  const lockedThrough = await ledger.lockedThrough();
  return withClients(db, [clientId], async (tx) => {
    const inv = (await tx.query("SELECT i.*, to_char(i.invoice_date,'YYYY-MM-DD') AS invoice_date, to_char(i.due_date,'YYYY-MM-DD') AS due_date, d.channel, d.paid_with AS doc_paid_with, d.card_id AS doc_card_id FROM invoices i JOIN documents d ON d.id = i.document_id WHERE i.id = $1 FOR UPDATE OF i", [invoiceId])).rows[0];
    if (!inv) throw new Error('Fakturan finns inte');
    const client = (await tx.query('SELECT * FROM clients WHERE id = $1', [clientId])).rows[0];
    // Kvitto: betalsättet från uppladdningen, annars bolagets standard.
    if (inv.kind === 'receipt' && !inv.paid_with) {
      // Sa uppladdaren hur köpet betalades gäller det, och kort utan id är bankkortet.
      // Annars bolagets standard: betalsätt och standardkort.
      inv.paid_with = inv.doc_paid_with ?? client.receipt_paid_with_default;
      inv.card_id = inv.paid_with !== 'company_card' ? null : inv.doc_paid_with ? inv.doc_card_id ?? null : client.default_card_id ?? null;
      await tx.query('UPDATE invoices SET paid_with = $2, card_id = $3 WHERE id = $1', [invoiceId, inv.paid_with, inv.card_id]);
    }
    const fields = (await tx.query('SELECT name, value, confidence, bbox FROM extracted_fields WHERE invoice_id = $1', [invoiceId])).rows;
    const facts = rowToFacts(inv, fields, inv.channel);
    const findSupplier = async () => (await tx.query('SELECT id, bankgiro FROM suppliers WHERE client_id = $1 AND orgnr = $2', [clientId, inv.supplier_orgnr])).rows[0];
    let supplier = await findSupplier();
    let rule = supplier ? await activeRule(tx, supplier.id) : undefined;
    // Ingen regel: kanske har leverantören bokförts som verifikationer i huvudboken (t.ex. kortköp).
    if (!rule && await ruleFromVoucherHistory(tx, clientId, inv.supplier_orgnr, inv.supplier_name)) {
      supplier = await findSupplier();
      rule = await activeRule(tx, supplier.id);
    }
    const median = supplier
      ? (await tx.query(
        `SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY t) AS m FROM (
           SELECT abs(total_ore) AS t FROM invoices WHERE supplier_id = $1 AND status = 'booked'
           UNION ALL SELECT abs(total_ore) FROM ledger_history WHERE supplier_id = $1 AND currency = 'SEK') x`, [supplier.id])).rows[0]?.m
      : null;
    const possible = (await tx.query(
      `SELECT 1 FROM invoices WHERE client_id = $1 AND id <> $2 AND supplier_orgnr = $3 AND invoice_date = $4 AND total_ore = $5 AND status NOT IN ('rejected','duplicate') LIMIT 1`,
      [clientId, invoiceId, inv.supplier_orgnr, inv.invoice_date, inv.total_ore],
    )).rowCount;
    const ctx: DecisionContext = {
      client: { orgnr: client.orgnr, autoLimitOre: Number(client.auto_limit_ore) },
      supplier: supplier ? { bankgiro: supplier.bankgiro } : undefined,
      rule, lockedThrough, duplicate: possible ? 'possible' : 'none',
      supplierMedianOre: median != null ? Number(median) : null, minFieldConfidence: 0.9,
    };
    const d = decide(facts, ctx);
    // Utan regel: tolkningens kontoförslag fylls i, om det inte är osäkert. Utfallet blir ändå granskning (NO_RULE).
    const suggested = !rule && inv.account_suggestion && inv.account_suggestion.certainty !== 'low' ? Number(inv.account_suggestion.account) : null;
    const account = rule?.account ?? suggested;
    const lines = account && facts.currency === 'SEK' && facts.vatRates.length <= 1 ? linesFor(facts, account, await receiptCreditAccount(tx, client, inv.paid_with, inv.card_id)) : [];
    const p = await tx.query(
      'INSERT INTO proposals (client_id, invoice_id, rule_version_id, lines, checks, outcome, reasons) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id',
      [clientId, invoiceId, rule?.id ?? null, JSON.stringify(lines), JSON.stringify(d.checks), d.outcome, d.reasons],
    );
    const proposalId = p.rows[0].id as string;
    await tx.query('UPDATE invoices SET status = $2, supplier_id = $3, version = version + 1 WHERE id = $1', [invoiceId, STATUS_BY_OUTCOME[d.outcome], supplier?.id ?? null]);
    await audit(tx, { clientId, actor, entity: 'invoice', entityId: invoiceId, action: `decision:${d.outcome}`, data: { proposalId, reasons: d.reasons, ruleVersion: rule?.version, ...(suggested && !rule ? { suggestedAccount: suggested } : {}) } });
    if (d.outcome === 'ask_customer') {
      await ensureQuestion(tx, clientId, invoiceId, inv.document_id, questionForChecks(d.checks), actor);
    }
    let intentId: string | null = null;
    if (d.outcome === 'auto') {
      intentId = inv.kind === 'receipt'
        ? await createReceiptIntent(tx, clientId, inv, client.receipt_series, lines, proposalId, null)
        : await createSupplierInvoiceIntent(tx, clientId, inv, supplier, lines, proposalId, null);
    }
    return { proposalId, decision: d, intentId };
  });
}

async function activeRule(tx: Tx, supplierId: string): Promise<RuleVersion | undefined> {
  const r = await tx.query(
    `SELECT v.* FROM rule_versions v JOIN rules r ON r.id = v.rule_id
     WHERE r.supplier_id = $1 AND (v.mode <> 'auto' OR v.approved_by IS NOT NULL)
     ORDER BY v.version DESC LIMIT 1`,
    [supplierId],
  );
  const v = r.rows[0];
  return v ? { id: v.id, version: v.version, account: v.account, vatRate: Number(v.vat_rate), limitOre: v.limit_ore != null ? Number(v.limit_ore) : null, mode: v.mode } : undefined;
}

/** Ett kvitto bokas som en verifikation, med originalet bifogat. */
async function createReceiptIntent(tx: Tx, clientId: string, inv: Record<string, any>, series: string, lines: VoucherLine[], proposalId: string, approvedBy: string | null) {
  assertBalanced(lines);
  const payload: IntentPayload = {
    documentId: inv.document_id,
    voucher: {
      series, transactionDate: inv.invoice_date,
      description: `Kvitto ${inv.supplier_name || inv.supplier_orgnr}${inv.paid_with === 'own_money' ? ', utlägg' : ''}`.slice(0, 200),
      lines,
    },
  };
  const marker = newMarker();
  try {
    const r = await tx.query(
      `INSERT INTO booking_intents (client_id, invoice_id, proposal_id, marker, kind, payload, approved_by)
       VALUES ($1,$2,$3,$4,'voucher',$5,$6) RETURNING id`,
      [clientId, inv.id, proposalId, marker, JSON.stringify(payload), approvedBy],
    );
    await audit(tx, { clientId, actor: approvedBy ?? 'regelmotor', entity: 'booking_intent', entityId: r.rows[0].id, action: 'planned', data: { marker, invoiceId: inv.id } });
    return r.rows[0].id as string;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new ConflictError('Kvittot har redan en aktiv bokning');
    throw e;
  }
}

async function createSupplierInvoiceIntent(tx: Tx, clientId: string, inv: Record<string, any>, supplier: { id: string } | undefined, lines: VoucherLine[], proposalId: string, approvedBy: string | null) {
  if (!supplier) throw new NotAllowedError('Leverantören måste finnas i registret innan fakturan bokförs');
  assertBalanced(lines);
  const s = (await tx.query('SELECT orgnr, name, bankgiro, ledger_supplier_no FROM suppliers WHERE id = $1', [supplier.id])).rows[0];
  const payload: IntentPayload = {
    documentId: inv.document_id,
    supplierInvoice: {
      supplierId: supplier.id,
      supplier: { orgnr: s.orgnr, name: s.name, bankgiro: s.bankgiro, ledgerSupplierNo: s.ledger_supplier_no },
      invoiceNo: inv.invoice_no, invoiceDate: inv.invoice_date, dueDate: inv.due_date, currency: inv.currency,
      totalOre: Number(inv.total_ore), vatOre: Number(inv.vat_ore), ocr: inv.ocr, lines,
    },
  };
  const marker = newMarker();
  try {
    const r = await tx.query(
      `INSERT INTO booking_intents (client_id, invoice_id, proposal_id, marker, kind, payload, approved_by)
       VALUES ($1,$2,$3,$4,'supplier_invoice',$5,$6) RETURNING id`,
      [clientId, inv.id, proposalId, marker, JSON.stringify(payload), approvedBy],
    );
    await audit(tx, { clientId, actor: approvedBy ?? 'regelmotor', entity: 'booking_intent', entityId: r.rows[0].id, action: 'planned', data: { marker, invoiceId: inv.id } });
    return r.rows[0].id as string;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new ConflictError('Fakturan har redan en aktiv bokning');
    throw e;
  }
}

/**
 * Konsulten godkänner ett förslag. expectedVersion skyddar mot att två konsulter
 * beslutar om samma faktura samtidigt. Ett ändrat konto ändrar aldrig regeln.
 */
export async function approve(db: Db, user: { id: string; name: string }, clientId: string, proposalId: string, opts: { expectedVersion: number; account?: number; paidWith?: PaidWith; cardId?: string | null }) {
  return withClients(db, [clientId], async (tx) => {
    const p = (await tx.query('SELECT * FROM proposals WHERE id = $1', [proposalId])).rows[0];
    if (!p) throw new Error('Förslaget finns inte');
    const upd = await tx.query(
      `UPDATE invoices SET status = 'approved', version = version + 1
       WHERE id = $1 AND version = $2 AND status = 'awaiting_review'
       RETURNING *, to_char(invoice_date,'YYYY-MM-DD') AS invoice_date, to_char(due_date,'YYYY-MM-DD') AS due_date`,
      [p.invoice_id, opts.expectedVersion],
    );
    const inv = upd.rows[0];
    if (!inv) {
      const cur = (await tx.query('SELECT status, version FROM invoices WHERE id = $1', [p.invoice_id])).rows[0];
      if (cur?.status === 'blocked') throw new NotAllowedError('Fakturan är blockerad och kan inte godkännas direkt. Lös orsaken först.');
      throw new ConflictError(`Fakturan har ändrats av någon annan (status ${cur?.status}, version ${cur?.version})`);
    }
    const supplier = inv.supplier_id ? { id: inv.supplier_id as string } : undefined;
    const receipt = inv.kind === 'receipt';
    const client = (await tx.query('SELECT * FROM clients WHERE id = $1', [clientId])).rows[0];
    // Betalsätt och kort kan ändras vid godkännandet. cardId null betyder bankkortet.
    const payChange = receipt && (opts.paidWith !== undefined || opts.cardId !== undefined);
    if (payChange) {
      const paidWith = opts.cardId ? 'company_card' : opts.paidWith ?? inv.paid_with;
      if (opts.cardId && opts.paidWith === 'own_money') throw new NotAllowedError('Ett utlägg betalas inte med företagets kort');
      const card = opts.cardId !== undefined ? await assertCard(tx, opts.cardId) : undefined;
      inv.paid_with = paidWith;
      inv.card_id = paidWith !== 'company_card' ? null : card !== undefined ? card?.id ?? null : inv.card_id;
      await tx.query('UPDATE invoices SET paid_with = $2, card_id = $3 WHERE id = $1', [inv.id, inv.paid_with, inv.card_id]);
    }
    let lines: VoucherLine[] = p.lines;
    const cost = opts.account ?? (p.lines as VoucherLine[])[0]?.account;
    if (cost && (opts.account || payChange)) {
      lines = linesFor({ kind: inv.kind, netOre: Number(inv.net_ore), vatOre: Number(inv.vat_ore), totalOre: Number(inv.total_ore) }, cost, await receiptCreditAccount(tx, client, inv.paid_with, inv.card_id));
    }
    if (opts.account && p.lines[0]?.account && opts.account !== p.lines[0].account) {
      // Signal till regelgranskningen. Regeln själv ändras inte. Utan förslag finns inget att ändra.
      await audit(tx, { clientId, actor: user.name, entity: 'rule_signal', entityId: inv.supplier_id ?? inv.supplier_orgnr, action: 'account_overridden', data: { proposalId, from: p.lines[0]?.account ?? null, to: opts.account } });
    }
    if (lines.length === 0) throw new NotAllowedError(`Konto saknas. Ange ett konto för ${receipt ? 'kvittot' : 'fakturan'}.`);
    const intentId = receipt
      ? await createReceiptIntent(tx, clientId, inv, client.receipt_series, lines, proposalId, user.id)
      : await createSupplierInvoiceIntent(tx, clientId, inv, supplier, lines, proposalId, user.id);
    await audit(tx, { clientId, actor: user.name, entity: 'invoice', entityId: inv.id, action: 'approved', data: { proposalId, intentId } });
    // Tredje gången samma konto väljs för leverantören: föreslå en regel.
    const suggestedRule = supplier && cost
      ? await suggestRuleFromHistory(tx, user, clientId, supplier.id, cost, (inv.vat_rates as string[]).map(Number))
      : null;
    return { intentId, suggestedRule };
  });
}

/** Avvisa en faktura (t.ex. fel mottagare eller inte ett underlag). Den bokförs aldrig. */
export async function rejectInvoice(db: Db, user: { id: string; name: string }, clientId: string, invoiceId: string, opts: { expectedVersion: number; reason: string }) {
  return withClients(db, [clientId], async (tx) => {
    const r = await tx.query(
      `UPDATE invoices SET status = 'rejected', version = version + 1
       WHERE id = $1 AND version = $2 AND status IN ('awaiting_review','blocked','awaiting_customer','extracted') RETURNING id`,
      [invoiceId, opts.expectedVersion],
    );
    if (!r.rows[0]) throw new ConflictError('Fakturan har ändrats av någon annan eller går inte att avvisa i sitt läge');
    await audit(tx, { clientId, actor: user.name, entity: 'invoice', entityId: invoiceId, action: 'rejected', data: { reason: opts.reason } });
  });
}

/** Lösning på blockering för ändrat bankgiro: en människa bekräftar, sedan körs beslutet om. */
export async function confirmBankDetails(db: Db, user: { id: string; name: string }, clientId: string, supplierId: string, bankgiro: string) {
  await withClients(db, [clientId], async (tx) => {
    const r = await tx.query(
      'UPDATE suppliers SET bankgiro = $2, bank_details_verified_by = $3, bank_details_verified_at = now() WHERE id = $1 RETURNING bankgiro',
      [supplierId, bankgiro, user.id],
    );
    if (!r.rows[0]) throw new Error('Leverantören finns inte');
    await audit(tx, { clientId, actor: user.name, entity: 'supplier', entityId: supplierId, action: 'bank_details_confirmed', data: { bankgiro } });
  });
}
