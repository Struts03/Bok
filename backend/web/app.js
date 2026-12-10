// Bok: konsultens arbetsyta och kundens sida. Inget byggsteg, bara moduler i webbläsaren.
import * as pdfjs from '/vendor/pdf.mjs';
pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.mjs';

/* ---------- Små verktyg ---------- */
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
const val = (x) => (x instanceof Raw ? x.s : Array.isArray(x) ? x.map(val).join('') : x === false || x == null ? '' : esc(x));
const h = (str, ...v) => new Raw(str.reduce((a, s, i) => a + s + (i < v.length ? val(v[i]) : ''), ''));

const kr = new Intl.NumberFormat('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const krShort = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 });
const money = (ore, cur = 'SEK') => (ore == null ? '–' : `${kr.format(ore / 100)} ${cur === 'SEK' ? 'kr' : cur}`);
const when = (t) => (t ? new Date(t).toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' }) : '');

async function api(method, url, body) {
  const r = await fetch(url, {
    method, credentials: 'same-origin',
    // Utan innehåll ingen content-type: servern nekar en tom JSON-kropp.
    headers: body === undefined ? { 'x-bok': '1' } : { 'content-type': 'application/json', 'x-bok': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && !url.startsWith('/auth/')) { S.me = null; go('#/logga-in'); throw new Error('Inte inloggad'); }
  if (!r.ok) throw Object.assign(new Error(j.error || `Fel ${r.status}`), { status: r.status });
  return j;
}

function toast(msg, action) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.innerHTML = val(h`<span>${msg}</span>${action ? h`<button>${action.label}</button>` : ''}`);
  if (action) t.querySelector('button').onclick = () => { action.run(); t.remove(); };
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 6000);
}
const fail = (e) => toast(e.message || String(e));

/** Litet formulär i en dialog. Ger värdena eller null. */
function ask({ title, text, fields = [], ok = 'OK', danger = false, body, cancel = 'Avbryt' }) {
  return new Promise((resolve) => {
    const ov = $('#dlg');
    $('#dlgb').innerHTML = val(h`<form class="stack3" id="dlgf">
      <h2>${title}</h2>${text ? h`<p class="mut small" style="margin:0">${text}</p>` : ''}
      ${fields.map((f) => h`<label class="f">${f.label}${f.options
        ? h`<select class="in" name="${f.name}">${f.options.map((o) => h`<option value="${o[0]}" ${o[0] === f.value ? new Raw('selected') : ''}>${o[1]}</option>`)}</select>`
        : f.textarea ? h`<textarea class="in" name="${f.name}" rows="4" ${f.required ? new Raw('required') : ''}>${f.value ?? ''}</textarea>`
        : h`<input class="in" name="${f.name}" value="${f.value ?? ''}" ${f.required ? new Raw('required') : ''} inputmode="${f.inputmode ?? 'text'}" type="${f.type ?? 'text'}">`}</label>`)}
      ${body ?? ''}
      <div class="acts" style="justify-content:flex-end">${cancel ? h`<button type="button" class="btn" data-x>${cancel}</button>` : ''}<button class="btn ${danger ? 'danger' : 'pri'}">${ok}</button></div></form>`);
    ov.classList.add('on');
    const close = (v) => { ov.classList.remove('on'); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') close(null); };
    document.addEventListener('keydown', onKey);
    const x = $('#dlgb [data-x]');
    if (x) x.onclick = () => close(null);
    $('#dlgf').onsubmit = (e) => { e.preventDefault(); close(Object.fromEntries(new FormData(e.target))); };
    ($('#dlgb input,#dlgb select,#dlgb textarea') || $('#dlgb .pri'))?.focus();
  });
}

/* ---------- Ordlista ---------- */
const REASON = {
  DUPLICATE_CERTAIN: 'Dubblett', WRONG_BUYER: 'Fel mottagare', PERIOD_LOCKED: 'Låst period', BANK_DETAILS_CHANGED: 'Nytt bankgiro',
  SUM_MISMATCH: 'Summan går inte ihop', MISSING_INVOICE_FIELDS: 'Uppgifter saknas', EXTRACTION_UNCERTAIN_PHOTO: 'Osäker tolkning (foto)',
  EXTRACTION_UNCERTAIN: 'Osäker tolkning', UNKNOWN_SUPPLIER: 'Ny leverantör', NO_RULE: 'Ingen regel', RULE_NOT_AUTO: 'Regeln föreslår bara',
  VAT_DEVIATION: 'Avvikande moms', MULTIPLE_VAT_RATES: 'Flera momssatser', FOREIGN_CURRENCY: 'Utländsk valuta', CREDIT_NOTE: 'Kreditfaktura',
  OVER_CLIENT_LIMIT: 'Över klientens gräns', OVER_RULE_LIMIT: 'Över regelns gräns', AMOUNT_ANOMALY: 'Ovanligt belopp', POSSIBLE_DUPLICATE: 'Möjlig dubblett',
  REPRESENTATION: 'Representation', RECEIPT_NEGATIVE: 'Retur på kvitto',
};
const BLOCKING = new Set(['DUPLICATE_CERTAIN', 'WRONG_BUYER', 'PERIOD_LOCKED', 'BANK_DETAILS_CHANGED', 'SUM_MISMATCH']);
const FIELD = {
  supplierName: 'Säljare', supplierOrgnr: 'Säljarens org.nr', buyerOrgnr: 'Köparens org.nr', invoiceNo: 'Fakturanummer',
  creditForInvoiceNo: 'Avser faktura', invoiceDate: 'Fakturadatum', dueDate: 'Förfallodatum', currency: 'Valuta',
  netOre: 'Netto', vatOre: 'Moms', totalOre: 'Att betala', vatRates: 'Momssats', bankgiro: 'Bankgiro', ocr: 'OCR',
};
const FIELD_ORDER = Object.keys(FIELD);
const METHOD = { textlager: 'Textlager', llm: 'AI', 'beräknad': 'Beräknad' };
const STATUS = {
  extracted: ['Tolkad', 'mut'], proposed: ['Förslag', 'mut'], auto_approved: ['Bokförs automatiskt', 'ok'], awaiting_review: ['Granska', 'review'],
  awaiting_customer: ['Väntar på kund', 'review'], blocked: ['Blockerad', 'block'], approved: ['Godkänd, bokförs', 'ok'], booked: ['Bokförd', 'ok'],
  rejected: ['Avvisad', 'mut'], duplicate: ['Dubblett', 'mut'],
};
const DOCTYPE = {
  supplier_invoice: 'Leverantörsfaktura', credit_note: 'Kreditfaktura', reminder: 'Påminnelse', receipt: 'Kvitto', customer_invoice: 'Kundfaktura',
  statement: 'Kontoutdrag', contract: 'Avtal', not_accounting: 'Inget underlag', unreadable: 'Oläslig',
};
const EXTRACTION = { pending: ['Tolkas', 'mut'], done: ['Tolkad', 'ok'], needs_human: ['Behöver dig', 'review'], failed: ['Misslyckades', 'block'] };
const PAID = { company_card: 'Företagskort', own_money: 'Utlägg' };
const cardName = (k) => (k.last4 ? `${k.name} ····${k.last4}` : k.name);
/** Val för "Betalt med" på ett kvitto: bankkortet, varje aktivt kort och utlägg. Värdet är "bank", "kort:<id>" eller "own_money". */
const payOptions = (cards, bankLabel = 'Företagskortet') => [['bank', bankLabel], ...cards.filter((k) => k.active !== false).map((k) => [`kort:${k.id}`, cardName(k)]), ['own_money', 'Utlägg, egna pengar']];
const payValue = (paidWith, cardId) => (paidWith === 'own_money' ? 'own_money' : cardId ? `kort:${cardId}` : 'bank');
const payBody = (v) => (v === 'own_money' ? { paidWith: 'own_money', cardId: null } : v.startsWith('kort:') ? { paidWith: 'company_card', cardId: v.slice(5) } : { paidWith: 'company_card', cardId: null });
const CERT = { high: 'säkert', medium: 'ganska säkert', low: 'osäkert' };
const ERRKIND = { account: 'Fel konto', amount: 'Fel belopp', vat: 'Fel moms', date: 'Fel datum', supplier: 'Fel leverantör', not_accounting: 'Inte ett underlag', duplicate: 'Dubblett', other: 'Annat' };
const CHANNEL = { upload: 'Uppladdat', photo: 'Foto', email: 'E-post', peppol: 'E-faktura', fortnox: 'Fortnox inkorg' };
const KIND = { invoice: 'Faktura', credit_note: 'Kreditfaktura', receipt: 'Kvitto', customer_invoice: 'Kundfaktura' };
const BSTATUS = {
  unmatched: ['Väntar på kvitto', 'mut'], matched: ['Kopplad till kvitto', 'ok'], planned: ['Bokförs', 'ok'], booked: ['Bokförd', 'ok'],
  awaiting_customer: ['Frågat kunden', 'review'], awaiting_review: ['Granska', 'review'], ignored: ['Bokförs inte', 'mut'], in_ledger: ['Bokförd i Fortnox', 'ok'],
};
const VAT_OPTS = [['25', '25 %'], ['12', '12 %'], ['6', '6 %'], ['0', 'Ingen moms']];
const MODE = { shadow: 'Skugga', suggest: 'Föreslår', auto: 'Automatisk', paused: 'Pausad' };
const chip = ([label, cls]) => h`<span class="st ${cls}"><i></i>${label}</span>`;
const fmtField = (name, v, cur) => {
  if (v == null || v === '') return '–';
  if (name.endsWith('Ore')) return money(Number(v), cur);
  if (name === 'vatRates') return String(v).split(',').map((x) => `${x.replace('.', ',')} %`).join(', ');
  return v;
};

/* ---------- Tillstånd och routing ---------- */
const S = { me: null, clients: [], customerOf: [], sel: 0, view: null, timer: null };
const go = (hash) => { if (location.hash === hash) route(); else location.hash = hash; };
window.addEventListener('hashchange', route);
const client = (id) => S.clients.find((c) => c.id === id);

async function route() {
  // En andra # pekar ut en rad på sidan (t.ex. en kontroll i stängningen) och ingår inte i routen.
  const hash = (location.hash || '#/').replace(/(#[^#]*)#.*$/, '$1');
  clearTimeout(S.timer);
  S.view = null;
  if (hash === '#/logga-in') return renderLogin();
  let r;
  if ((r = hash.match(/^#\/inbjudan\/([\w-]+)$/))) return renderInvite(r[1]);
  if (!S.me) {
    try { await refreshMe(); } catch { return; }
  }
  const m = (re) => hash.match(re);
  // En kund utan konsultroll hamnar alltid på sin egen sida.
  if (!S.clients.length && S.customerOf.length && !hash.startsWith('#/kund')) return go(`#/kund/${S.customerOf[0].id}`);
  try {
    if ((r = m(/^#\/kund(?:\/([\w-]+))?$/))) await viewCustomer(r[1] || S.customerOf[0]?.id);
    else if ((r = m(/^#\/k\/([\w-]+)\/f\/([\w-]+)$/))) await viewInvoice(r[1], r[2]);
    else if ((r = m(/^#\/k\/([\w-]+)\/u\/([\w-]+)$/))) await viewDocument(r[1], r[2]);
    else if ((r = m(/^#\/k\/([\w-]+)\/underlag$/))) await viewDocuments(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/leverantorer$/))) await viewSuppliers(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/kunder$/))) await viewCustomers(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/installningar$/))) await viewSettings(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/bank$/))) await viewBank(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/utfall(?:\/(\d+))?$/))) await viewReport(r[1], Number(r[2] || 30));
    else if ((r = m(/^#\/k\/([\w-]+)\/moms(?:\/(\d{4}-\d{2}-\d{2}))?$/))) await viewVat(r[1], r[2]);
    else if ((r = m(/^#\/k\/([\w-]+)\/kundfakturor$/))) await viewReceivables(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/avstamning$/))) await viewClosing(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/stangning(?:\/(\d{4}-\d{2}))?$/))) await viewMonthClose(r[1], r[2]);
    else if ((r = m(/^#\/k\/([\w-]+)\/kom-igang$/))) await viewOnboarding(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/bokslut(?:\/(\d{4}))?$/))) await viewYearEnd(r[1], r[2]);
    else if ((r = m(/^#\/k\/([\w-]+)\/arsredovisning(?:\/(\d{4}))?$/))) await viewAnnual(r[1], r[2]);
    else if ((r = m(/^#\/k\/([\w-]+)\/lon-utdelning$/))) await viewOwner(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/k10(?:\/(\d{4}))?$/))) await viewK10(r[1], r[2]);
    else if ((r = m(/^#\/k\/([\w-]+)\/skattekonto$/))) await viewTaxAccount(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/lon$/))) await viewPayroll(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/oversikt$/))) await viewOverview(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/att-gora$/))) await viewTodo(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/manader$/))) await viewMonths(r[1]);
    else if (S.clients.length === 1 && !allPages()) await viewTodo(S.clients[0].id);
    else await viewQueue();
  } catch (e) {
    if (e.message === 'Inte inloggad') return;
    const box = h`<div class="card"><h2>Det gick inte att visa sidan</h2><p class="err">${e.message}</p></div>`;
    if (S.clients.length) shell(box); else kshell(box);
  }
}

async function refreshMe() {
  const me = await api('GET', '/me');
  S.me = me.user; S.clients = me.clients; S.customerOf = me.customerOf || [];
}

function shell(content, active = location.hash) {
  const open = S.clients.reduce((n, c) => n + c.open_invoices + c.open_documents + (c.open_bank || 0), 0);
  const nl = (href, label, extra = '', on = active === href || active.startsWith(href + '/')) => h`<a class="nl ${on ? 'on' : ''}" href="${href}"><span>${label}</span>${extra}</a>`;
  const cur = S.clients.find((c) => active.startsWith(`#/k/${c.id}`));
  const solo = S.clients.length === 1 ? S.clients[0] : null;
  $('#root').innerHTML = val(h`<div class="app">
    <nav class="side" aria-label="Huvudmeny">
      <div class="brand"><i></i><span>Bok</span></div>
      ${S.clients.length > 1 || allPages() ? nl('#/', allPages() ? 'Att göra, alla bolag' : 'Att göra', open ? h`<b>${open}</b>` : '') : ''}
      ${S.clients.length > 1 && (allPages() || !cur) ? h`<div class="grp">Bolag</div>${S.clients.map((c) => nl(`#/k/${c.id}/att-gora`, c.name, c.open_invoices + c.open_documents + (c.open_bank || 0) ? h`<b>${c.open_invoices + c.open_documents + (c.open_bank || 0)}</b>` : '', c.id === cur?.id))}` : ''}
      ${solo || cur ? (allPages() ? clientMenu(solo || cur, nl, S.clients.length === 1) : simpleMenu(solo || cur, nl, active)) : ''}
      <button class="back small" data-act="allpages" style="margin-top:10px">${allPages() ? 'Visa färre sidor' : 'Alla sidor'}</button>
      <div class="who"><span class="who-name">${S.me.name}<br></span><button class="back" data-act="logout">Logga ut</button></div>
    </nav>
    <main id="main" tabindex="-1">${content}</main></div>`);
  $('[data-act=allpages]').onclick = () => { localStorage.setItem(SIMPLE_KEY, allPages() ? '0' : '1'); route(); };
  $('[data-act=logout]').onclick = async () => { await api('POST', '/auth/logout'); S.me = null; go('#/logga-in'); };
}

/** Det enkla läget: tre sidor. */
function simpleMenu(c, nl, active) {
  const k = (path) => `#/k/${c.id}/${path}`;
  const n = c.open_invoices + c.open_documents + (c.open_bank || 0);
  const todoOn = active === '#/' || active.startsWith(k('att-gora')) || /\/(f|u)\//.test(active);
  const monthOn = active.startsWith(k('manader')) || active.startsWith(k('stangning'));
  const setOn = active.startsWith(k('installningar')) || active.startsWith(k('kom-igang'));
  return h`<div class="cmenu"><div class="cname">${c.name}</div>
    ${nl(k('att-gora'), 'Att göra', n ? h`<b>${n}</b>` : '', todoOn)}
    ${nl(k('manader'), 'Månaden', '', monthOn)}
    ${nl(k('installningar'), 'Inställningar', '', setOn)}</div>`;
}

/** Menyn för ett bolag, grupperad efter när arbetet görs. */
function clientMenu(c, nl, showName) {
  const k = (path) => `#/k/${c.id}/${path}`;
  const docs = c.open_invoices + c.open_documents;
  const g = (title, items) => h`<div class="grp">${title}</div>${items}`;
  return h`<div class="cmenu">
    ${showName ? h`<div class="cname">${c.name}</div>` : ''}
    ${nl(k('kom-igang'), 'Kom igång')}
    ${nl(k('oversikt'), 'Översikt')}
    ${nl(k('stangning'), 'Månadsstängning')}
    ${g('Löpande', h`${nl(k('underlag'), 'Underlag', docs ? h`<b>${docs}</b>` : '')}${nl(k('bank'), 'Bank', c.open_bank ? h`<b>${c.open_bank}</b>` : '')}${nl(k('kundfakturor'), 'Kundfakturor')}${nl(k('lon'), 'Lön')}`)}
    ${g('Skatt och moms', h`${nl(k('moms'), 'Moms')}${nl(k('skattekonto'), 'Skattekonto')}`)}
    ${g('Året', h`${nl(k('avstamning'), 'Avstämning')}${nl(k('bokslut'), 'Bokslut')}${nl(k('arsredovisning'), 'Årsredovisning')}`)}
    ${g('Du som ägare', h`${nl(k('lon-utdelning'), 'Lön eller utdelning')}${nl(k('k10'), 'K10')}`)}
    ${g('Inställningar', h`${nl(k('installningar'), 'Bolaget')}${nl(k('leverantorer'), 'Leverantörer och regler')}${nl(k('kunder'), 'Kundens användare')}${nl(k('utfall'), 'Hur bra Bok gissar')}`)}
  </div>`;
}

/* ---------- Inloggning ---------- */
function renderLogin() {
  $('#root').innerHTML = val(h`<div class="login"><form class="card stack3" id="lf">
    <div class="brand" style="padding:0"><i></i><span>Bok</span></div>
    <h1 style="font-size:24px">Logga in</h1>
    <label class="f">E-post<input class="in" name="email" type="email" autocomplete="username" required></label>
    <label class="f">Lösenord<input class="in" name="password" type="password" autocomplete="current-password" required></label>
    <div class="err" id="lerr" role="alert"></div>
    <button class="btn pri" style="justify-content:center">Logga in</button></form></div>`);
  $('#lf input').focus();
  $('#lf').onsubmit = async (e) => {
    e.preventDefault();
    const b = Object.fromEntries(new FormData(e.target));
    try {
      await api('POST', '/auth/login', b);
      await refreshMe();
      go('#/');
    } catch (err) { $('#lerr').textContent = err.message; }
  };
}

/* ---------- Att göra ---------- */
/* ---------- Skrivningar till Fortnox som väntar på dig ---------- */
function writesSection(ws) {
  const held = ws.filter((w) => w.state === 'held').length, verify = ws.length - held;
  const line = (l) => `${l.account} ${l.debitOre ? `debet ${wholeKr(l.debitOre)}` : `kredit ${wholeKr(l.creditOre)}`}`;
  return h`<div class="sect"><h2>Skrivningar till Fortnox</h2><span class="small mut">${[verify ? `${verify} att kontrollera` : '', held ? `${held} att godkänna` : ''].filter(Boolean).join(' · ')}. Inget skrivs till Fortnox förrän du godkänt det.</span></div>
    <div class="card"><ul class="chk">${ws.map((w) => h`<li id="w-${w.id}"><span class="ic ${w.state === 'verify' ? 'fail' : 'warn'}">!</span><span style="min-width:0;flex:1">
      <b style="font-weight:500">${w.title}</b>
      <div class="small mut">${S.clients.length > 1 ? `${w.clientName} · ` : ''}${w.date}${w.bankText ? ` · bankrad ${w.bankText}` : ''} · ${w.lines.map(line).join(', ')}</div>
      ${w.state === 'verify' ? h`<div class="small" style="margin-top:4px">${w.error || 'Det är osäkert om skrivningen redan finns i Fortnox.'}</div>` : ''}
      <div class="wact" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">
        ${w.state === 'held' ? h`<button class="btn pri" data-w="release" data-id="${w.id}">Godkänn och skicka</button>`
          : h`${w.kind.endsWith('_payment') ? h`<button class="btn" data-w="cands" data-id="${w.id}">Visa betalningarna i Fortnox</button>` : ''}<button class="btn" data-w="resend" data-id="${w.id}">Finns inte i Fortnox, skicka</button>`}
        <button class="btn" data-w="discard" data-id="${w.id}">Släng</button>
        ${w.invoiceId ? h`<a class="btn" href="#/k/${w.clientId}/f/${w.invoiceId}">Öppna fakturan</a>` : w.bankTransactionId ? h`<a class="btn" href="#/k/${w.clientId}/bank">Öppna banken</a>` : ''}
      </div><div class="cands small" style="margin-top:6px"></div></span></li>`)}</ul></div>`;
}
function bindWrites(ws, reload) {
  const byId = new Map(ws.map((w) => [w.id, w]));
  document.querySelectorAll('[data-w]').forEach((b) => (b.onclick = async () => {
    const w = byId.get(b.dataset.id);
    const base = `/clients/${w.clientId}/writes/${w.id}`;
    try {
      if (b.dataset.w === 'release') await api('POST', `${base}/release`);
      else if (b.dataset.w === 'resend') {
        if (!confirm('Har du kontrollerat i Fortnox att den inte finns? Då skickas den en gång till.')) return;
        await api('POST', `${base}/resolve`, { action: 'resend' });
      } else if (b.dataset.w === 'discard') {
        const note = prompt('Varför ska den inte skickas? Det sparas i loggen.', w.state === 'verify' ? 'Finns redan i Fortnox' : '');
        if (note == null) return;
        await api('POST', `${base}/resolve`, { action: 'discard', note });
      } else if (b.dataset.w === 'cands') {
        const out = document.querySelector(`#w-${w.id} .cands`);
        const c = await api('GET', `${base}/candidates`);
        out.innerHTML = val(c.payments.length ? h`<div class="mut">Betalningar på fakturan i Fortnox:</div>${c.payments.map((p) => h`<div style="display:flex;gap:8px;align-items:center;margin-top:4px"><span>Nr ${p.number} · ${p.date} · ${wholeKr(p.amountOre)}${p.info ? ` · ${p.info}` : ''}</span>${p.amountOre === w.amountOre ? h`<button class="btn" data-ours="${p.number}">Den här är vår</button>` : ''}</div>`)}`
          : h`<div class="mut">Fakturan har inga betalningar i Fortnox.</div>`);
        out.querySelectorAll('[data-ours]').forEach((o) => (o.onclick = async () => {
          try { await api('POST', `${base}/resolve`, { action: 'ours', number: o.dataset.ours }); reload(); } catch (e) { fail(e); }
        }));
        return;
      }
      reload();
    } catch (e) { fail(e); }
  }));
}

async function viewQueue() {
  const [q, ov, cs] = await Promise.all([api('GET', '/queue'), api('GET', '/overview'), api('GET', '/close-summary').catch(() => null)]);
  const items = q.items;
  const autoPct = ov.invoices ? Math.round((ov.auto / ov.invoices) * 100) : 0;
  const n = items.length + q.documents.length;
  const writes = q.writes || [];
  shell(h`<div class="fadein">
    <div class="top"><div><h1>Att göra</h1><div class="sub">${n || writes.length ? [writes.length ? `${writes.length} skrivningar till Fortnox` : '', `${items.length} fakturor och ${q.documents.length} underlag`].filter(Boolean).join(', ') + ' behöver dig' : 'Inget väntar på dig just nu'}</div></div>
      <div class="tools"><span class="live"><i></i>Tolkning och bokning är igång</span></div></div>
    <div class="kpis">
      <div class="card kpi"><div class="n">${ov.documents}</div><div class="l">Underlag in</div><div class="c">senaste 30 dagarna</div></div>
      <div class="card kpi"><div class="n">${autoPct}<small> %</small></div><div class="l">Gick automatiskt</div><div class="c">${ov.auto} av ${ov.invoices} fakturor</div></div>
      <div class="card kpi"><div class="n">${ov.booked}</div><div class="l">Bokförda</div><div class="c">${krShort.format(ov.booked_ore / 100)} kr</div></div>
      <div class="card kpi"><div class="n">${ov.open}</div><div class="l">Väntar på granskning</div><div class="c">${ov.blocked ? `varav ${ov.blocked} blockerade` : 'inga blockerade'}</div></div>
    </div>
    ${writes.length ? writesSection(writes) : ''}
    ${cs ? closeSummary(cs) : ''}
    ${items.length ? h`<div class="card scroll" style="padding:4px 8px"><table class="stack" id="qt">
      <thead><tr><th>Leverantör</th><th class="hideM">Klient</th><th>Faktura</th><th class="num">Belopp</th><th>Varför</th><th>Status</th></tr></thead>
      <tbody>${items.map((x, i) => h`<tr class="row ${i === S.sel ? 'sel' : ''}" data-i="${i}" data-href="#/k/${x.client_id}/f/${x.id}">
        <td data-l="Leverantör"><b style="font-weight:500">${x.supplier_name || 'Okänd säljare'}</b></td>
        <td data-l="Klient" class="hideM mut">${x.client_name}</td>
        <td data-l="Faktura">${x.invoice_no}<div class="small mut">${x.invoice_date}</div></td>
        <td data-l="Belopp" class="num">${money(x.total_ore, x.currency)}</td>
        <td data-l="Varför"><div class="reasons">${(x.reasons || []).slice(0, 3).map((c) => h`<span class="chip">${REASON[c] || c}</span>`)}${x.booking_state === 'needs_human' || x.booking_state === 'failed' ? h`<span class="chip">Bokningen misslyckades</span>` : ''}${x.question_answered_at && x.status === 'awaiting_review' ? h`<span class="chip ans">Kunden har svarat</span>` : ''}</div></td>
        <td data-l="Status">${chip(STATUS[x.status] || [x.status, 'mut'])}</td></tr>`)}</tbody></table></div>
      <div class="hint"><span><kbd>J</kbd> <kbd>K</kbd> flytta</span><span><kbd>↵</kbd> öppna</span></div>`
      : h`<div class="card empty">Inga fakturor att granska. Det som är säkert har bokförts automatiskt.</div>`}
    ${S.clients.some((c) => c.open_bank) ? h`<div class="sect"><h2>Bankrader att avgöra</h2><span class="small mut">Ingen faktura, inget kvitto och ingen regel passade</span></div>
      <div class="card klist">${S.clients.filter((c) => c.open_bank).map((c) => h`<a class="krow" href="#/k/${c.id}/bank"><span class="kt">${c.name}</span><span class="kr"><span class="st review"><i></i>${c.open_bank} att avgöra</span></span></a>`)}</div>` : ''}
    ${q.documents.length ? h`<div class="sect"><h2>Underlag som behöver dig</h2><span class="small mut">Tolkningen var inte säker på vad det är</span></div>
      <div class="card scroll" style="padding:4px 8px"><table class="stack"><thead><tr><th>Fil</th><th class="hideM">Klient</th><th>Typ</th><th>Orsak</th></tr></thead>
      <tbody>${q.documents.map((d) => h`<tr class="row" data-href="#/k/${d.client_id}/u/${d.id}"><td data-l="Fil">${d.filename}<div class="small mut">${when(d.received_at)}</div></td>
        <td data-l="Klient" class="hideM mut">${d.client_name}</td><td data-l="Typ">${DOCTYPE[d.doc_type] || '–'}</td><td data-l="Orsak" class="small">${d.question_answered_at ? h`<span class="chip ans">Kunden har svarat</span> ` : d.question_id ? h`<span class="chip">Väntar på kund</span> ` : ''}${d.extraction_note || ''}</td></tr>`)}</tbody></table></div>` : ''}
  </div>`, '#/');
  document.querySelectorAll('tr[data-href]').forEach((tr) => (tr.onclick = () => go(tr.dataset.href)));
  bindWrites(writes, () => viewQueue().catch(fail));
  S.view = { keys: (e) => {
    const rows = [...document.querySelectorAll('#qt tr[data-i]')];
    if (!rows.length) return;
    if (e.key === 'j' || e.key === 'k') {
      S.sel = Math.max(0, Math.min(rows.length - 1, S.sel + (e.key === 'j' ? 1 : -1)));
      rows.forEach((r, i) => r.classList.toggle('sel', i === S.sel));
      rows[S.sel].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') go(rows[S.sel]?.dataset.href);
  } };
  if (S.sel >= items.length) S.sel = 0;
}

/** Månadens stängning överst i Att göra: det som stoppar, med länk dit det görs. */
function closeSummary(cs) {
  return h`${cs.clients.map((c) => {
    const cl = client(c.clientId);
    const here = `#/k/${c.clientId}/stangning/${c.period}`;
    const top = c.findings.slice(0, 6);
    return h`<div class="sect"><h2>Stängning ${c.label}${S.clients.length > 1 ? ` · ${cl?.name ?? ''}` : ''}</h2><a class="small" href="${here}">Visa alla kontroller →</a></div>
      <div class="card stack3">${c.ready ? h`<b>Redo för stängning</b><span class="small mut">Alla kontroller har gått igenom.</span>`
        : h`<b>${[c.blocking ? plural(c.blocking, 'sak stoppar', 'saker stoppar') : '', c.toExplain ? plural(c.toExplain, 'behöver en förklaring', 'behöver förklaringar') : ''].filter(Boolean).join(', ')}</b>
        <ul class="chk">${top.map((f) => h`<li><span class="ic ${f.level === 'block' ? 'fail' : 'warn'}">!</span><span><a href="${findingHref(c.clientId, c.period, f)}">${f.title}</a>${f.action ? h`<div class="small mut">${f.action}</div>` : ''}</span></li>`)}</ul>
        ${c.findings.length > top.length ? h`<a class="small" href="${here}">${plural(c.findings.length - top.length, 'sak till', 'saker till')} →</a>` : ''}`}</div>`;
  })}`;
}
const findingHref = (clientId, period, f) => f.view === 'avstamning' || f.view === 'moms' ? `#/k/${clientId}/stangning/${period}#${encodeURIComponent(f.key)}` : `#/k/${clientId}/${f.view}`;

/* ---------- Enkla läget: Att göra, Månaden, Inställningar ---------- */
const SIMPLE_KEY = 'bok.allPages';
const allPages = () => localStorage.getItem(SIMPLE_KEY) === '1';
const STATEMENT_EXT = /\.(csv|txt|xml|xls|xlsx)$/i;

/** Att göra för ett bolag: en lista, en sak i taget, med Boks förslag och en knapp. */
async function viewTodo(clientId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const t = await api('GET', `/clients/${clientId}/todo`);
  const reload = () => viewTodo(clientId).catch(fail);
  const amt = (o) => h`<span class="num nw ${o < 0 ? '' : 'pos'}">${money(o)}</span>`;
  const why = (p) => p ? h`<div class="small mut">${p.why}</div>` : '';
  const bankRow = (b) => h`<li class="trow" id="b-${b.id}">
    <div class="tmain"><div class="tline"><b>${b.text}</b>${amt(b.amountOre)}</div>
      <div class="small mut">${b.date}${b.card ? ` · ${b.card}` : ''}${b.status === 'awaiting_customer' ? ' · väntar på kvitto' : ''}</div>
      ${b.proposal ? h`<div class="tprop ${b.proposal.sure ? 'sure' : ''}"><span>${b.proposal.label}</span>${why(b.proposal)}</div>`
        : h`<div class="tprop none"><span>${b.receiptMissing ? 'Bok vet inte vad det här är. Ladda upp kvittot eller välj konto.' : 'Bok vet inte vad det här är. Välj konto eller koppla till en faktura.'}</span></div>`}
      ${b.answer ? h`<div class="small">Svar: ${b.answer}</div>` : ''}</div>
    <div class="tact">
      ${b.proposal ? h`<button class="btn pri" data-b="ok" data-id="${b.id}">Godkänn</button>` : ''}
      ${b.receiptMissing ? h`<button class="btn ${b.proposal ? '' : 'pri'}" data-b="receipt" data-id="${b.id}">Ladda upp kvitto</button>` : ''}
      <button class="btn" data-b="book" data-id="${b.id}">${b.proposal ? 'Ändra' : 'Välj konto'}</button>
      <button class="btn" data-b="match" data-id="${b.id}">Koppla</button>
      <button class="btn ghost" data-b="ignore" data-id="${b.id}">Bokförs inte</button>
    </div></li>`;
  const invRow = (i) => h`<li class="trow"><div class="tmain"><div class="tline"><b>${i.title}</b>${amt(-i.amountOre)}</div>
      <div class="small mut">${i.date}${i.reasons.length ? ` · ${i.reasons.slice(0, 2).map((r) => REASON[r] || r).join(', ')}` : ''}</div>
      ${i.proposal ? h`<div class="tprop"><span>${i.proposal}</span></div>` : ''}</div>
    <div class="tact">${i.proposalId && !i.blocked && i.status === 'awaiting_review' ? h`<button class="btn pri" data-i="ok" data-id="${i.id}">Godkänn</button>` : ''}
      <a class="btn" href="#/k/${clientId}/f/${i.id}">${i.blocked ? 'Se varför' : 'Öppna'}</a></div></li>`;
  const docRow = (d) => h`<li class="trow"><div class="tmain"><div class="tline"><b>${d.title}</b></div>
      <div class="small mut">${d.date}${d.note ? ` · ${d.note}` : ''}</div></div>
    <div class="tact"><a class="btn pri" href="#/k/${clientId}/u/${d.id}">Öppna</a></div></li>`;
  const checkRow = (k) => h`<li class="trow"><div class="tmain"><div class="tline"><b>${k.title}</b>${k.amountOre != null ? h`<span class="num nw">${money(k.amountOre)}</span>` : ''}</div>
      ${k.action ? h`<div class="small mut">${k.action}</div>` : ''}</div>
    <div class="tact"><span class="chip ${k.level === 'block' ? 'block' : 'review'}">${k.level === 'block' ? 'Stoppar stängningen' : 'Behöver förklaring'}</span>
      <a class="btn" href="#/k/${clientId}/stangning/${k.period}#${encodeURIComponent(k.key)}">Visa underlag</a></div></li>`;
  const sect = (title, sub, rows) => rows.length ? h`<div class="sect"><h2>${title}</h2><span class="small mut">${sub}</span></div><div class="card"><ul class="tlist">${rows}</ul></div>` : '';
  const sure = t.bank.filter((b) => b.proposal?.sure);

  shell(h`<div class="fadein">
    <div class="top"><div><h1>Att göra</h1><div class="sub">${t.count ? plural(t.count, 'sak väntar på dig', 'saker väntar på dig') : 'Inget väntar på dig'} · ${t.periodLabel} ${t.ready ? 'är redo för stängning' : 'är inte klar än'}</div></div>
      <div class="tools"><a class="btn" href="#/k/${clientId}/manader">Månaden →</a></div></div>
    <label class="drop small" id="tdrop"><input type="file" id="tfile" multiple hidden>
      <b>Dra in kontoutdrag, kvitton och fakturor här</b><span class="mut">eller klicka för att välja filer. Kontoutdrag som CSV eller camt, underlag som PDF eller bild.</span></label>
    ${t.writes.length ? writesSection(t.writes) : ''}
    ${sure.length > 1 ? h`<div class="card stack3" style="flex-direction:row;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap"><span><b>${plural(sure.length, 'bankrad', 'bankrader')}</b> <span class="mut">där Bok är säker</span></span><button class="btn pri" id="okall">Godkänn alla ${sure.length}</button></div>` : ''}
    ${sect('Banken', 'Godkänn Boks förslag eller välj själv', t.bank.map(bankRow))}
    ${sect('Kvitton och fakturor', 'Tolkade, väntar på ditt godkännande', t.invoices.map(invRow))}
    ${sect('Underlag Bok inte kunde läsa', 'Öppna och fyll i det som saknas', t.documents.map(docRow))}
    ${sect(`Kontroller för ${t.periodLabel}`, 'Det här stoppar månaden', t.checks.map(checkRow))}
    ${t.count ? '' : h`<div class="card empty">${t.ready ? `Allt är klart. ${t.periodLabel} är redo för stängning.` : 'Inget att göra just nu.'}</div>`}
  </div>`, `#/k/${clientId}/att-gora`);

  bindWrites(t.writes, reload);
  const byId = new Map(t.bank.map((b) => [b.id, b]));
  const decide = async (b, body, msg) => {
    await api('POST', `/clients/${clientId}/bank/${b.id}/decide`, { expectedVersion: b.version, ...body });
    if (msg) toast(msg);
  };
  const proposalBody = (p) => p.action === 'book' ? { action: 'book', account: p.account, vatRate: p.vatRate }
    : p.action === 'match' ? { action: 'match', invoiceId: p.invoiceId }
    : p.action === 'ledger_payment' ? { action: 'ledger_payment', givenNumber: p.givenNumber }
    : { action: 'customer_payment', invoiceNumber: p.invoiceNumber };
  const busy = (fn) => async (e) => { const btn = e.currentTarget; btn.disabled = true; try { await fn(btn); await refreshMe(); reload(); } catch (err) { btn.disabled = false; fail(err); } };

  document.querySelectorAll('[data-b=ok]').forEach((el) => (el.onclick = busy(async () => {
    const b = byId.get(el.dataset.id); await decide(b, proposalBody(b.proposal), 'Godkänd.');
  })));
  if ($('#okall')) $('#okall').onclick = busy(async () => {
    for (const b of sure) await decide(b, proposalBody(b.proposal));
    toast(`${plural(sure.length, 'rad godkänd', 'rader godkända')}.`);
  });
  document.querySelectorAll('[data-b=book]').forEach((el) => (el.onclick = async () => {
    const b = byId.get(el.dataset.id), out = b.amountOre < 0, p = b.proposal?.action === 'book' ? b.proposal : null;
    const r = await ask({ title: `Bokför ${money(b.amountOre)}`, text: `${b.date} · ${b.text}`, ok: 'Bokför', fields: [
      { name: 'account', label: out ? 'Konto' : 'Motkonto', value: p ? String(p.account) : '', required: true, inputmode: 'numeric' },
      ...(out ? [{ name: 'vatRate', label: 'Moms i beloppet', value: String(p?.vatRate ?? 0), options: VAT_OPTS }] : [])] });
    if (!r) return;
    try { await decide(b, { action: 'book', account: Number(r.account), vatRate: Number(r.vatRate ?? 0) }, 'Bokförs.'); await refreshMe(); reload(); } catch (e) { fail(e); }
  }));
  document.querySelectorAll('[data-b=ignore]').forEach((el) => (el.onclick = async () => {
    const b = byId.get(el.dataset.id);
    const r = await ask({ title: 'Bokförs inte', text: `${b.date} · ${b.text} · ${money(b.amountOre)}. Till exempel en överföring mellan egna konton. Raden sparas med din förklaring.`, ok: 'Spara',
      fields: [{ name: 'note', label: 'Varför', required: true, textarea: true }] });
    if (!r) return;
    try { await decide(b, { action: 'ignore', note: r.note }, 'Sparad.'); await refreshMe(); reload(); } catch (e) { fail(e); }
  }));
  document.querySelectorAll('[data-b=match]').forEach((el) => (el.onclick = async () => {
    const b = byId.get(el.dataset.id);
    try {
      const cands = await api('GET', `/clients/${clientId}/bank/${b.id}/candidates`);
      if (!cands.length) { toast(b.amountOre > 0 ? 'Ingen obetald kundfaktura passar.' : 'Inget kvitto, ingen faktura i Bok och ingen obetald leverantörsfaktura i Fortnox passar.'); return; }
      const label = (x) => x.kind === 'ledger_invoice' ? `Faktura i Fortnox ${x.invoice_no} · ${x.supplier_name} · ${money(x.total_ore)} kvar`
        : `${KIND[x.kind] || 'Faktura'} ${x.kind === 'receipt' ? '' : x.invoice_no + ' '}· ${x.supplier_name} · ${x.invoice_date}`;
      const r = await ask({ title: `Koppla ${money(b.amountOre)}`, text: `${b.date} · ${b.text}`, ok: 'Koppla',
        fields: [{ name: 'id', label: b.amountOre > 0 ? 'Obetald kundfaktura' : 'Underlag eller faktura', value: cands[0].id, options: cands.map((x) => [x.id, label(x)]) }] });
      if (!r) return;
      const body = b.amountOre > 0 ? { action: 'customer_payment', invoiceNumber: r.id }
        : r.id.startsWith('fx:') ? { action: 'ledger_payment', givenNumber: r.id.slice(3) } : { action: 'match', invoiceId: r.id };
      await decide(b, body, 'Kopplad.'); await refreshMe(); reload();
    } catch (e) { fail(e); }
  }));
  document.querySelectorAll('[data-b=receipt]').forEach((el) => (el.onclick = () => {
    const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*,application/pdf';
    inp.onchange = async () => { if (inp.files[0]) await uploadFiles(clientId, [inp.files[0]], reload); };
    inp.click();
  }));
  document.querySelectorAll('[data-i=ok]').forEach((el) => (el.onclick = busy(async () => {
    const i = t.invoices.find((x) => x.id === el.dataset.id);
    await api('POST', `/clients/${clientId}/proposals/${i.proposalId}/approve`, { expectedVersion: i.version });
    toast('Godkänd. Bok bokför den i Fortnox.');
  })));

  const drop = $('#tdrop');
  $('#tfile').onchange = (e) => uploadFiles(clientId, [...e.target.files], reload);
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); uploadFiles(clientId, [...e.dataTransfer.files], reload); };
}

/** Kontoutdrag går till banken, allt annat blir underlag som tolkas direkt. */
async function uploadFiles(clientId, files, done) {
  const said = [];
  for (const f of files) {
    try {
      const b64 = await readB64(f);
      if (STATEMENT_EXT.test(f.name)) {
        const r = await api('POST', `/clients/${clientId}/bank/import`, { filename: f.name, contentBase64: b64 });
        said.push(`${f.name}: ${plural(r.added, 'ny bankrad', 'nya bankrader')}${r.duplicates ? `, ${r.duplicates} fanns redan` : ''}`);
      } else {
        await api('POST', `/clients/${clientId}/documents?extract=now`, { filename: f.name, mime: mimeOf(f), channel: 'upload', contentBase64: b64 });
        said.push(`${f.name}: inläst`);
      }
    } catch (e) { said.push(`${f.name}: ${e.message}`); }
  }
  if (said.length) toast(said.join(' · '));
  await refreshMe();
  done();
}

/** Månaderna i år: grön när den är klar, annars vad som stoppar. */
async function viewMonths(clientId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const { months } = await api('GET', `/clients/${clientId}/months`);
  shell(h`<div class="fadein">
    <div class="top"><div><h1>Månaden</h1><div class="sub">${c.name} · ${months.filter((m) => m.ready).length} av ${months.length} månader redo för stängning</div></div></div>
    <div class="card"><ul class="tlist">${months.map((m) => h`<li class="trow click" data-href="#/k/${clientId}/stangning/${m.period}">
      <div class="tmain"><div class="tline"><b>${m.label}${m.current ? ' (pågår)' : ''}</b></div>
        <div class="small mut">${m.ready ? 'Alla kontroller har gått igenom.' : [m.blocking ? plural(m.blocking, 'sak stoppar', 'saker stoppar') : '', m.toExplain ? plural(m.toExplain, 'behöver förklaring', 'behöver förklaringar') : ''].filter(Boolean).join(', ')}${m.top.length ? `: ${m.top.join(' · ')}` : ''}</div></div>
      <div class="tact">${m.ready ? h`<span class="st ok"><i></i>Klar</span>` : m.blocking ? h`<span class="st block"><i></i>Inte klar</span>` : h`<span class="st review"><i></i>Förklara</span>`}</div></li>`)}</ul></div>
  </div>`, `#/k/${clientId}/manader`);
  document.querySelectorAll('li[data-href]').forEach((li) => (li.onclick = () => go(li.dataset.href)));
}

/* ---------- Månadsstängning ---------- */
const EVK = { voucher: 'Verifikation', bank: 'Bankrad', invoice: 'Underlag', document: 'Underlag', intent: 'Bokning', account: 'Saldo', balance: 'Kontoutdrag', sync: 'Hämtning' };
const shiftMonth = (p, n) => { const d = new Date(`${p}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };
/* ---------- Kom igång ---------- */
const FSTAT = { ok: ['Stämmer', 'ok'], opening: ['Ingående balans fel', 'review'], books: ['Fortnox skiljer', 'block'], both: ['Fortnox och ingående skiljer', 'block'] };
function facitTable(cmp, asOf) {
  const bad = cmp.rows.filter((r) => r.status !== 'ok');
  const row = (r) => h`<tr><td data-l="Konto" class="nw">${r.account}</td><td data-l="Namn">${r.name}</td><td data-l="Balansräkningen" class="num">${wholeKr(r.facitOre)}</td>
    <td data-l="Fortnox ${asOf}" class="num">${cmp.yearInCopy ? wholeKr(r.closingOre) : '–'}</td><td data-l="Ingående i år" class="num">${r.openingOre == null ? '–' : wholeKr(r.openingOre)}</td><td data-l="">${chip(FSTAT[r.status])}</td></tr>`;
  return h`<table class="stack" style="margin-top:6px"><thead><tr><th>Konto</th><th>Namn</th><th class="num">Balansräkningen</th><th class="num">Fortnox ${asOf}</th><th class="num">Ingående i år</th><th></th></tr></thead>
    <tbody>${bad.map(row)}</tbody></table>
    ${cmp.rows.length > bad.length ? h`<details class="small" style="margin-top:6px"><summary class="mut">${plural(cmp.rows.length - bad.length, 'konto stämmer', 'konton stämmer')}</summary><table class="stack"><tbody>${cmp.rows.filter((r) => r.status === 'ok').map(row)}</tbody></table></details>` : ''}`;
}
async function viewOnboarding(clientId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const o = await api('GET', `/clients/${clientId}/onboarding`);
  const icon = (s) => h`<span class="ic ${s === 'done' ? 'ok' : s === 'problem' ? 'fail' : 'warn'}">${s === 'done' ? '✓' : '!'}</span>`;
  const next = o.steps.find((s) => s.status !== 'done');
  shell(h`<div class="fadein">
    <div class="top"><div><h1>Kom igång</h1><div class="sub">${c.name} · ${o.done} av ${o.steps.length} klara</div></div></div>
    <div class="card stack3"><b>${next ? `Nästa steg: ${next.title}` : 'Bok har allt den behöver'}</b><span class="small mut">${next ? (next.action || next.detail) : 'Följ Att göra och Månadsstängning varje månad.'}</span></div>
    <div class="card"><ul class="chk">${o.steps.map((s, i) => h`<li>${icon(s.status)}<span style="min-width:0;flex:1"><b style="font-weight:500">${i + 1}. ${s.title}</b>
      <div class="small mut">${s.detail}</div>${s.action ? h`<div class="small">${s.action}${s.href && s.href !== 'kom-igang' ? h` <a href="#/k/${clientId}/${s.href}">Öppna →</a>` : ''}</div>` : ''}</span></li>`)}</ul></div>
    <div class="sect"><h2>Balansräkningen per ${o.prevEnd}</h2></div>
    <div class="card stack3">
      ${o.facit ? h`<span class="small mut">${o.facit.filename}, uppladdad av ${o.facit.uploadedBy} ${when(o.facit.uploadedAt)}. Jämförs med Boks kopia av Fortnox varje gång sidan öppnas.</span>${facitTable(o.facit, o.prevEnd)}` : ''}
      <span class="small mut">Ladda upp balansräkningen från bokslutet: helst SIE-filen (SIE 4) från redovisningskonsulten, annars balansrapporten från Fortnox som PDF, eller en lista där varje rad börjar med kontonummer. Bok visar vad den läste innan något sparas.</span>
      <div><label class="btn">${o.facit ? 'Ladda upp en ny' : 'Välj fil'}<input type="file" accept=".se,.si,.sie,.pdf,.txt,.csv" data-act="facit" hidden></label></div><div id="facit"></div>
    </div>
  </div>`, `#/k/${clientId}/kom-igang`);
  $('[data-act=facit]').onchange = async (ev) => {
    const f = ev.target.files[0];
    if (!f) return;
    const out = $('#facit');
    out.innerHTML = '<span class="spin"></span>';
    try {
      const p = await api('POST', `/clients/${clientId}/opening-facit/preview`, { filename: f.name, contentBase64: await readB64(f), asOf: o.prevEnd });
      const pr = p.parsed, cmp = p.comparison;
      out.innerHTML = val(h`<div class="stack3">
        <div class="small"><b>${pr.accounts.length} konton lästa per ${pr.date}</b>${pr.source === 'sie' ? ' ur SIE-filen' : ''}. ${pr.convention === 'flipped' ? 'Skulder och eget kapital stod som positiva tal och har vänts. ' : ''}${pr.sumOre === 0 ? 'Balansräkningen går jämnt ut.' : h`<span style="color:var(--amb)">Summan blir ${wholeKr(pr.sumOre)}, inte 0. Saknas årets resultat eller ett konto? Kontrollera innan du sparar.</span>`}${pr.skipped.length ? ` ${pr.skipped.length} rader kunde inte läsas.` : ''}</div>
        ${pr.date !== o.prevEnd ? h`<div class="small" style="color:var(--amb)">Filen gäller ${pr.date}, inte ${o.prevEnd}.</div>` : ''}
        <div class="small">${cmp.yearInCopy ? `${cmp.booksDiff} konton skiljer mot Fortnox per ${pr.date}${cmp.nextYear ? `, ${cmp.openingDiff} mot ingående balanser ${cmp.nextYear.from}` : ''}.` : `Året som slutar ${pr.date} finns inte i Boks kopia.`}</div>
        ${facitTable(cmp, pr.date)}
        <div><button class="btn pri" data-act="savefacit">Spara som facit</button></div></div>`);
      $('[data-act=savefacit]').onclick = async () => {
        try { await api('POST', `/clients/${clientId}/opening-facit`, { asOf: pr.date, filename: f.name, source: pr.source, accounts: pr.accounts }); viewOnboarding(clientId).catch(fail); } catch (e) { fail(e); }
      };
    } catch (e) { out.innerHTML = val(h`<p class="small" style="color:var(--red)">${e.message}</p>`); }
  };
}

async function viewMonthClose(clientId, period) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  period ||= shiftMonth(new Date().toISOString().slice(0, 7), -1);
  const r = await api('GET', `/clients/${clientId}/close/${period}`);
  const here = `#/k/${clientId}/stangning/${period}`;
  const by = (lv) => r.findings.filter((f) => f.level === lv);
  const item = (f) => h`<li id="${f.key}"><span class="ic ${f.level === 'block' ? 'fail' : f.level === 'explain' ? 'warn' : f.level === 'ok' ? 'ok' : ''}">${f.level === 'ok' ? '✓' : f.level === 'info' ? 'i' : '!'}</span><span style="min-width:0;flex:1">
      <b style="font-weight:500">${f.title}</b>${f.detail ? h`<div class="small mut">${f.detail}</div>` : ''}${f.action ? h`<div class="small">${f.action} ${f.view !== 'avstamning' && f.view !== 'moms' ? h`<a href="#/k/${clientId}/${f.view}">Öppna →</a>` : ''}</div>` : ''}
      ${f.evidence.length ? h`<details class="small" style="margin-top:4px"><summary class="mut">Underlag (${f.evidence.length})</summary>
        <table class="stack" style="margin-top:4px"><tbody>${f.evidence.map((e) => h`<tr><td data-l="Typ" class="mut nw">${EVK[e.kind] || e.kind}</td><td data-l="Datum" class="nw">${e.date || ''}</td><td data-l="Ref" class="nw">${e.kind === 'voucher' || e.kind === 'account' ? e.ref : ''}</td><td data-l="Text">${e.text || ''}</td>
          <td data-l="Belopp" class="num">${e.amountOre != null ? wholeKr(e.amountOre) : ''}</td><td data-l="Saldo" class="num mut">${e.balanceOre != null ? wholeKr(e.balanceOre) : ''}</td></tr>`)}</tbody></table></details>` : ''}
    </span></li>`;
  const block = by('block'), explain = by('explain'), done = [...by('ok'), ...by('info')];
  shell(h`<div class="fadein">
    <div class="top"><div><h1>Stängning ${r.label}</h1><div class="sub">${c.name} · ${r.from} – ${r.to} · kontrollerat ${when(r.checkedAt)}${r.lastSync ? ` · bokföringen hämtad ${when(r.lastSync)}` : ''}</div></div>
      <div class="tools"><a class="btn" href="#/k/${clientId}/stangning/${shiftMonth(period, -1)}">←</a><a class="btn" href="#/k/${clientId}/stangning/${shiftMonth(period, 1)}">→</a><button class="btn" data-act="rerun">Kör kontrollerna</button></div></div>
    <div class="card stack3"><b>${r.ready ? 'Redo för stängning' : [block.length ? plural(block.length, 'sak stoppar stängningen', 'saker stoppar stängningen') : '', explain.length ? plural(explain.length, 'behöver en förklaring', 'behöver förklaringar') : ''].filter(Boolean).join(' och ')}</b>
      <span class="small mut">Kontrollerna bygger på Boks kopia av bokföringen i Fortnox, inlästa kontoutdrag och Boks egna underlag och bokningar. Inget skrivs till Fortnox här.${explain.length ? ' Förklaringar kan sparas när uppgifterna börjar sparas mellan körningarna.' : ''}</span></div>
    ${block.length ? h`<div class="sect"><h2>Att åtgärda</h2></div><div class="card"><ul class="chk">${block.map(item)}</ul></div>` : ''}
    ${explain.length ? h`<div class="sect"><h2>Att förklara eller rätta</h2></div><div class="card"><ul class="chk">${explain.map(item)}</ul></div>` : ''}
    <div class="sect"><h2>Kontrollerat</h2></div><div class="card"><ul class="chk">${done.map(item)}</ul></div>
    <div class="sect"><h2>Facitkörning</h2></div>
    <div class="card stack3"><span class="small mut">Välj kontoutdraget för ${r.label}, för en månad som redan är bokförd i Fortnox. Bok visar per bankrad vad den hade gjort och vad som faktiskt står i Fortnox, och kör kontrollerna med utdraget. Utdraget läses inte in och inget skrivs, varken i Bok eller i Fortnox.</span>
      <div><label class="btn">Välj kontoutdrag<input type="file" accept=".csv,.txt,.xml" data-act="dry" hidden></label></div><div id="dry"></div></div>
  </div>`, here);
  $('[data-act=rerun]').onclick = () => viewMonthClose(clientId, period).catch(fail);
  $('[data-act=dry]').onchange = async (ev) => {
    const f = ev.target.files[0];
    if (!f) return;
    const out = $('#dry');
    out.innerHTML = '<span class="spin"></span>';
    try {
      const d = await api('POST', `/clients/${clientId}/close-dry-run`, { period, filename: f.name, contentBase64: await readB64(f) });
      out.innerHTML = val(dryReport(d));
    } catch (e) { out.innerHTML = val(h`<p class="small" style="color:var(--red)">${e.message}</p>`); }
  };
  const target = decodeURIComponent(location.hash.split('#')[2] || '');
  if (target) document.getElementById(target)?.scrollIntoView({ block: 'center' });
}

const DRY = { same: ['Samma konto', 'ok'], different: ['Annat konto', 'block'], review: ['Hade frågat dig', 'review'], missing_in_ledger: ['Saknas i Fortnox', 'block'] };
function dryReport(d) {
  const c = d.counts, rv = d.review;
  const acc = (a) => (a && a.length ? a.join(', ') : '–');
  return h`<div class="stack3">
    <div class="small"><b>${c.lines} bankrader i ${d.label}</b>: ${c.same} på samma konto som i Fortnox, ${c.different} på annat konto, ${c.review} där Bok hade frågat dig, ${c.missingInLedger} som saknas i Fortnox. ${c.missingInBank} bokningar på ${d.bankAccount} saknas i kontoutdraget.${d.outsidePeriod ? ` ${d.outsidePeriod} rader utanför månaden räknades inte.` : ''}${d.skipped ? ` ${d.skipped} rader kunde inte läsas.` : ''}</div>
    <div class="small">Kontrollerna med utdraget: ${rv.ready ? 'redo för stängning' : `${rv.blocking} stoppar, ${rv.toExplain} att förklara`}. ${rv.findings.filter((f) => f.level === 'block' && !f.key.startsWith('B2:')).map((f) => f.title).join(' · ')}</div>
    <table class="stack"><thead><tr><th>Datum</th><th>Text</th><th class="num">Belopp</th><th>Bok hade</th><th>Fortnox</th><th>Utfall</th></tr></thead><tbody>
      ${d.rows.map((x) => h`<tr><td data-l="Datum" class="nw">${x.date}</td><td data-l="Text">${x.text}</td><td data-l="Belopp" class="num">${wholeKr(x.amountOre)}</td>
        <td data-l="Bok hade" class="small">${x.proposal.label}${x.proposal.accounts ? ` · ${acc(x.proposal.accounts)}` : ''}${x.proposal.accounts && !x.proposal.sure ? ' (osäker)' : ''}</td>
        <td data-l="Fortnox" class="small">${x.voucher ? `${x.voucher.id} ${x.voucher.date} · ${acc(x.voucher.counter)}${x.voucher.text ? ` · ${x.voucher.text}` : ''}` : '–'}</td>
        <td data-l="Utfall">${chip(DRY[x.outcome])}</td></tr>`)}
    </tbody></table>
    ${d.missingInBank.length ? h`<div class="small"><b>Bokat på ${d.bankAccount} men saknas i kontoutdraget</b></div><table class="stack"><tbody>${d.missingInBank.map((e) => h`<tr><td data-l="Verifikation" class="nw">${e.voucher}</td><td data-l="Datum" class="nw">${e.date}</td><td data-l="Text">${e.text}</td><td data-l="Belopp" class="num">${wholeKr(e.amountOre)}</td><td data-l="Motkonton" class="small mut">${acc(e.counter)}</td></tr>`)}</tbody></table>` : ''}
  </div>`;
}

/* ---------- PDF med markeringar ---------- */
/** Visar originalet med rutor där fälten stod. Foton visas som bild, i OCR-lagrets punkter. */
async function renderPdf(el, url, boxes, doc = {}) {
  el.innerHTML = '<span class="spin"></span>';
  if (doc.mime?.startsWith('image/')) return renderImage(el, url, boxes, doc.page_sizes?.[0]);
  try {
    const pdf = await pdfjs.getDocument({ url, withCredentials: true }).promise;
    el.innerHTML = '';
    const width = Math.min(el.clientWidth - 28, 760);
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const base = page.getViewport({ scale: 1 });
      const scale = width / base.width;
      const vp = page.getViewport({ scale: scale * devicePixelRatio });
      const wrap = document.createElement('div');
      wrap.className = 'pg';
      wrap.style.width = `${base.width * scale}px`;
      const c = document.createElement('canvas');
      c.width = vp.width; c.height = vp.height;
      c.style.width = `${base.width * scale}px`;
      c.setAttribute('aria-label', `Sida ${p}`);
      wrap.append(c);
      await page.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: vp }).promise;
      addBoxes(wrap, boxes.filter((x) => x.page === p && x.bbox), scale);
      el.append(wrap);
    }
  } catch (e) {
    el.innerHTML = val(h`<p class="mut small">Kunde inte visa filen: ${e.message}</p>`);
  }
}
function addBoxes(wrap, boxes, scale) {
  for (const b of boxes) {
    const d = document.createElement('div');
    d.className = 'box';
    d.dataset.f = b.name;
    const [x0, y0, x1, y1] = b.bbox;
    Object.assign(d.style, { left: `${x0 * scale - 3}px`, top: `${y0 * scale - 3}px`, width: `${(x1 - x0) * scale + 6}px`, height: `${(y1 - y0) * scale + 6}px` });
    wrap.append(d);
  }
}
async function renderImage(el, url, boxes, size) {
  const img = new Image();
  img.alt = 'Fotat underlag';
  img.src = url;
  try {
    await img.decode();
  } catch {
    // T.ex. HEIC, som de flesta webbläsare inte kan visa.
    el.innerHTML = val(h`<p class="mut small">Bilden kan inte visas i webbläsaren. <a href="${url}" target="_blank" rel="noopener">Öppna originalet</a></p>`);
    return;
  }
  el.innerHTML = '';
  const width = Math.min(el.clientWidth - 28, 760);
  const wrap = document.createElement('div');
  wrap.className = 'pg';
  wrap.style.width = `${width}px`;
  img.style.width = `${width}px`;
  img.style.display = 'block';
  wrap.append(img);
  if (size?.width) addBoxes(wrap, boxes.filter((b) => (b.page ?? 1) === 1 && b.bbox), width / size.width);
  el.append(wrap);
}
function linkHighlights(scope) {
  if (!scope) return; // vyn kan ha bytts innan PDF:en ritats klart
  scope.querySelectorAll('.fld.src').forEach((row) => {
    const on = (v) => {
      document.querySelectorAll(`.box[data-f="${row.dataset.f}"]`).forEach((b) => b.classList.toggle('hl', v));
      row.classList.toggle('hl', v);
    };
    row.onmouseenter = () => on(true);
    row.onmouseleave = () => on(false);
    row.onclick = () => { on(true); document.querySelector(`.box[data-f="${row.dataset.f}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }); };
  });
}

/** Fält per namn, med värde per metod och om metoderna är överens. */
const RECEIPT_FIELD = { invoiceNo: 'Kvittonummer', invoiceDate: 'Datum', totalOre: 'Totalt' };
function fieldRows(fields, cur, kind) {
  const label = (name) => (kind === 'receipt' && RECEIPT_FIELD[name]) || FIELD[name] || name;
  const by = new Map();
  for (const f of fields) by.set(f.name, [...(by.get(f.name) || []), f]);
  const names = [...by.keys()].sort((a, b) => FIELD_ORDER.indexOf(a) - FIELD_ORDER.indexOf(b));
  return names.map((name) => {
    const fs = by.get(name);
    const agree = new Set(fs.map((f) => f.value)).size === 1;
    const src = fs.some((f) => f.bbox);
    const conf = Math.min(...fs.map((f) => Number(f.confidence)));
    return h`<div class="fld ${src ? 'src' : ''}" data-f="${name}" title="${fs.map((f) => `${METHOD[f.method] || f.method}: ${f.source_text ?? f.sourceText ?? ''}`).join('\n')}">
      <span class="k">${label(name)}</span>
      <span class="v">${agree ? fmtField(name, fs[0].value, cur) : fs.map((f) => h`<div>${fmtField(name, f.value, cur)} <span class="small mut">${METHOD[f.method] || f.method}</span></div>`)}</span>
      <span class="m">${fs.map((f) => h`<span class="${f.method === 'llm' ? 'ai' : ''}">${METHOD[f.method] || f.method}</span>`)}
        ${fs.length > 1 ? (agree ? h`<span class="ok">Överens</span>` : h`<span class="no">Oense</span>`) : ''}
        ${!src ? h`<span class="no">Ingen källa</span>` : conf < 0.9 ? h`<span>${Math.round(conf * 100)} %</span>` : ''}</span></div>`;
  });
}

/* ---------- Faktura ---------- */
async function viewInvoice(clientId, id) {
  const t = await api('GET', `/clients/${clientId}/invoices/${id}`);
  const inv = t.invoice;
  const cards = inv.kind === 'receipt' ? (await api('GET', `/clients/${clientId}/cards`)).cards : [];
  const usedCard = cards.find((k) => k.id === inv.card_id);
  const paidLabel = inv.paid_with === 'own_money' ? 'utlägg' : usedCard ? cardName(usedCard) : inv.paid_with ? 'företagskortet' : 'okänt';
  const p = t.proposals[t.proposals.length - 1];
  const reasons = p?.reasons || [];
  const checks = (p?.checks || []).slice().sort((a, b) => ({ fail: 0, warn: 1, ok: 2 })[a.level] - ({ fail: 0, warn: 1, ok: 2 })[b.level]);
  const okCount = checks.filter((c) => c.level === 'ok').length;
  const lines = p?.lines || [];
  // Kontoförslaget visas bara när fakturan saknar regel.
  const sug = !p?.rule_version && inv.account_suggestion ? inv.account_suggestion : null;
  const reviewable = inv.status === 'awaiting_review';
  const decidable = ['awaiting_review', 'awaiting_customer', 'blocked', 'extracted'].includes(inv.status);
  const booking = t.bookings[t.bookings.length - 1];
  const c = client(clientId);
  const openQ = (t.questions || []).some((q) => !q.answered_at);

  shell(h`<div class="fadein">
    <button class="back" data-act="back">← Att göra</button>
    <div class="top"><div><h1>${inv.supplier_name || 'Okänd säljare'}</h1>
      <div class="sub">${KIND[inv.kind] || 'Faktura'} ${inv.kind === 'receipt' && inv.invoice_no.includes('/') ? '' : inv.invoice_no} · ${c?.name ?? ''} · ${inv.invoice_date}${inv.kind === 'receipt' ? ` · betalt med ${paidLabel}` : ''}</div></div>
      <div class="tools">${chip(STATUS[inv.status] || [inv.status, 'mut'])}<span class="kpi"><span class="n" style="font-size:24px">${money(Number(inv.total_ore), inv.currency)}</span></span></div></div>
    <div class="detail">
      <div class="pdfw" id="pdf" aria-label="Originalet"></div>
      <div class="stack3">
        ${reasons.length ? h`<div class="card"><h2>${reasons.some((r) => BLOCKING.has(r)) ? 'Blockerad' : 'Därför behöver den dig'}</h2>
          <ul class="chk">${checks.filter((x) => x.level !== 'ok').map((x) => h`<li><span class="ic ${x.level}">${x.level === 'fail' ? '!' : '·'}</span><span>${x.message}</span></li>`)}</ul>
          ${okCount ? h`<details class="small mut" style="margin-top:8px"><summary>${okCount} kontroller godkända</summary><ul class="chk" style="margin-top:6px">${checks.filter((x) => x.level === 'ok').map((x) => h`<li><span class="ic ok">✓</span><span>${x.message}</span></li>`)}</ul></details>` : ''}
          <div class="acts" style="margin-top:12px">${actionsFor(reasons, inv, clientId)}</div></div>` : ''}

        <div class="card"><div class="sect" style="margin:0 0 6px"><h2 style="margin:0">Utläst ur underlaget</h2><span class="small mut">Peka på ett fält för att se var det står</span></div>
          <div id="flds">${fieldRows(t.fields, inv.currency, inv.kind)}</div></div>

        <div class="${sug ? 'aic' : 'card'}"><h2 ${sug ? new Raw('style="margin:0"') : ''}>Kontering</h2>
          ${sug ? h`<div class="small"><span class="spark">✦ Förslag från Claude</span> · ${CERT[sug.certainty] || ''}<div style="margin-top:4px"><b style="font-weight:500">${sug.account} ${sug.name}</b>. ${sug.reason}</div></div>` : ''}
          ${lines.length ? h`<table class="ver"><thead><tr><th>Konto</th><th class="num">Debet</th><th class="num">Kredit</th></tr></thead>
            <tbody>${lines.map((l) => h`<tr><td>${l.account}</td><td class="num">${l.debitOre ? kr.format(l.debitOre / 100) : ''}</td><td class="num">${l.creditOre ? kr.format(l.creditOre / 100) : ''}</td></tr>`)}</tbody></table>
            <div class="small mut" style="margin-top:6px">${p.rule_version ? `Från leverantörens regel, version ${p.rule_version} (${MODE[p.rule_mode] || p.rule_mode})` : sug ? 'Ingen regel för leverantören än. Godkänner du bokförs förslaget. När tre underlag godkänts på samma konto föreslår Bok en regel, och då går resten automatiskt.' : ''}</div>`
          : h`<p class="mut small" style="margin:0">${sug ? `Claude är osäker, så inget konto är ifyllt. Ange kostnadskonto när du godkänner, till exempel ${sug.account} om förslaget stämmer.` : 'Ingen regel för leverantören. Ange kostnadskonto när du godkänner.'}</p>`}
          ${reviewable ? h`<div class="acts" style="margin-top:14px">
            <label class="f" style="width:150px">Kostnadskonto<input class="in" id="acct" inputmode="numeric" placeholder="${lines[0]?.account ?? 't.ex. 6110'}"></label>
            ${inv.kind === 'receipt' ? h`<label class="f" style="width:190px">Betalt med<select class="in" id="paid">${payOptions(usedCard ? cards : cards.filter((k) => k.active)).map(([v, l]) => h`<option value="${v}" ${v === payValue(inv.paid_with, inv.card_id) ? new Raw('selected') : ''}>${l}</option>`)}</select></label>` : ''}
            <button class="btn pri" data-act="approve" style="align-self:end">Godkänn och bokför <kbd style="background:transparent;color:inherit">⌘↵</kbd></button>
            <button class="btn" data-act="ask-customer" style="align-self:end">Fråga kunden</button>
            <button class="btn danger" data-act="reject" style="align-self:end">Avvisa</button></div>`
          : decidable ? h`<div class="acts" style="margin-top:14px">${openQ ? '' : h`<button class="btn" data-act="ask-customer">Fråga kunden</button>`}<button class="btn danger" data-act="reject">Avvisa</button></div>` : ''}
        </div>

        ${questionsCard(t.questions, clientId)}

        ${booking ? h`<div class="card"><h2>Bokning i ${c?.ledger_connected ? 'Fortnox' : 'huvudboken'}</h2>
          <p style="margin:0">${booking.state === 'booked' ? h`Bokförd${booking.ledger_ref?.givenNumber ? h` som leverantörsfaktura ${booking.ledger_ref.givenNumber}` : booking.ledger_ref?.series ? h` som verifikation ${booking.ledger_ref.series} ${booking.ledger_ref.number}` : ''}.` : h`Läge: ${booking.state}`}
          <span class="small mut">${booking.approved_by ? '' : 'Bokades automatiskt. '}Vårt id ${booking.marker}</span></p>${booking.last_error ? h`<p class="err">${booking.last_error}</p>` : ''}
          ${t.autoError ? h`<div class="qa" style="margin-top:10px">${chip(['Bokades fel', 'block'])} <span class="small mut">${t.autoError.reported_by} · ${when(t.autoError.created_at)}</span>
              <div style="margin-top:4px">${ERRKIND[t.autoError.kind] || t.autoError.kind}${t.autoError.note ? h`: ${t.autoError.note}` : ''}</div></div>`
            : !booking.approved_by && booking.state !== 'failed' ? h`<div class="acts" style="margin-top:10px"><button class="btn ghost" data-act="auto-error">Bokades fel</button></div>` : ''}</div>` : ''}

        <div class="card"><h2>Händelser</h2><ul class="chain">${t.log.map((e) => h`<li class="${/block|fail|reject/.test(e.action) ? 'warn' : ''}"><b style="font-weight:500">${e.action}</b> <span class="mut small">${e.actor} · ${when(e.at)}</span></li>`)}</ul>
          <p class="small mut" style="margin:0">Original: ${t.document.filename}</p></div>
      </div></div></div>`, `#/k/${clientId}/underlag`);

  renderPdf($('#pdf'), `/clients/${clientId}/documents/${t.document.id}/file`, t.fields.filter((f) => f.bbox).map((f) => ({ name: f.name, page: f.page, bbox: f.bbox })), t.document)
    .then(() => linkHighlights($('#flds')));
  linkHighlights($('#flds'));

  const act = async (name, fn) => {
    const btn = document.querySelector(`[data-act="${name}"]`);
    if (btn) btn.disabled = true;
    try { await fn(); } catch (e) { fail(e); } finally { if (btn) btn.disabled = false; }
  };
  const approve = () => act('approve', async () => {
    const a = $('#acct')?.value.trim();
    const pw = $('#paid')?.value;
    let prop = p, ver = inv.version;
    // Ny leverantör på en faktura: läggs upp i samma steg, efter kontroll av uppgifterna och bankgirot.
    if (inv.kind !== 'receipt' && !inv.supplier_id) {
      const r = await ask({ title: `Ny leverantör: ${inv.supplier_name}`, text: 'Leverantören läggs upp och fakturan bokförs. Kontrollera uppgifterna mot fakturan, särskilt bankgirot: det är dit betalningarna går.', ok: 'Lägg upp och bokför', fields: [
        { name: 'name', label: 'Namn', value: inv.supplier_name, required: true }, { name: 'orgnr', label: 'Org.nr', value: inv.supplier_orgnr, required: true },
        { name: 'bankgiro', label: 'Bankgiro', value: inv.bankgiro ?? '' }] });
      if (!r) return;
      await api('POST', `/clients/${clientId}/suppliers`, { name: r.name, orgnr: r.orgnr, ...(r.bankgiro ? { bankgiro: r.bankgiro } : {}) });
      await api('POST', `/clients/${clientId}/invoices/${id}/redecide`);
      const t2 = await api('GET', `/clients/${clientId}/invoices/${id}`);
      if (t2.invoice.status !== 'awaiting_review') { toast('Leverantören är upplagd.'); await refreshMe(); route(); return; }
      prop = t2.proposals[t2.proposals.length - 1]; ver = t2.invoice.version;
    }
    const res = await api('POST', `/clients/${clientId}/proposals/${prop.id}/approve`, { expectedVersion: ver, ...(a ? { account: Number(a) } : {}), ...(pw && pw !== payValue(inv.paid_with, inv.card_id) ? payBody(pw) : {}) });
    toast(a && lines[0] && Number(a) !== lines[0].account ? `Godkänd med konto ${a}. Ändringen är noterad för regelgranskning.` : 'Godkänd. Bokförs nu.');
    if (res.suggestedRule) toast(`Tredje gången på samma konto: en regel för ${inv.supplier_name} är föreslagen.`, { label: 'Visa', run: () => go(`#/k/${clientId}/leverantorer`) });
    await refreshMe(); go('#/');
  });
  const on = (name, fn) => { const b = document.querySelector(`[data-act="${name}"]`); if (b) b.onclick = fn; };
  on('back', () => history.length > 1 ? history.back() : go('#/'));
  on('approve', approve);
  on('reject', () => act('reject', async () => {
    const r = await ask({ title: 'Avvisa fakturan', text: 'Den bokförs inte. Orsaken sparas i loggen.', fields: [{ name: 'reason', label: 'Orsak', required: true, value: '' }], ok: 'Avvisa', danger: true });
    if (!r) return;
    await api('POST', `/clients/${clientId}/invoices/${id}/reject`, { expectedVersion: inv.version, reason: r.reason });
    toast('Avvisad.'); await refreshMe(); go('#/');
  }));
  on('auto-error', () => act('auto-error', async () => {
    const r = await ask({ title: 'Den automatiska bokningen var fel',
      text: `Rätta verifikationen i ${c?.ledger_connected ? 'Fortnox' : 'huvudboken'}. Här noteras felet så att det syns i utfallet, och regeln för ${inv.supplier_name} går tillbaka till att bara föreslå.`,
      fields: [{ name: 'kind', label: 'Vad var fel', options: Object.entries(ERRKIND), value: 'account' }, { name: 'note', label: 'Kommentar (valfri)', textarea: true, value: '' }], ok: 'Markera som fel', danger: true });
    if (!r) return;
    const res = await api('POST', `/clients/${clientId}/invoices/${id}/auto-error`, { kind: r.kind, ...(r.note?.trim() ? { note: r.note.trim() } : {}) });
    toast(res.rulePaused ? `Noterat. Regeln för ${inv.supplier_name} föreslår nu bara, så nästa underlag granskas.` : 'Noterat.');
    route();
  }));
  on('ask-customer', () => act('ask-customer', async () => {
    const text = await askCustomerDialog(clientId, `faktura ${inv.invoice_no} från ${inv.supplier_name}`);
    if (!text) return;
    await api('POST', `/clients/${clientId}/questions`, { invoiceId: id, text, expectedVersion: inv.version });
    toast('Frågan är skickad. Fakturan väntar på kunden.'); await refreshMe(); route();
  }));
  on('redecide', () => act('redecide', async () => {
    const r = await api('POST', `/clients/${clientId}/invoices/${id}/redecide`);
    toast(r.outcome === 'auto' ? 'Klar för automatisk bokning.' : `Kvar för granskning: ${r.reasons.map((x) => REASON[x] || x).join(', ')}`);
    await refreshMe(); route();
  }));
  on('add-supplier', () => act('add-supplier', async () => {
    const r = await ask({ title: 'Lägg upp leverantör', text: 'Kontrollera uppgifterna mot fakturan.', ok: 'Lägg upp', fields: [
      { name: 'name', label: 'Namn', value: inv.supplier_name, required: true }, { name: 'orgnr', label: 'Org.nr', value: inv.supplier_orgnr, required: true },
      { name: 'bankgiro', label: 'Bankgiro', value: inv.bankgiro ?? '' }] });
    if (!r) return;
    await api('POST', `/clients/${clientId}/suppliers`, { name: r.name, orgnr: r.orgnr, ...(r.bankgiro ? { bankgiro: r.bankgiro } : {}) });
    await api('POST', `/clients/${clientId}/invoices/${id}/redecide`);
    toast('Leverantören är upplagd.'); await refreshMe(); route();
  }));
  on('confirm-bg', () => act('confirm-bg', async () => {
    const r = await ask({ title: 'Bekräfta nytt bankgiro', text: `Fakturan anger bankgiro ${inv.bankgiro}. Ring leverantören på ett nummer du redan har, inte numret på fakturan, innan du bekräftar.`, ok: 'Jag har kontrollerat', danger: true });
    if (!r) return;
    await api('POST', `/clients/${clientId}/suppliers/${inv.supplier_id}/confirm-bank-details`, { bankgiro: inv.bankgiro, invoiceId: id });
    toast('Bankgirot är bekräftat.'); await refreshMe(); route();
  }));
  S.view = { keys: (e) => { if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && reviewable) approve(); if (e.key === 'Escape') go('#/'); } };
}

function actionsFor(reasons, inv, clientId) {
  const out = [];
  if (reasons.includes('UNKNOWN_SUPPLIER')) out.push(h`<button class="btn" data-act="add-supplier">Lägg upp leverantör</button>`);
  if (reasons.includes('NO_RULE') || reasons.includes('RULE_NOT_AUTO')) out.push(h`<a class="btn" href="#/k/${clientId}/leverantorer">Leverantörens regel</a>`);
  if (reasons.includes('BANK_DETAILS_CHANGED') && inv.supplier_id && inv.bankgiro) out.push(h`<button class="btn danger" data-act="confirm-bg">Bekräfta bankgiro ${inv.bankgiro}</button>`);
  out.push(h`<button class="btn" data-act="redecide">Kör beslutet igen</button>`);
  return out;
}

/* ---------- Underlag ---------- */
async function viewDocuments(clientId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const [d, mail, hs, vat] = await Promise.all([api('GET', `/clients/${clientId}/documents`), api('GET', `/clients/${clientId}/inbox`), api('GET', `/clients/${clientId}/history`).catch(() => null), api('GET', `/clients/${clientId}/vat`).catch(() => null)]);
  // Kundfakturorna läses från Fortnox; startsidan väntar inte på dem.
  const rcP = c.ledger_connected ? api('GET', `/clients/${clientId}/customer-invoices`).catch(() => null) : Promise.resolve(null);
  const fx = c.ledger_connected ? await api('GET', `/clients/${clientId}/fortnox-inbox`).catch(() => null) : null;
  // Nästa steg efter kopplingen: lär av historiken, och godkänn det som lärts.
  const next = !c.ledger_connected || !hs ? null
    : !hs.last ? ['Lär Bok av bokföringen i Fortnox', 'Bok läser hur leverantörerna har bokförts de senaste två åren och föreslår regler. Sedan bokförs återkommande fakturor automatiskt.', 'Läs historiken']
    : hs.pendingLearned ? [`${hs.pendingLearned} regler väntar på dig`, 'Bok har lärt sig konto och moms för leverantörerna ur historiken. Godkänn dem så bokförs nya fakturor automatiskt.', 'Visa reglerna']
    : null;
  // Momsen: påminnelse tre veckor före deadline.
  const vatDue = vat?.due && vat.daysLeft <= 21
    ? [`Momsen för ${vat.due.label} ska in senast ${longDate(vat.due.deadline)}`, `Om ${vat.daysLeft} ${vat.daysLeft === 1 ? 'dag' : 'dagar'}. Kontrollera att perioden är komplett innan du lämnar in från Fortnox.`, 'Visa momsen', `#/k/${clientId}/moms/${vat.due.start}`]
    : null;
  shell(h`<div class="fadein">
    <div class="top"><div><h1>${c.name}</h1><div class="sub">Org.nr ${c.orgnr} · ${c.ledger_connected ? 'Kopplad till Fortnox' : 'Inte kopplad till Fortnox'}</div></div>
      <div class="tools">${!c.ledger_connected ? h`<a class="btn" href="/oauth/fortnox/start?clientId=${clientId}">Koppla Fortnox</a>` : ''}<a class="btn" href="#/k/${clientId}/leverantorer">Leverantörer och regler</a><a class="btn" href="#/k/${clientId}/kunder">Kundens användare</a></div></div>
    <div id="rcnote"></div>
    ${[vatDue, next].filter(Boolean).map((x) => h`<div class="card nextstep"><div><b>${x[0]}</b><div class="small mut">${x[1]}</div></div><a class="btn pri" href="${x[3] || `#/k/${clientId}/leverantorer`}">${x[2]}</a></div>`)}
    <label class="drop" id="drop"><span class="big">+</span><b>Släpp fakturor och kvitton var som helst i fönstret</b><span class="small mut">Eller klicka för att välja. PDF eller bild. Allt tolkas direkt, och det som är säkert bokförs.</span>
      <input type="file" id="file" multiple accept="application/pdf,image/*" hidden></label>
    ${mail.address ? h`<p class="small mut mailrow">Eller mejla och vidarebefordra till ${addr(mail.address)}</p>` : ''}
    ${fx ? h`<div class="small mut mailrow" id="fxinbox">Det som kommer in i Fortnox inkorg hämtas också hit, var tionde minut. ${fx.checkedAt ? `Senast kontrollerad ${when(fx.checkedAt)}.` : 'Inte kontrollerad än.'}
      <button class="btn sm" id="fxget">Hämta från Fortnox nu</button>
      ${fx.skipped.length ? h`<div style="margin-top:4px">Ligger kvar i Fortnox, läses inte in: ${fx.skipped.map((x) => `${x.name} (${x.reason.toLowerCase()})`).join(', ')}</div>` : ''}</div>` : ''}
    <div class="sect"><h2>Underlag</h2><span class="small mut">${d.items.length} senaste</span></div>
    ${d.items.length ? h`<div class="card scroll" style="padding:4px 8px"><table class="stack"><thead><tr><th>Fil</th><th>Typ</th><th>Faktura</th><th class="num">Belopp</th><th>Läge</th></tr></thead>
      <tbody>${d.items.map((x) => h`<tr class="row" data-href="${x.invoice_id ? `#/k/${clientId}/f/${x.invoice_id}` : `#/k/${clientId}/u/${x.id}`}">
        <td data-l="Fil">${x.filename}<div class="small mut">${when(x.received_at)}${x.channel === 'fortnox' ? ' · från Fortnox inkorg' : ''}</div></td><td data-l="Typ">${DOCTYPE[x.doc_type] || '–'}</td>
        <td data-l="Faktura">${x.supplier_name ? h`${x.supplier_name} <span class="mut">${x.invoice_no}</span>` : '–'}</td>
        <td data-l="Belopp" class="num">${x.total_ore == null ? '' : money(x.total_ore)}</td>
        <td data-l="Läge">${x.invoice_status ? chip(STATUS[x.invoice_status] || [x.invoice_status, 'mut']) : chip(EXTRACTION[x.extraction_status] || [x.extraction_status, 'mut'])}</td></tr>`)}</tbody></table></div>`
      : h`<div class="card empty">Inga underlag än.</div>`}</div>`, `#/k/${clientId}/underlag`);
  document.querySelectorAll('tr[data-href]').forEach((tr) => (tr.onclick = () => go(tr.dataset.href)));
  $('#file').onchange = (e) => upload(clientId, [...e.target.files]);
  if ($('#fxget')) $('#fxget').onclick = async (e) => {
    e.target.disabled = true;
    e.target.textContent = 'Hämtar…';
    try {
      const r = await api('POST', `/clients/${clientId}/fortnox-inbox/import`);
      toast(r.imported ? `${plural(r.imported, 'nytt underlag', 'nya underlag')} från Fortnox. De tolkas nu.`
        : r.inInbox ? 'Inget nytt i Fortnox inkorg.' : 'Fortnox inkorg är tom.');
      if (r.handledInFortnox) toast(`${plural(r.handledInFortnox, 'underlag har', 'underlag har')} bokförts direkt i Fortnox och stoppats här.`);
      await refreshMe();
      route();
    } catch (err) { fail(err); e.target.disabled = false; e.target.textContent = 'Hämta från Fortnox nu'; }
  };
  S.view = null;
  rcP.then((r) => {
    const el = $('#rcnote');
    if (!el || !r?.available || !r.overdueCount) return;
    const oldest = r.unpaid.find((x) => x.daysOverdue > 0);
    el.outerHTML = String(h`<div class="card nextstep"><div><b>${plural(r.overdueCount, 'kundfaktura är förfallen', 'kundfakturor är förfallna')}, ${krShort.format(r.overdueOre / 100)} kr</b>
      <div class="small mut">Äldsta: ${oldest.customer}, faktura ${oldest.number}, ${plural(oldest.daysOverdue, 'dag', 'dagar')} sen.</div></div>
      <a class="btn" href="#/k/${clientId}/kundfakturor">Visa kundfakturor</a></div>`);
  });
}

const SIZE_LIMIT = 20 * 1024 * 1024;
async function upload(clientId, files) {
  for (const f of files) {
    if (f.size > SIZE_LIMIT) { toast(`${f.name} är större än 20 MB`); continue; }
    toast(`Tolkar ${f.name}…`);
    try {
      const b64 = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = no; r.readAsDataURL(f); });
      const r = await api('POST', `/clients/${clientId}/documents?extract=now`, { filename: f.name, mime: mimeOf(f), channel: 'upload', contentBase64: b64 });
      const x = r.extraction;
      if (r.duplicate) toast(`${f.name} finns redan.`);
      else if (!x) toast(`${f.name} är mottagen och tolkas strax.`);
      else if (x.status === 'invoice' && x.duplicate) toast(`${f.name}: samma faktura finns redan.`);
      else if (x.status === 'invoice') toast(x.outcome === 'auto' ? `${f.name} bokförs automatiskt.` : `${f.name} ligger för granskning: ${(x.reasons || []).map((c) => REASON[c] || c).join(', ')}`);
      else if (x.status === 'needs_human') toast(`${f.name}: ${x.reason}`);
      else toast(`${f.name}: tolkningen misslyckades, nytt försök görs.`);
    } catch (e) { fail(e); }
  }
  await refreshMe();
  route();
}

async function viewDocument(clientId, id) {
  const d = await api('GET', `/clients/${clientId}/documents/${id}`);
  if (d.invoice_id) return go(`#/k/${clientId}/f/${d.invoice_id}`);
  const sources = d.extraction?.sources || [];
  shell(h`<div class="fadein">
    <button class="back" data-act="back">← Tillbaka</button>
    <div class="top"><div><h1>${d.filename}</h1><div class="sub">${DOCTYPE[d.doc_type] || 'Okänd typ'} · mottagen ${when(d.received_at)}</div></div>
      <div class="tools">${chip(EXTRACTION[d.extraction_status] || [d.extraction_status, 'mut'])}</div></div>
    <div class="detail"><div class="pdfw" id="pdf"></div>
      <div class="stack3">
        <div class="card"><h2>Varför den behöver dig</h2><p style="margin:0">${d.extraction_note || 'Tolkningen pågår.'}</p>
          ${(d.extraction?.notes || []).length ? h`<details class="small mut" style="margin-top:8px"><summary>Detaljer från tolkningen</summary><ul>${d.extraction.notes.map((n) => h`<li>${n}</li>`)}</ul></details>` : ''}
          <div class="acts" style="margin-top:12px"><button class="btn" data-act="reextract">Tolka om</button>${(d.questions || []).some((q) => !q.answered_at) ? '' : h`<button class="btn" data-act="ask-customer">Fråga kunden</button>`}</div></div>
        ${questionsCard(d.questions, clientId)}
        ${sources.length ? h`<div class="card"><h2>Det som gick att läsa</h2><div id="flds">${fieldRows(sources.map((s) => ({ ...s, source_text: s.sourceText })), 'SEK')}</div></div>` : ''}
      </div></div></div>`, `#/k/${clientId}/underlag`);
  renderPdf($('#pdf'), `/clients/${clientId}/documents/${id}/file`, sources.filter((s) => s.bbox), d).then(() => $('#flds') && linkHighlights($('#flds')));
  $('[data-act=back]').onclick = () => (history.length > 1 ? history.back() : go('#/'));
  const askBtn = $('[data-act=ask-customer]');
  if (askBtn) askBtn.onclick = async () => {
    const text = await askCustomerDialog(clientId, d.filename);
    if (!text) return;
    try { await api('POST', `/clients/${clientId}/questions`, { documentId: id, text }); toast('Frågan är skickad till kunden.'); route(); } catch (e) { fail(e); }
  };
  $('[data-act=reextract]').onclick = async (e) => {
    e.target.disabled = true;
    try {
      const r = await api('POST', `/clients/${clientId}/documents/${id}/extract`);
      toast(r.status === 'invoice' ? 'Tolkad som faktura.' : r.reason || r.error || 'Tolkad.');
      await refreshMe(); route();
    } catch (err) { fail(err); e.target.disabled = false; }
  };
  S.view = { keys: (e) => { if (e.key === 'Escape') go('#/'); } };
}

/* ---------- Leverantörer och regler ---------- */
/** Kortet där Bok lär sig av bokföringen i Fortnox. */
function histHeadline(L, sum) {
  const proposed = (sum.proposed || 0) + (sum.proposedFromVouchers || 0);
  if (!sum.invoices && !sum.vouchers) return `Fortnox hade inga bokförda kostnader sedan ${L.from_date}, varken leverantörsfakturor eller verifikationer.`;
  const parts = [];
  if (sum.invoices) parts.push(`${sum.invoices} leverantörsfakturor från ${sum.suppliers} leverantörer`);
  if (sum.vouchers) parts.push(`${sum.vouchers} kostnader i verifikationer`);
  return `${parts.join(' och ')} sedan ${L.from_date}. ${proposed ? `${proposed} regler föreslagna.` : 'Inga nya regler än.'}${sum.alreadyHadRule ? ` ${sum.alreadyHadRule} leverantörer hade redan regel.` : ''}`;
}

function historyCard(clientId, c, hs) {
  if (!c?.ledger_connected) return h`<div class="card stack3"><b>Lär av bokföringen i Fortnox</b><span class="small mut">Koppla Fortnox först. Då kan Bok läsa hur leverantörerna har bokförts och ta över bokföringen direkt.</span></div>`;
  const L = hs.last;
  const sum = L?.summary;
  const limitKr = hs.autoLimitOre / 100;
  const limitNote = hs.pendingLearned || sum?.proposed
    ? h`<div class="small mut">Bolagets gräns för automatik är ${krShort.format(limitKr)} kr. Allt över gränsen granskas. <a href="#/k/${clientId}/installningar">Ändra under Inställningar</a>.</div>` : '';
  if (!L) return h`<div class="card stack3"><b>Lär av bokföringen i Fortnox</b>
    <span class="small mut">Bok läser leverantörsfakturorna och verifikationerna (t.ex. kortköp och autogiron) från de senaste 24 månaderna och ser hur varje kostnad har bokförts. Där det är entydigt föreslås en regel med konto, moms och beloppsgräns. Inget bokförs, och inget ändras i Fortnox.</span>
    <div><button class="btn pri" data-act="hist-import">Läs historiken</button></div></div>`;
  if (L.status === 'running') return h`<div class="card stack3"><b>Läser historiken från Fortnox</b>
    <span class="small mut"><span class="live"><i></i></span> ${L.progress ? `${L.progress} fakturor och verifikationer lästa hittills.` : 'Hämtar leverantörer, fakturor och verifikationer.'} Fortnox tillåter 25 anrop per 5 sekunder, så det tar en stund. Du kan lämna sidan.</span></div>`;
  if (L.status === 'failed') return h`<div class="card stack3"><b>Det gick inte att läsa historiken</b><span class="small err">${L.error || 'Okänt fel'}</span>
    <div><button class="btn" data-act="hist-import">Försök igen</button></div></div>`;
  return h`<div class="card stack3"><b>Lärt av bokföringen i Fortnox</b>
    <span>${histHeadline(L, sum)}</span>
    ${sum.recurring?.length ? h`<span class="small mut">Bok känner igen ${sum.recurring.length} återkommande kostnader i verifikationerna. När ett kvitto eller en faktura från någon av dem kommer in föreslås en regel direkt, med kontot och momsen från Fortnox.</span>
      <details class="small"><summary>Visa de ${sum.recurring.length} kostnaderna</summary><ul>${sum.recurring.map((x) => h`<li>${x.name} <span class="mut">→ konto ${x.account}, moms ${x.vatRate} % (${x.count} st)</span></li>`)}</ul></details>` : ''}
    ${hs.pendingLearned ? h`<span class="small mut">Varje regel bygger på minst tre fakturor på samma konto och moms. Godkänner du dem bokförs nya fakturor från leverantörerna automatiskt, så länge alla kontroller går igenom.</span>` : ''}
    ${limitNote}
    ${sum.notLearned?.length ? h`<details class="small"><summary>${sum.notLearned.length} leverantörer fick ingen regel</summary><ul>${sum.notLearned.map((x) => h`<li>${x.name} <span class="mut">(${x.invoices} st): ${x.why}</span></li>`)}</ul></details>` : ''}
    <div class="acts">${hs.pendingLearned ? h`<button class="btn pri" data-act="hist-approve">Godkänn ${hs.pendingLearned} regler som automatiska</button>` : ''}<button class="btn ghost" data-act="hist-import">Läs igen</button></div></div>`;
}

async function viewSuppliers(clientId) {
  const c = client(clientId);
  const [s, hs] = await Promise.all([api('GET', `/clients/${clientId}/suppliers`), api('GET', `/clients/${clientId}/history`)]);
  const me = S.me.id;
  // Egen regel: i ensamläge får man godkänna den när historiken räcker, annars aldrig.
  const ownBlock = (x) => !s.soloMode
    ? 'Du föreslog regeln. En kollega måste godkänna den.'
    : x.history < s.soloMinHistory ? `Ensamläge: ${x.history} av ${s.soloMinHistory} bokförda underlag på regelns konto. Godkänn några för hand först.`
    : null;
  shell(h`<div class="fadein">
    <div class="top"><div><h1>Leverantörer och regler</h1><div class="sub">${c?.name} · ${s.soloMode ? `Ensamläge: din egen regel kan bli automatisk när ${s.soloMinHistory} underlag bokförts på samma konto` : 'En regel blir automatisk först när en kollega godkänt den'}</div></div>
      <div class="tools"><button class="btn" data-act="new-sup">Ny leverantör</button></div></div>
    ${historyCard(clientId, c, hs)}
    ${s.items.length ? h`<div class="card scroll" style="padding:4px 8px"><table class="stack"><thead><tr><th>Leverantör</th><th>Bankgiro</th><th>Regel</th><th>Läge</th><th class="num">Bokförda</th><th></th></tr></thead>
      <tbody>${s.items.map((x) => {
        const v = x.versions.find((y) => y.mode !== 'auto' || y.approved_at);
        const pending = v && !v.approved_at;
        return h`<tr><td data-l="Leverantör"><b style="font-weight:500">${x.name}</b><div class="small mut">${x.orgnr}</div></td>
          <td data-l="Bankgiro">${x.bankgiro || '–'}${x.bank_details_verified_at ? h`<div class="small mut">kontrollerat</div>` : ''}</td>
          <td data-l="Regel">${v ? h`Konto ${v.account}, moms ${String(v.vat_rate).replace('.', ',')} %${v.limit_ore ? h`<div class="small mut">högst ${money(v.limit_ore)}</div>` : ''}<div class="small mut">v${v.version} av ${v.proposed_by_name}${v.approved_by_name ? `, godkänd av ${v.approved_by_name}` : ''}</div>` : h`<span class="mut">Ingen regel</span>`}</td>
          <td data-l="Läge">${v ? chip([MODE[v.mode], v.mode === 'auto' ? 'ok' : v.mode === 'paused' ? 'mut' : 'review']) : ''}</td>
          <td data-l="Bokförda" class="num">${x.booked}${x.in_ledger ? h`<div class="small mut">${x.in_ledger} i Fortnox</div>` : ''}</td>
          <td data-l=""><div class="acts" style="justify-content:flex-end">
            ${pending ? h`<button class="btn" data-act="approve-rule" data-id="${v.id}" ${v.proposed_by === me && ownBlock(x) ? h`disabled title="${ownBlock(x)}"` : ''}>Godkänn som automatisk</button>
              ${v.proposed_by === me && s.soloMode ? h`<span class="small mut">${x.history} av ${s.soloMinHistory}</span>` : ''}` : ''}
            <button class="btn" data-act="new-rule" data-id="${x.id}" data-name="${x.name}" data-acct="${v?.account ?? ''}" data-vat="${v?.vat_rate ?? 25}">${v ? 'Ändra regel' : 'Skapa regel'}</button></div></td></tr>`;
      })}</tbody></table></div>`
      : h`<div class="card empty">Inga leverantörer än. De läggs upp från fakturorna i kön.</div>`}</div>`, `#/k/${clientId}/leverantorer`);

  document.querySelectorAll('[data-act=new-rule]').forEach((b) => (b.onclick = async () => {
    const r = await ask({ title: `Regel för ${b.dataset.name}`, text: 'En ny version börjar alltid som förslag. Den blir automatisk först när en kollega godkänner den.', ok: 'Föreslå', fields: [
      { name: 'account', label: 'Kostnadskonto', value: b.dataset.acct, required: true, inputmode: 'numeric' },
      { name: 'vatRate', label: 'Momssats', value: String(b.dataset.vat), options: [['25', '25 %'], ['12', '12 %'], ['6', '6 %'], ['0', '0 %']] },
      { name: 'limit', label: 'Högsta belopp för automatik, kr (valfritt)', value: '', inputmode: 'numeric' },
      { name: 'mode', label: 'Läge tills den godkänns', value: 'suggest', options: [['suggest', 'Föreslår kontering'], ['shadow', 'Skugga (bara mätning)'], ['paused', 'Pausad']] }] });
    if (!r) return;
    try {
      await api('POST', `/clients/${clientId}/suppliers/${b.dataset.id}/rule-versions`, {
        account: Number(r.account), vatRate: Number(r.vatRate), mode: r.mode, limitOre: r.limit ? Math.round(Number(r.limit.replace(/\s/g, '').replace(',', '.')) * 100) : null });
      toast('Regeln är föreslagen. En kollega behöver godkänna den för automatik.'); route();
    } catch (e) { fail(e); }
  }));
  document.querySelectorAll('[data-act=approve-rule]').forEach((b) => (b.onclick = async () => {
    const r = await ask({ title: 'Godkänn regeln som automatisk', text: 'Fakturor från leverantören bokförs då utan granskning, så länge alla kontroller går igenom.', ok: 'Godkänn' });
    if (!r) return;
    try { await api('POST', `/clients/${clientId}/rule-versions/${b.dataset.id}/approve`, { mode: 'auto' }); toast('Regeln är automatisk.'); route(); } catch (e) { fail(e); }
  }));
  document.querySelectorAll('[data-act=hist-import]').forEach((b) => (b.onclick = async () => {
    b.disabled = true;
    try { await api('POST', `/clients/${clientId}/history/import`, {}); route(); } catch (e) { fail(e); b.disabled = false; }
  }));
  const ha = $('[data-act=hist-approve]');
  if (ha) ha.onclick = async () => {
    const r = await ask({ title: `Godkänn ${hs.pendingLearned} regler som automatiska`, text: 'Fakturor från leverantörerna bokförs då utan granskning, med kontot och momsen från historiken. Allt som avviker granskas ändå: ny bankgiro, annan moms, ovanligt belopp eller över gränsen.', ok: 'Godkänn alla' });
    if (!r) return;
    try {
      const x = await api('POST', `/clients/${clientId}/history/approve`, {});
      toast(x.failed ? `${x.approved} regler automatiska. ${x.failed} gick inte: ${x.reasons[0]}` : `${x.approved} regler är automatiska.`);
      route();
    } catch (e) { fail(e); }
  };
  // Medan historiken läses: titta igen om en stund, så länge sidan visas.
  if (hs.last?.status === 'running') setTimeout(() => { if (location.hash === `#/k/${clientId}/leverantorer`) route(); }, 2500);
  $('[data-act=new-sup]').onclick = async () => {
    const r = await ask({ title: 'Ny leverantör', ok: 'Lägg upp', fields: [{ name: 'name', label: 'Namn', required: true }, { name: 'orgnr', label: 'Org.nr', required: true }, { name: 'bankgiro', label: 'Bankgiro' }] });
    if (!r) return;
    try { await api('POST', `/clients/${clientId}/suppliers`, { name: r.name, orgnr: r.orgnr, ...(r.bankgiro ? { bankgiro: r.bankgiro } : {}) }); route(); } catch (e) { fail(e); }
  };
  S.view = null;
}

/* ---------- Banken ---------- */
const DIR = { out: 'Pengar ut', in: 'Pengar in' };
async function viewBank(clientId, filter = S.bankFilter || 'open', source = S.bankSource?.[clientId] || 'bank') {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  let b = await api('GET', `/clients/${clientId}/bank?filter=${filter}&source=${encodeURIComponent(source)}`);
  // Ett kort som inte finns längre: tillbaka till företagskontot.
  if (source !== 'bank' && !b.sources.some((x) => x.id === source)) { source = 'bank'; b = await api('GET', `/clients/${clientId}/bank?filter=${filter}&source=bank`); }
  S.bankFilter = filter;
  S.bankSource = { ...(S.bankSource || {}), [clientId]: source };
  const card = b.sources.find((x) => x.id && x.id === source);
  const n = (k) => b.counts[k] || 0;
  const done = n('matched') + n('planned') + n('booked');
  const total = Object.values(b.counts).reduce((a, x) => a + x, 0);
  const autoPct = total ? Math.round((done / total) * 100) : 0;
  const last = b.imports[0];
  const me = S.me.id;
  const ruleById = Object.fromEntries(b.rules.map((r) => [r.id, r]));
  const why = (t) => {
    const m = t.match;
    if (t.status === 'in_ledger') return h`Redan bokförd i Fortnox, verifikation ${m?.voucher ?? t.ledger_voucher ?? ''}`;
    if (t.status === 'matched') return m?.kind === 'card_payment' ? h`Inbetalning från företagskontot` : h`Kvitto från ${t.supplier_name}`;
    if (t.status === 'planned' || t.status === 'booked') {
      const ref = t.ledger_ref;
      const paidCard = m?.kind === 'card_payment' && !t.decided_by_name ? b.sources.find((x) => x.id === m.cardId) : null;
      const what = paidCard ? h`Betalning av kortfakturan, ${cardName(paidCard)}` : m?.kind === 'customer_payment' ? h`Inbetalning på kundfaktura ${m.invoiceNumber}` : t.invoice_kind === 'invoice' ? h`Betalning av faktura ${t.invoice_no}, ${t.supplier_name}` : t.rule_pattern ? h`Regel "${t.rule_pattern}"` : h`Bokförd av ${t.decided_by_name || 'konsult'}`;
      return h`${what}${ref?.series ? h` · ver ${ref.series} ${ref.number}` : ''}`;
    }
    if (t.status === 'ignored') return h`${t.note || ''}${t.decided_by_name ? h` <span class="mut">(${t.decided_by_name})</span>` : ''}`;
    if (t.status === 'awaiting_customer') return h`${t.question ? 'Frågat om kvitto' : ''}`;
    if (t.answer) return h`<span class="chip ans">Kunden: ${t.answer}</span>`;
    if (t.note) return h`<span class="err">${t.note}</span>`;
    return m ? h`${m.why}` : '';
  };
  const suggestion = (t) => {
    const m = t.match;
    if (!m || m.kind === 'none' || m.sure) return '';
    if (m.kind === 'rule') {
      const r = ruleById[m.ruleId];
      return r ? h`<button class="btn" data-act="book" data-id="${t.id}" data-acct="${r.account}" data-vat="${r.vat_rate}">Bokför på ${r.account}</button>` : '';
    }
    if (m.kind === 'customer_payment') return h`<button class="btn" data-act="cust-one" data-id="${t.id}" data-inv="${m.invoiceNumber}">Faktura ${m.invoiceNumber}</button>`;
    if (m.kind === 'supplier_payment' && m.invoiceId.startsWith('fx:')) return h`<button class="btn" data-act="lpay-one" data-id="${t.id}" data-inv="${m.invoiceId.slice(3)}">Koppla till fakturan i Fortnox</button>`;
    return h`<button class="btn" data-act="match-one" data-id="${t.id}" data-inv="${m.invoiceId}">Koppla till förslaget</button>`;
  };
  const open = (t) => ['unmatched', 'awaiting_customer', 'awaiting_review'].includes(t.status);

  shell(h`<div class="fadein">
    <div class="top"><div><h1>Bank</h1><div class="sub">${c.name} · ${card ? `${cardName(card)} · kreditkort, konto ${card.account}` : `Företagskontot ${b.settings.bank_account}`}${last ? ` · Senast inläst ${when(last.created_at)} (${last.filename})` : ''}</div></div>
      <div class="tools"><label class="btn pri" for="bankfile">${card ? 'Läs in kortutdrag' : 'Läs in kontoutdrag'}</label><input type="file" id="bankfile" accept=".csv,.txt,.xml,text/csv,application/xml,text/xml" hidden></div></div>
    ${b.sources.length > 1 ? h`<div class="seg srcs" role="tablist" aria-label="Konto">${b.sources.map((x) => h`<label><input type="radio" name="bsrc" value="${x.id || 'bank'}" ${(x.id || 'bank') === source ? new Raw('checked') : ''}><span>${x.id ? cardName(x) : x.name}${x.open ? h` <em class="cnt">${x.open}</em>` : ''}</span></label>`)}</div>` : ''}
    ${total ? h`<div class="kpis">
      <div class="card kpi"><div class="n">${autoPct}<small> %</small></div><div class="l">Klart utan dig</div><div class="c">${done} av ${total} rader kopplade eller bokförda</div></div>
      <div class="card kpi"><div class="n">${n('awaiting_review')}</div><div class="l">Att avgöra</div><div class="c">inget underlag eller flera som passar</div></div>
      <div class="card kpi"><div class="n">${n('awaiting_customer')}</div><div class="l">Frågat kunden</div><div class="c">kvitto saknas</div></div>
      <div class="card kpi"><div class="n">${n('unmatched')}</div><div class="l">Väntar på kvitto</div><div class="c">kunden får en fråga efter ${b.settings.missing_receipt_days} dagar</div></div>
    </div>` : card ? h`<div class="card empty stack3" style="text-align:left">
      <b>Läs in kortets kontoutdrag</b>
      <span class="mut small">Exportera utdraget för ${cardName(card)} som CSV från kortutgivarens webbplats. Varje köp kopplas till sitt kvitto, och saknas ett kvitto får kunden en fråga. Inbetalningen till kortet kopplas till betalningen från företagskontot och bokförs inte två gånger.</span></div>` : h`<div class="card empty stack3" style="text-align:left">
      <b>Läs in bankens kontoutdrag</b>
      <span class="mut small">Exportera kontoutdraget från internetbanken som camt.053 (ISO 20022) eller CSV. Varje rad kopplas till en bokförd faktura eller ett kvitto, eller bokförs enligt en bankregel. Saknas ett kvitto får kunden en fråga. Samma rad läses aldrig in två gånger, så det går bra att läsa in överlappande perioder.</span></div>`}
    ${!card && b.balance ? balanceCard(b.balance) : ''}
    ${total ? h`<div class="sect"><div class="seg" role="tablist">
        <label><input type="radio" name="bf" value="open" ${filter === 'open' ? new Raw('checked') : ''}><span>Öppna</span></label>
        <label><input type="radio" name="bf" value="all" ${filter === 'all' ? new Raw('checked') : ''}><span>Alla</span></label></div></div>
      ${b.transactions.length ? h`<div class="card scroll" style="padding:4px 8px"><table class="stack"><thead><tr><th>Datum</th><th>Text</th><th class="num">Belopp</th><th>Status</th><th>Vad den är</th><th></th></tr></thead>
        <tbody>${b.transactions.map((t) => h`<tr>
          <td data-l="Datum" class="nw">${t.date}</td>
          <td data-l="Text"><b style="font-weight:500">${t.text}</b>${t.reference ? h`<div class="small mut">${t.reference}</div>` : ''}</td>
          <td data-l="Belopp" class="num nw">${money(t.amount_ore)}</td>
          <td data-l="Status">${chip(t.status === 'matched' && t.match?.kind === 'card_payment' ? ['Kopplad', 'ok'] : BSTATUS[t.status] || [t.status, 'mut'])}</td>
          <td data-l="Vad den är" class="small">${why(t)}</td>
          <td data-l=""><div class="acts" style="justify-content:flex-end;flex-wrap:nowrap">${open(t) ? h`${suggestion(t)}
            <button class="btn" data-act="book" data-id="${t.id}">Bokför</button>
            ${t.amount_ore < 0 || !card ? h`<button class="btn" data-act="match" data-id="${t.id}">Koppla</button>` : ''}
            <button class="btn ghost" data-act="ignore" data-id="${t.id}">Bokförs inte</button>` : ''}</div></td></tr>`)}</tbody></table></div>`
        : h`<div class="card empty">${filter === 'open' ? 'Inget att avgöra. Allt i banken är kopplat, bokfört eller väntar på kunden.' : 'Inga bankrader.'}</div>`}` : ''}

    <div class="sect"><h2>Bankregler</h2><button class="btn" data-act="new-brule">Ny bankregel</button></div>
    <p class="small mut" style="margin:-6px 0 10px">För rader utan underlag, t.ex. bankavgifter och ränta. En regel bokför automatiskt först när den är godkänd${b.settings.solo_mode ? ` (i ensamläge: av dig, när ${b.soloMinHistory} rader bokförts för hand på samma konto)` : ' av en kollega'}, och aldrig över bolagets beloppsgräns.</p>
    ${b.rules.length ? h`<div class="card scroll" style="padding:4px 8px"><table class="stack"><thead><tr><th>Text innehåller</th><th>Riktning</th><th>Konto</th><th>Läge</th><th class="num">Använd</th><th></th></tr></thead>
      <tbody>${b.rules.map((r) => h`<tr><td data-l="Text innehåller"><b style="font-weight:500">${r.pattern}</b><div class="small mut">av ${r.proposed_by_name}${r.approved_by_name ? `, godkänd av ${r.approved_by_name}` : ''}</div></td>
        <td data-l="Riktning">${DIR[r.direction]}</td><td data-l="Konto">${r.account}${r.vat_rate ? h`<div class="small mut">moms ${r.vat_rate} %</div>` : ''}</td>
        <td data-l="Läge">${chip(r.mode === 'auto' ? ['Automatisk', 'ok'] : r.mode === 'paused' ? ['Pausad', 'mut'] : ['Föreslår', 'review'])}</td>
        <td data-l="Använd" class="num">${r.used}</td>
        <td data-l=""><div class="acts" style="justify-content:flex-end">
          ${r.mode === 'suggest' ? h`<button class="btn" data-act="approve-brule" data-id="${r.id}" ${r.proposed_by === me && !b.settings.solo_mode ? new Raw('disabled title="Du föreslog regeln. En kollega måste godkänna den."') : ''}>Godkänn som automatisk</button>` : ''}
          ${r.mode !== 'paused' ? h`<button class="btn ghost" data-act="pause-brule" data-id="${r.id}">Pausa</button>` : ''}</div></td></tr>`)}</tbody></table></div>`
      : h`<div class="card empty">Inga bankregler än. Skapa en när du bokför en avgift eller ränta för hand.</div>`}
  </div>`, `#/k/${clientId}/bank`);

  const tx = (id) => b.transactions.find((t) => t.id === id);
  const reload = () => viewBank(clientId, S.bankFilter, source);
  const decide = async (t, body, msg) => {
    try { await api('POST', `/clients/${clientId}/bank/${t.id}/decide`, { expectedVersion: t.version, ...body }); toast(msg); await refreshMe(); reload(); } catch (e) { fail(e); }
  };

  document.querySelectorAll('input[name=bf]').forEach((r) => (r.onchange = () => viewBank(clientId, r.value, source)));
  document.querySelectorAll('input[name=bsrc]').forEach((r) => (r.onchange = () => viewBank(clientId, S.bankFilter, r.value)));
  $('#bankfile').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const r = await api('POST', `/clients/${clientId}/bank/import`, { filename: f.name, contentBase64: await readB64(f), ...(card ? { cardId: card.id } : {}) });
      const m = r.matched;
      const parts = [`${r.added} nya rader`, r.duplicates ? `${r.duplicates} fanns redan` : '', r.balances ? 'saldot inläst' : '', m.payments ? `${m.payments} betalningar` : '', m.customerPayments ? `${m.customerPayments} inbetalningar på kundfakturor` : '', m.receipts ? `${m.receipts} kopplade till kvitton` : '', m.rules ? `${m.rules} bokförda enligt regel` : '', m.cardPayments ? `${m.cardPayments} ${m.cardPayments === 1 ? 'kortbetalning' : 'kortbetalningar'}` : '', m.questions ? `${m.questions} frågor till kunden` : ''].filter(Boolean);
      toast(`Inläst: ${parts.join(', ')}.${r.skipped.length ? ` ${r.skipped.length} rader gick inte att läsa.` : ''}`);
      await refreshMe();
      reload();
    } catch (err) { fail(err); }
  };
  document.querySelectorAll('[data-act=book]').forEach((el) => (el.onclick = async () => {
    const t = tx(el.dataset.id);
    const out = t.amount_ore < 0;
    const r = await ask({
      title: `Bokför ${money(t.amount_ore)}`, text: `${t.date} · ${t.text}. ${out ? `Kostnaden och eventuell moms bokförs mot ${card ? `kortets konto ${card.account}` : 'banken'}.` : `${card ? `Kortets konto ${card.account}` : 'Banken'} debiteras mot kontot, utan moms.`}`, ok: 'Bokför',
      fields: [
        { name: 'account', label: out ? 'Konto' : 'Motkonto', value: el.dataset.acct || '', required: true, inputmode: 'numeric' },
        ...(out ? [{ name: 'vatRate', label: 'Moms i beloppet', value: String(el.dataset.vat ?? '0'), options: VAT_OPTS }] : []),
        { name: 'rule', label: 'Gör samma sak nästa gång', value: el.dataset.acct ? 'no' : 'yes', options: [['yes', `Föreslå bankregel för "${t.suggested_pattern}"`], ['no', 'Bara den här raden']] },
      ],
    });
    if (!r) return;
    const account = Number(r.account);
    const vatRate = Number(r.vatRate ?? 0);
    await decide(t, { action: 'book', account, vatRate }, 'Bankraden bokförs.');
    if (r.rule === 'yes') {
      try {
        await api('POST', `/clients/${clientId}/bank-rules`, { pattern: t.suggested_pattern, direction: out ? 'out' : 'in', account, vatRate: out ? vatRate : 0 });
        toast(`Bankregeln "${t.suggested_pattern}" är föreslagen.`);
        reload();
      } catch (e) { fail(e); }
    }
  }));
  document.querySelectorAll('[data-act=match-one]').forEach((el) => (el.onclick = () => decide(tx(el.dataset.id), { action: 'match', invoiceId: el.dataset.inv }, 'Kopplad.')));
  document.querySelectorAll('[data-act=lpay-one]').forEach((el) => (el.onclick = () => decide(tx(el.dataset.id), { action: 'ledger_payment', givenNumber: el.dataset.inv }, 'Betalningen registreras på fakturan i Fortnox.')));
  document.querySelectorAll('[data-act=cust-one]').forEach((el) => (el.onclick = () => decide(tx(el.dataset.id), { action: 'customer_payment', invoiceNumber: el.dataset.inv }, `Inbetalningen registreras på faktura ${el.dataset.inv} i Fortnox.`)));
  document.querySelectorAll('[data-act=match]').forEach((el) => (el.onclick = async () => {
    const t = tx(el.dataset.id);
    const cands = await api('GET', `/clients/${clientId}/bank/${t.id}/candidates`);
    if (t.amount_ore > 0) {
      if (!cands.length) { toast(`Ingen obetald kundfaktura på minst ${money(t.amount_ore)}. Kundfakturor kräver behörigheten Kundfaktura i Fortnox.`); return; }
      const r = await ask({
        title: `Koppla inbetalningen ${money(t.amount_ore)}`, text: `${t.date} · ${t.text}. Inbetalningen registreras på fakturan i Fortnox och bokförs mot kundfordringar. Är den mindre än fakturan står resten kvar som obetald.`, ok: 'Registrera',
        fields: [{ name: 'n', label: 'Obetald kundfaktura', value: cands[0].id, options: cands.map((x) => [x.id, `Faktura ${x.invoice_no} · ${x.supplier_name} · ${money(x.total_ore)} kvar · förfaller ${x.invoice_date}`]) }],
      });
      if (r) decide(t, { action: 'customer_payment', invoiceNumber: r.n }, `Inbetalningen registreras på faktura ${r.n} i Fortnox.`);
      return;
    }
    if (!cands.length) { toast(`Ingen bokförd faktura eller kvitto på ${money(-t.amount_ore)} som saknar bankrad, och ingen obetald leverantörsfaktura i Fortnox på minst det beloppet.`); return; }
    const r = await ask({
      title: `Koppla ${money(t.amount_ore)}`, text: `${t.date} · ${t.text}`, ok: 'Koppla',
      fields: [{ name: 'invoiceId', label: 'Underlag eller faktura i Fortnox', value: cands[0].id, options: cands.map((x) => [x.id, x.kind === 'ledger_invoice'
        ? `Faktura i Fortnox ${x.invoice_no} · ${x.supplier_name} · ${money(x.total_ore)} kvar · förfaller ${x.invoice_date}`
        : `${KIND[x.kind]} ${x.kind === 'receipt' ? '' : x.invoice_no + ' '}· ${x.supplier_name} · ${x.invoice_date}`]) }],
    });
    if (r && r.invoiceId.startsWith('fx:')) decide(t, { action: 'ledger_payment', givenNumber: r.invoiceId.slice(3) }, 'Betalningen registreras på fakturan i Fortnox.');
    else if (r) decide(t, { action: 'match', invoiceId: r.invoiceId }, 'Kopplad.');
  }));
  document.querySelectorAll('[data-act=ignore]').forEach((el) => (el.onclick = async () => {
    const t = tx(el.dataset.id);
    const r = await ask({ title: 'Bokförs inte här', text: `${t.date} · ${t.text} · ${money(t.amount_ore)}. Till exempel en överföring som redan är bokförd. Raden sparas med din förklaring.`, ok: 'Spara',
      fields: [{ name: 'note', label: 'Varför', required: true, textarea: true }] });
    if (r) decide(t, { action: 'ignore', note: r.note }, 'Sparad.');
  }));
  $('[data-act=new-brule]').onclick = async () => {
    const r = await ask({ title: 'Ny bankregel', text: 'Rader vars text innehåller mönstret bokförs på kontot. Regeln föreslår först och blir automatisk när den godkänts.', ok: 'Föreslå', fields: [
      { name: 'pattern', label: 'Texten innehåller', required: true, value: '' },
      { name: 'direction', label: 'Riktning', value: 'out', options: [['out', 'Pengar ut'], ['in', 'Pengar in']] },
      { name: 'account', label: 'Konto', required: true, inputmode: 'numeric' },
      { name: 'vatRate', label: 'Moms (bara pengar ut)', value: '0', options: VAT_OPTS }] });
    if (!r) return;
    try {
      await api('POST', `/clients/${clientId}/bank-rules`, { pattern: r.pattern, direction: r.direction, account: Number(r.account), vatRate: r.direction === 'in' ? 0 : Number(r.vatRate) });
      toast('Bankregeln är föreslagen.'); reload();
    } catch (e) { fail(e); }
  };
  document.querySelectorAll('[data-act=approve-brule]').forEach((el) => (el.onclick = async () => {
    try { await api('POST', `/clients/${clientId}/bank-rules/${el.dataset.id}/approve`); toast('Bankregeln är automatisk.'); reload(); } catch (e) { fail(e); }
  }));
  document.querySelectorAll('[data-act=pause-brule]').forEach((el) => (el.onclick = async () => {
    try { await api('POST', `/clients/${clientId}/bank-rules/${el.dataset.id}/pause`); toast('Bankregeln är pausad.'); reload(); } catch (e) { fail(e); }
  }));
}

/* ---------- Bolagets inställningar ---------- */
async function viewSettings(clientId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const [st, mail, cs, ob] = await Promise.all([api('GET', `/clients/${clientId}/settings`), api('GET', `/clients/${clientId}/inbox`), api('GET', `/clients/${clientId}/cards`), api('GET', `/clients/${clientId}/onboarding`).catch(() => null)]);
  const obNext = ob?.steps.find((x) => x.status !== 'done');
  const KINDC = { debit: 'Bankkort', credit: 'Kreditkort' };
  const num = (name, label, v, hint) => h`<label class="f">${label}<input class="in" name="${name}" value="${v}" inputmode="numeric" required>${hint ? h`<span class="small mut">${hint}</span>` : ''}</label>`;
  shell(h`<div class="fadein">
    <div class="top"><div><h1>Inställningar</h1><div class="sub">${c.name} · Varje ändring sparas i loggen med värdet före och efter</div></div></div>
    ${ob ? h`<a class="card krow" style="max-width:640px;margin-bottom:14px;padding:14px 16px" href="#/k/${clientId}/kom-igang"><span class="kt"><b>Kom igång · ${ob.done} av ${ob.steps.length} klara</b><div class="small mut">${obNext ? `Nästa: ${obNext.title}` : 'Bok har allt den behöver.'}</div></span><span class="kr">${obNext ? h`<span class="st review"><i></i>Fortsätt →</span>` : h`<span class="st ok"><i></i>Klart</span>`}</span></a>` : ''}
    <form id="sf" class="stack3" style="max-width:640px">
      <div class="card stack3"><h2 style="margin:0">Kvitton</h2>
        <p class="small mut" style="margin:0">Ett kvitto bokförs som en verifikation: kostnad och ingående moms mot kontot det betalades från.</p>
        <label class="f">Betalt med, om inget annat anges<select class="in" name="receipt_paid_with_default">
          ${Object.entries(PAID).map(([v, l]) => h`<option value="${v}" ${v === st.receipt_paid_with_default ? new Raw('selected') : ''}>${l}</option>`)}</select></label>
        <div class="grid2">
          ${num('company_card_account', 'Konto för företagskortet', st.company_card_account, '1930 om kortet dras från företagskontot')}
          ${num('own_money_account', 'Konto för utlägg', st.own_money_account, 'Skuld till ägaren, ofta 2893')}
        </div>
        <label class="f" style="max-width:200px">Verifikationsserie<input class="in" name="receipt_series" value="${st.receipt_series}" maxlength="2" required></label>
      </div>
      <div class="card stack3"><h2 style="margin:0">Bank</h2>
        <div class="grid2">
          ${num('bank_account', 'Konto för bankkontot', st.bank_account, 'Kontoutdragen gäller det här kontot, oftast 1930')}
          ${num('missing_receipt_days', 'Dagar innan kunden får en fråga', st.missing_receipt_days, 'Om ett kortköp saknar kvitto')}
        </div>
      </div>
      <div class="card stack3"><h2 style="margin:0">Moms</h2>
        <label class="f" style="max-width:320px">Redovisas<select class="in" name="vat_period">
          ${[['month', 'Varje månad'], ['quarter', 'Varje kvartal'], ['year', 'En gång per år']].map(([v, l]) => h`<option value="${v}" ${v === st.vat_period ? new Raw('selected') : ''}>${l}</option>`)}</select>
          <span class="small mut">Som det står hos Skatteverket. Styr perioderna och deadlines under Moms.</span></label>
      </div>
      <div class="card stack3"><h2 style="margin:0">Automatik</h2>
        ${num('auto_limit_kr', 'Högsta belopp som bokförs automatiskt, kr', krShort.format(st.auto_limit_ore / 100), 'Allt över gränsen granskas, oavsett regel')}
        <label class="chkrow"><input type="checkbox" name="write_approval" ${st.write_approval ? new Raw('checked') : ''}>
          <span><b style="font-weight:500">Godkänn varje skrivning till Fortnox</b><br><span class="small mut">Det som Bok bokför av sig själv, till exempel betalningar från banken och regler, väntar i Att göra tills du godkänt det. Är det osäkert om en skrivning redan finns i Fortnox skickas den aldrig igen av sig själv: du kontrollerar först.</span></span></label>
        <label class="chkrow"><input type="checkbox" name="solo_mode" ${st.solo_mode ? new Raw('checked') : ''}>
          <span><b style="font-weight:500">Ensamläge</b><br><span class="small mut">För ett bolag där ägaren sköter bokföringen själv. Du får godkänna din egen regel som automatisk när den har en beloppsgräns och tre underlag från leverantören har bokförts för hand på samma konto. Annars krävs en kollega.</span></span></label>
      </div>
      <div class="acts"><button class="btn pri">Spara</button><span class="small mut" id="sm" role="status"></span></div>
    </form>
    <div class="card stack3" style="max-width:640px;margin-top:16px"><div class="sect" style="margin:0"><h2 style="margin:0">Kort</h2><button class="btn sm" type="button" data-act="newcard">Lägg till kort</button></div>
      <p class="small mut" style="margin:0">Ett kreditkort får eget skuldkonto. Köpen bokförs där, kortets utdrag läses in under Bank, och när fakturan betalas från företagskontot flyttas skulden dit.</p>
      <div class="cards">
        <div class="cardrow"><div class="meta"><b style="font-weight:500">Företagskortet</b><span class="small mut">Bankkort · konto ${cs.bankCard.account}${cs.bankCard.onBank ? ' · dras från företagskontot' : ''}</span></div>
          <div class="acts">${cs.bankCard.is_default ? chip(['Standard', 'ok']) : h`<button class="btn ghost sm" type="button" data-act="bankdefault">Gör till standard</button>`}</div></div>
        ${cs.cards.map((k) => h`<div class="cardrow"><div class="meta"><b style="font-weight:500">${cardName(k)}</b>
            <span class="small mut">${KINDC[k.kind]} · konto ${k.account}${k.payment_pattern ? ` · fakturan heter "${k.payment_pattern}" på företagskontot` : k.kind === 'credit' ? ' · ingen text för fakturan än' : ''} · ${k.receipts} ${k.receipts === 1 ? 'kvitto' : 'kvitton'}${k.open_rows ? `, ${k.open_rows} öppna rader` : ''}</span></div>
          <div class="acts">${!k.active ? chip(['Används inte', 'mut']) : h`${k.is_default ? chip(['Standard', 'ok']) : h`<button class="btn ghost sm" type="button" data-act="carddefault" data-id="${k.id}">Gör till standard</button>`}
            ${k.kind === 'credit' ? h`<button class="btn ghost sm" type="button" data-act="cardpattern" data-id="${k.id}">Fakturatext</button>` : ''}
            <button class="btn ghost sm" type="button" data-act="cardoff" data-id="${k.id}">Sluta använda</button>`}</div></div>`)}
      </div>
      <p class="small mut" style="margin:0">Standardkortet gäller kvitton där inget annat sagts, t.ex. de som kommer via e-post. Kunden kan välja kort i kundappen.</p>
    </div>
    <div class="card stack3" style="max-width:640px;margin-top:16px"><h2 style="margin:0">Underlag via e-post</h2>
      ${mail.address ? h`<p class="small mut" style="margin:0">Leverantörer och kunden kan skicka eller vidarebefordra fakturor och kvitton hit. Bilagor blir underlag, och ett digitalt kvitto i själva mejlet sparas som PDF.</p>
        <div class="mailrow">${addr(mail.address)}<button class="btn ghost" type="button" data-act="newaddr">Byt adress</button></div>
        ${mail.emails.length ? h`<table class="stack mails"><thead><tr><th>Mottaget</th><th>Från</th><th>Ämne</th><th>Blev</th></tr></thead><tbody>${mail.emails.map((e) => h`<tr>
          <td data-l="Mottaget" class="nw">${when(e.received_at)}</td><td data-l="Från">${e.from_addr}</td><td data-l="Ämne">${e.subject || '(inget ämne)'}</td>
          <td data-l="Blev">${e.documents ? chip([e.documents === 1 ? '1 underlag' : `${e.documents} underlag`, 'ok']) : chip(['Inget underlag', 'mut'])}${e.note ? h`<div class="small mut">${e.note}</div>` : ''}</td></tr>`)}</tbody></table>`
          : h`<p class="small mut" style="margin:0">Inga mejl mottagna än.</p>`}`
        : h`<p class="small mut" style="margin:0">E-post är inte påslagen på servern. Sätt <code>INBOUND_EMAIL_DOMAIN</code> och <code>INBOUND_EMAIL_SECRET</code>, se DRIFT.md.</p>`}
    </div></div>`, `#/k/${clientId}/installningar`);
  const cardCall = async (fn, msg) => { try { await fn(); toast(msg); route(); } catch (err) { fail(err); } };
  $('[data-act=newcard]').onclick = async () => {
    const r = await ask({ title: 'Lägg till kort', text: 'Ett bankkort dras direkt från ett bankkonto. Ett kreditkort samlar köpen och betalas med en faktura.', ok: 'Lägg till', fields: [
      { name: 'name', label: 'Namn', value: '', required: true },
      { name: 'last4', label: 'Fyra sista siffrorna (valfritt)', value: '', inputmode: 'numeric' },
      { name: 'kind', label: 'Typ', options: [['credit', 'Kreditkort'], ['debit', 'Bankkort']], value: 'credit' },
      { name: 'account', label: 'Konto', value: '2890', required: true, inputmode: 'numeric' },
      { name: 'pattern', label: 'Text på företagskontot när fakturan betalas (kreditkort), t.ex. EUROCARD', value: '' }] });
    if (!r) return;
    const credit = r.kind === 'credit';
    await cardCall(() => api('POST', `/clients/${clientId}/cards`, {
      name: r.name.trim(), kind: r.kind, account: Number(String(r.account).replace(/\s/g, '')),
      ...(r.last4.trim() ? { last4: r.last4.trim() } : {}), ...(credit && r.pattern.trim() ? { paymentPattern: r.pattern.trim() } : {}),
    }), `${r.name.trim()} är tillagt.`);
  };
  $('[data-act=bankdefault]')?.addEventListener('click', () => cardCall(() => api('POST', `/clients/${clientId}/cards/bank-card-default`), 'Företagskortet är standard.'));
  document.querySelectorAll('[data-act=carddefault]').forEach((el) => (el.onclick = () => cardCall(() => api('PATCH', `/clients/${clientId}/cards/${el.dataset.id}`, { makeDefault: true }), 'Kortet är standard för kvitton.')));
  document.querySelectorAll('[data-act=cardpattern]').forEach((el) => (el.onclick = async () => {
    const k = cs.cards.find((x) => x.id === el.dataset.id);
    const r = await ask({ title: `Fakturatext för ${cardName(k)}`, text: 'Texten som står på företagskontots utdrag när kortfakturan betalas. Raden bokförs då automatiskt som en betalning till kortet.', ok: 'Spara',
      fields: [{ name: 'pattern', label: 'Texten innehåller', value: k.payment_pattern || '' }] });
    if (!r) return;
    await cardCall(() => api('PATCH', `/clients/${clientId}/cards/${k.id}`, { paymentPattern: r.pattern.trim() || null }), 'Sparat.');
  }));
  document.querySelectorAll('[data-act=cardoff]').forEach((el) => (el.onclick = async () => {
    const k = cs.cards.find((x) => x.id === el.dataset.id);
    const ok = await ask({ title: `Sluta använda ${cardName(k)}`, text: 'Kortet går inte att välja för nya kvitton. Det som redan är bokfört på kortet ändras inte, och utdrag som lästs in finns kvar under Bank.', ok: 'Sluta använda', danger: true });
    if (!ok) return;
    await cardCall(() => api('PATCH', `/clients/${clientId}/cards/${k.id}`, { active: false }), 'Kortet används inte längre.');
  }));
  const na = $('[data-act=newaddr]');
  if (na) na.onclick = async () => {
    const ok = await ask({ title: 'Byt adress', text: `Den gamla adressen slutar fungera direkt. Mejl som skickas dit studsar. Byt bara om adressen spridits till fel personer, och ge den nya till leverantörer och ${c.name}.`, ok: 'Byt adress', danger: true });
    if (!ok) return;
    try { await api('POST', `/clients/${clientId}/inbox/new-address`); toast('Adressen är bytt.'); route(); } catch (err) { fail(err); }
  };
  $('#sf').onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const toInt = (k) => Number(String(f.get(k)).replace(/\s/g, ''));
    const body = {
      receipt_paid_with_default: f.get('receipt_paid_with_default'),
      company_card_account: toInt('company_card_account'),
      own_money_account: toInt('own_money_account'),
      receipt_series: String(f.get('receipt_series')).trim().toUpperCase(),
      auto_limit_ore: Math.round(Number(String(f.get('auto_limit_kr')).replace(/\s/g, '').replace(',', '.')) * 100),
      solo_mode: f.get('solo_mode') === 'on',
      write_approval: f.get('write_approval') === 'on',
      bank_account: toInt('bank_account'),
      missing_receipt_days: toInt('missing_receipt_days'),
      vat_period: f.get('vat_period'),
    };
    // Skicka bara det som ändrats, så att loggen visar just det.
    const changed = Object.fromEntries(Object.entries(body).filter(([k, v]) => st[k] !== v));
    if (!Object.keys(changed).length) { $('#sm').textContent = 'Inget att spara.'; return; }
    try {
      await api('PATCH', `/clients/${clientId}/settings`, changed);
      toast('Inställningarna är sparade.');
      route();
    } catch (err) { fail(err); }
  };
}

/* ---------- Kundfakturor ---------- */
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
async function viewReceivables(clientId, fresh = false) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const r = await api('GET', `/clients/${clientId}/customer-invoices${fresh ? '?fresh=1' : ''}`);
  const head = h`<div class="top"><div><h1>Kundfakturor</h1><div class="sub">${c.name} · Från Fortnox${r.available ? ` · läst ${when(r.fetchedAt)}` : ''}</div></div>
    ${r.available ? h`<div class="tools"><button class="btn" data-act="rc-fresh">Läs om</button></div>` : ''}</div>`;
  if (!r.available) {
    shell(h`<div class="fadein">${head}<div class="card stack3"><b>${r.needsScope ? 'Bok behöver behörighet till kundfakturor' : 'Kundfakturor går inte att läsa'}</b>
      <span class="small mut">${r.reason}${r.needsScope ? ' Bocka först i Kundfaktura under behörigheter för integrationen i Fortnox utvecklarportal.' : ''}</span>
      ${r.needsScope ? h`<div><a class="btn pri" href="/oauth/fortnox/start?clientId=${clientId}">Koppla om Fortnox</a></div>` : ''}</div></div>`, `#/k/${clientId}/kundfakturor`);
    return;
  }
  const status = (x) => x.daysOverdue > 0 ? chip([`${plural(x.daysOverdue, 'dag', 'dagar')} sen`, x.daysOverdue > 14 ? 'block' : 'review'])
    : chip([x.dueDate === new Date().toISOString().slice(0, 10) ? 'Förfaller i dag' : 'Ej förfallen', 'mut']);
  shell(h`<div class="fadein">${head}
    <div class="kpis">
      <div class="card kpi"><div class="n">${krShort.format(r.outstandingOre / 100)} kr</div><div class="l">Obetalt</div><div class="c">${plural(r.unpaid.length, 'faktura', 'fakturor')}${r.foreignCount ? `, varav ${r.foreignCount} i utländsk valuta (inte med i summan)` : ''}</div></div>
      <div class="card kpi"><div class="n" style="${r.overdueCount ? 'color:var(--red)' : ''}">${krShort.format(r.overdueOre / 100)} kr</div><div class="l">Förfallet</div><div class="c">${r.overdueCount ? plural(r.overdueCount, 'faktura', 'fakturor') : 'Inget förfallet'}</div></div>
      <div class="card kpi"><div class="n">${krShort.format(r.dueSoonOre / 100)} kr</div><div class="l">Förfaller inom 7 dagar</div><div class="c">väntas in på banken</div></div>
      <div class="card kpi"><div class="n">${r.avgDaysToPay ?? '–'}${r.avgDaysToPay != null ? h` <span class="small mut">dagar</span>` : ''}</div><div class="l">Snitt från faktura till betalt</div><div class="c">senaste halvåret, ${plural(r.recentlyPaid.length, 'betald', 'betalda')} visas nedan</div></div>
    </div>
    ${r.unpaid.length ? h`<div class="card scroll" style="padding:4px 8px"><table class="stack"><thead><tr><th>Faktura</th><th>Kund</th><th>Förfaller</th><th class="num">Kvar att betala</th><th></th></tr></thead>
      <tbody>${r.unpaid.map((x) => h`<tr><td data-l="Faktura">${x.number}<div class="small mut">${x.date}</div></td>
        <td data-l="Kund">${x.customer}${x.usuallyLate != null && x.usuallyLate > 3 ? h`<div class="small mut">brukar betala ${x.usuallyLate} dagar sent</div>` : ''}</td>
        <td data-l="Förfaller" class="nw">${x.dueDate}</td>
        <td data-l="Kvar" class="num">${money(x.balanceOre, x.currency)}${x.balanceOre !== x.totalOre ? h`<div class="small mut">av ${money(x.totalOre, x.currency)}</div>` : ''}</td>
        <td data-l="">${status(x)}</td></tr>`)}</tbody></table></div>`
      : h`<div class="card empty">Alla kundfakturor är betalda.</div>`}
    ${r.slowPayers.length ? h`<div class="card stack3" style="margin-top:16px"><b>Kunder som brukar betala sent</b>
      <ul class="chk">${r.slowPayers.map((p) => h`<li><span class="ic warn">·</span><span>${p.customer}: i snitt ${p.avgDaysLate} dagar efter förfallodagen (${plural(p.paid, 'faktura', 'fakturor')})</span></li>`)}</ul>
      <span class="small mut">Överväg kortare betalningsvillkor eller förskott för dem.</span></div>` : ''}
    ${r.recentlyPaid.length ? h`<details class="card" style="margin-top:16px"><summary><b style="font-weight:500">Nyss betalda</b></summary>
      <table class="stack" style="margin-top:8px"><tbody>${r.recentlyPaid.map((x) => h`<tr><td data-l="Faktura">${x.number}</td><td data-l="Kund">${x.customer}</td><td data-l="Betald" class="nw">${x.paidDate}</td>
        <td data-l="" class="small mut">${x.daysLate > 0 ? `${x.daysLate} dagar sent` : x.daysLate < 0 ? `${-x.daysLate} dagar tidigt` : 'i tid'}</td><td data-l="Belopp" class="num">${money(x.totalOre, x.currency)}</td></tr>`)}</tbody></table></details>` : ''}
    <p class="small mut" style="margin-top:14px">Inbetalningar prickas av i Fortnox. Med bankkopplingen sker det oftast av sig själv via OCR-numret.</p>
  </div>`, `#/k/${clientId}/kundfakturor`);
  const f = $('[data-act=rc-fresh]');
  if (f) f.onclick = () => viewReceivables(clientId, true).catch(fail);
}

/* ---------- Avstämning ---------- */
const ICON = { ok: ['ok', '✓'], info: ['', 'i'], warn: ['warn', '!'], fail: ['fail', '!'] };
async function viewClosing(clientId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const r = await api('GET', `/clients/${clientId}/closing`);
  const here = `#/k/${clientId}/avstamning`;
  const running = r.sync?.status === 'running';
  const syncLine = running ? `Hämtar bokföringen från Fortnox · ${plural(r.sync.progress, 'verifikation', 'verifikationer')} hittills`
    : r.sync?.status === 'failed' ? `Senaste hämtningen misslyckades: ${r.sync.error}`
    : r.lastDone ? `Bokföringen hämtad ${when(r.lastDone)}` : 'Bokföringen är inte hämtad ännu';
  const head = h`<div class="top"><div><h1>Avstämning</h1><div class="sub">${c.name} · ${syncLine}</div></div>
    <div class="tools"><button class="btn${r.year ? '' : ' pri'}" data-act="sync" ${running ? 'disabled' : ''}>${running ? 'Hämtar …' : r.year ? 'Hämta nytt' : 'Hämta bokföringen'}</button></div></div>`;
  if (!r.review) {
    shell(h`<div class="fadein">${head}<div class="card stack3"><b>Bok stämmer av bokföringen som en redovisningskonsult</b>
      <span class="small mut">Bok läser kontoplanen, de ingående balanserna och alla verifikationer för innevarande och föregående räkenskapsår från Fortnox. Inget skrivs. Sedan kontrollerar Bok varje månad att verifikationerna går jämnt ut, att föregående år är avslutat, att momsen är redovisad, att kundfordringarna stämmer och att banken inte är negativ. Första hämtningen tar några minuter, sedan hämtas bara nya verifikationer, av sig själv två gånger om dygnet.</span></div></div>`, here);
  } else {
    const { review: rv, year } = r;
    const k = rv.kpis;
    const issues = rv.checks.filter((x) => x.level === 'fail' || x.level === 'warn').length;
    const ok = rv.checks.filter((x) => x.level === 'ok');
    const sheet = (from, to) => rv.balanceSheet.filter((a) => a.number >= from && a.number <= to);
    // Årets resultat förs till eget kapital först i bokslutet. Går de ingående balanserna inte jämnt ut
    // visas den skillnaden på egen rad, så att den inte tas för en del av resultatet.
    const gap = k.openingGapOre ?? 0;
    const yearResult = rv.balanceSheet.reduce((s, a) => s + a.ore, 0) - gap;
    const extraRows = [
      ...(yearResult ? [{ number: null, name: 'Årets resultat hittills (före bokslut)', ore: -yearResult }] : []),
      ...(gap ? [{ number: null, name: 'Skillnad i ingående balanser, ska rättas', ore: -gap }] : []),
    ];
    const side = (title, rows, sign) => h`<div><div class="small mut" style="margin:4px 0 6px;text-transform:uppercase;letter-spacing:.06em;font-size:11px">${title}</div>
      <table><tbody>${rows.map((a) => h`<tr><td class="nw" style="width:52px">${a.number ?? ''}</td><td>${a.name}</td><td class="num">${wholeKr(sign * a.ore)}</td></tr>`)}
      <tr><td></td><td><b style="font-weight:500">Summa</b></td><td class="num"><b style="font-weight:500">${wholeKr(sign * rows.reduce((s, a) => s + a.ore, 0))}</b></td></tr></tbody></table></div>`;
    shell(h`<div class="fadein">${head}
      <div class="kpis">
        <div class="card kpi"><div class="n">${wholeKr(k.resultBeforeTaxOre)} <small>kr</small></div><div class="l">Resultat före skatt</div><div class="c">${longDate(year.from)} – ${longDate(rv.asOf)}, omsättning ${wholeKr(k.revenueOre)} kr</div></div>
        <div class="card kpi"><div class="n">${wholeKr(k.estimatedTaxOre)} <small>kr</small></div><div class="l">Bolagsskatt om året slutade i dag</div><div class="c">20,6 % av resultatet, före bokslutsdispositioner</div></div>
        <div class="card kpi"><div class="n" style="${k.bankOre < 0 ? 'color:var(--red)' : ''}">${wholeKr(k.bankOre)} <small>kr</small></div><div class="l">Bank enligt bokföringen</div><div class="c">konto ${r.bankAccount}, jämför med saldot i banken</div></div>
        <div class="card kpi"><div class="n">${wholeKr(Math.abs(k.vatOre))} <small>kr</small></div><div class="l">${k.vatOre > 0 ? 'Moms att få tillbaka' : 'Moms att betala'}</div><div class="c">${k.vatOpeningOre ? `varav ${wholeKr(Math.abs(k.vatOpeningOre))} kr från ingående balans` : '2610–2650, redovisad och oredovisad'}</div></div>
      </div>
      <div class="card stack3"><b>${issues ? plural(issues, 'sak behöver din blick', 'saker behöver din blick') : 'Bokföringen ser ren ut'}</b>
        <ul class="chk">${rv.checks.filter((x) => x.level !== 'ok').map((x) => h`<li><span class="ic ${ICON[x.level][0]}">${ICON[x.level][1]}</span><span>${x.title}${x.detail ? h`<div class="small mut">${x.detail}</div>` : ''}</span></li>`)}</ul>
        ${ok.length ? h`<details class="small mut"><summary>${plural(ok.length, 'kontroll godkänd', 'kontroller godkända')}</summary><ul class="chk" style="margin-top:6px">${ok.map((x) => h`<li><span class="ic ok">✓</span><span>${x.title}</span></li>`)}</ul></details>` : ''}
      </div>
      <div class="card" style="margin-top:16px"><b>Balansräkning ${longDate(rv.asOf)}</b><div class="small mut" style="margin-bottom:8px">${plural(year.vouchers, 'verifikation', 'verifikationer')} i räkenskapsåret ${year.from} – ${year.to}. Årets resultat förs till eget kapital i bokslutet.</div>
        <div class="bsheet">${side('Tillgångar', sheet(1000, 1999), 1)}${side('Eget kapital och skulder', [...sheet(2000, 2999), ...extraRows], -1)}</div></div>
      <p class="small mut" style="margin-top:14px">Avstämningen görs på Boks kopia av bokföringen i Fortnox. Rättelser görs i Fortnox, och syns här efter nästa hämtning.</p>
    </div>`, here);
  }
  const b = $('[data-act=sync]');
  if (b) b.onclick = async () => {
    b.disabled = true;
    try { await api('POST', `/clients/${clientId}/ledger/sync`); } catch (e) { if (!/hämtas redan/.test(e.message)) return fail(e); }
    await viewClosing(clientId);
  };
  if (running) setTimeout(() => { if (location.hash === here) viewClosing(clientId).catch(fail); }, 2500);
}

/** Bankens saldo mot bankkontot i bokföringen, med det som förklarar skillnaden. */
function balanceCard(x) {
  const diff = x.differenceOre;
  const ok = diff === 0;
  const rest = x.unexplainedOre ?? 0;
  return h`<div class="card stack3" style="margin-bottom:16px"><div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px">
      <b>${ok ? h`<span class="ic ok" style="margin-right:6px">✓</span>Saldot stämmer med bokföringen` : diff == null ? 'Saldot kan inte jämföras än' : rest ? 'Saldot stämmer inte med bokföringen' : 'Skillnaden förklaras av bankrader som inte är bokförda'}</b>
      <span class="small mut">enligt kontoutdraget ${longDate(x.date)}</span></div>
    <table><tbody>
      <tr><td>Saldo i banken</td><td class="num">${money(x.bankOre)}</td></tr>
      <tr><td>Konto ${x.account} i bokföringen</td><td class="num">${x.ledgerOre == null ? 'hämta bokföringen under Avstämning' : money(x.ledgerOre)}</td></tr>
      ${!ok && diff != null ? h`
        ${x.unbooked.count ? h`<tr><td class="mut">${plural(x.unbooked.count, 'bankrad', 'bankrader')} till och med ${x.date} som inte är bokförda</td><td class="num mut">${money(x.unbooked.ore)}</td></tr>` : ''}
        ${x.notInCopy.count ? h`<tr><td class="mut">${plural(x.notInCopy.count, 'bokning', 'bokningar')} som syns i kopian efter nästa hämtning</td><td class="num mut">${money(x.notInCopy.ore)}</td></tr>` : ''}
        <tr class="tot"><td>${rest ? 'Skillnad som inte förklaras' : 'Kvar att förklara'}</td><td class="num" style="${rest ? 'color:var(--red)' : ''}">${money(rest)}</td></tr>` : ''}
    </tbody></table>
    ${rest && diff != null ? h`<span class="small mut">Leta efter en bokning på ${x.account} som inte finns i banken, till exempel en betalning bokförd två gånger, eller en bankrad markerad Bokförs inte som saknas i bokföringen.</span>` : ''}</div>`;
}

/* ---------- Översikt ---------- */
const AREA = { moms: 'Moms', lon: 'Lön', skattekonto: 'Skattekonto', bank: 'Bank', avstamning: 'Avstämning', kundfakturor: 'Kundfakturor', bokslut: 'Bokslut' };
const daysTo = (d) => Math.round((Date.parse(d) - Date.parse(new Date().toISOString().slice(0, 10))) / 86_400_000);

async function viewOverview(clientId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const [r, cal] = await Promise.all([api('GET', `/clients/${clientId}/overview`), api('GET', `/clients/${clientId}/calendar`).catch(() => null)]);
  const here = `#/k/${clientId}/oversikt`;
  const month = new Date(r.today).toLocaleDateString('sv-SE', { month: 'long', year: 'numeric' });
  const act = r.tasks.filter((t) => t.level !== 'info');
  const info = r.tasks.filter((t) => t.level === 'info');
  const dueText = (t) => {
    if (!t.due) return '';
    const n = daysTo(t.due);
    return n < 0 ? `${plural(-n, 'dag', 'dagar')} sen` : n === 0 ? 'i dag' : n === 1 ? 'i morgon' : n <= 31 ? `om ${n} dagar` : longDate(t.due);
  };
  const row = (t) => h`<a class="ovrow" href="${t.href}">
      <span class="ic ${t.level === 'fail' ? 'fail' : t.level === 'info' ? '' : 'warn'}">${t.level === 'info' ? 'i' : '!'}</span>
      <span class="ovmain"><b>${t.title}</b>${t.detail ? h`<span class="small mut">${t.detail}</span>` : ''}</span>
      <span class="ovarea small mut">${AREA[t.area]}</span>
      <span class="ovdue small ${t.due && daysTo(t.due) < 0 ? 'late' : ''}">${t.due ? h`${longDate(t.due)}<br><span class="mut">${dueText(t)}</span>` : ''}</span></a>`;
  const sub = r.counts.fail ? `${plural(r.counts.fail, 'sak är sen eller fel', 'saker är sena eller fel')}, ${plural(r.counts.todo, 'sak att göra', 'saker att göra')}`
    : r.counts.todo ? plural(r.counts.todo, 'sak att göra', 'saker att göra') : 'Inget att göra just nu';
  shell(h`<div class="fadein">
    <div class="top"><div><h1>${c.name}</h1><div class="sub">Översikt för ${month} · ${sub}</div></div></div>
    ${r.next ? h`<div class="card stack3" style="margin-bottom:16px"><span class="small mut" style="text-transform:uppercase;letter-spacing:.06em;font-size:11px">Nästa tidsgräns</span>
      <div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px"><b style="font-size:20px;letter-spacing:-.01em">${r.next.title}</b><span class="nw">${longDate(r.next.due)} · ${dueText(r.next)}</span></div>
      ${r.next.detail ? h`<span class="small mut">${r.next.detail}</span>` : ''}</div>` : ''}
    ${act.length ? h`<div class="card ovlist">${act.map(row)}</div>` : h`<div class="card empty">Inget att göra. Moms, lön, skattekonto, bank och bokslut är i fas.</div>`}
    ${info.length ? h`<div class="sect"><h2>Bra att veta</h2></div><div class="card ovlist">${info.map(row)}</div>` : ''}
    ${cal ? h`<div class="card stack3" style="margin-top:16px" id="calcard"><div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">
      <div><b>Påminnelser i din kalender</b><div class="small mut">${cal.active
        ? `Prenumeration skapad ${when(cal.createdAt)}${cal.lastFetchedAt ? `, senast hämtad av kalendern ${when(cal.lastFetchedAt)}` : ', inte hämtad av någon kalender än'}.`
        : 'Moms, skattekontot, arbetsgivardeklaration, årsstämma och deklaration hamnar i telefonens kalender, med påminnelse några dagar före. Kalendern uppdateras själv.'}</div></div>
      <div class="tools"><button class="btn ${cal.active ? '' : 'pri'}" id="calnew">${cal.active ? 'Ny länk' : 'Lägg till i kalendern'}</button>${cal.active ? h`<button class="btn" id="calstop">Stäng av</button>` : ''}</div></div>
      <div id="calurl"></div></div>` : ''}
    <p class="small mut" style="margin-top:14px">Tidsgränserna räknas ur bokföringen och bolagets inställningar. Kontrollera dem mot Skatteverket och Bolagsverket.</p>
  </div>`, here);
  if ($('#calnew')) $('#calnew').onclick = async () => {
    if (cal.active && !(await ask({ title: 'Ny kalenderlänk', text: 'Den gamla länken slutar fungera. Kalendrar som prenumererar på den behöver den nya länken.', ok: 'Skapa ny länk' }))) return;
    try {
      const x = await api('POST', `/clients/${clientId}/calendar`);
      $('#calurl').innerHTML = String(h`<div class="stack3" style="border-top:1px solid var(--ln);padding-top:12px">
        <div><a class="btn pri" href="${x.webcal}">Öppna i kalendern</a></div>
        <span class="small mut">På iPhone och Mac öppnas Kalender direkt. I Google Kalender: Andra kalendrar → Från webbadress, och klistra in länken. Google visar inte påminnelserna från en prenumeration, så lägg till en avisering på kalendern där.</span>
        <div style="display:flex;gap:8px"><input class="in" id="calinput" readonly value="${x.url}" style="flex:1"><button class="btn" id="calcopy">Kopiera</button></div>
        <span class="small mut">Länken visas bara nu. Den ger läsrätt till tidsgränserna och beloppen i dem, så dela den inte.</span></div>`);
      $('#calnew').hidden = true;
      $('#calcopy').onclick = async () => { await navigator.clipboard.writeText(x.url).catch(() => $('#calinput').select()); toast('Länken är kopierad.'); };
    } catch (e) { fail(e); }
  };
  if ($('#calstop')) $('#calstop').onclick = async () => {
    if (!(await ask({ title: 'Stäng av kalendern', text: 'Länken slutar fungera, och kalendern slutar uppdateras.', ok: 'Stäng av', danger: true }))) return;
    try { await api('DELETE', `/clients/${clientId}/calendar`); toast('Kalenderlänken är avstängd.'); route(); } catch (e) { fail(e); }
  };
}

/* ---------- K10 ---------- */
async function viewK10(clientId, yearParam) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const r = await api('GET', `/clients/${clientId}/k10${yearParam ? `?year=${yearParam}` : ''}`);
  const here = `#/k/${clientId}/k10`;
  const y = r.year;
  const kr0 = (o) => `${wholeKr(o)} kr`;
  const years = [y - 1, y, y + 1].filter((x) => x >= 2026 && x <= new Date().getFullYear());
  const head = h`<div class="top"><div><h1>K10 för ${y}</h1><div class="sub">${c.name} · Kvalificerade andelar i fåmansföretag · lämnas med din deklaration senast ${r.due ? longDate(r.due) : `maj ${y + 1}`}</div></div>
    <div class="tools noprint">${years.filter((x) => x !== y).map((x) => h`<a class="btn" href="#/k/${clientId}/k10/${x}">K10 för ${x}</a>`)}${r.available ? h`<button class="btn" data-act="div">Ändra utdelningen</button><button class="btn pri" data-act="print">Skriv ut</button>` : ''}</div></div>`;
  if (!r.available) {
    shell(h`<div class="fadein">${head}<div class="card empty">${r.reason}</div></div>`, here);
    return;
  }
  const k = r.k10;
  const L = k.limit;
  const row = (label, note, ore, strong) => h`<tr><td>${strong ? h`<b>${label}</b>` : label}${note ? h`<div class="small mut">${note}</div>` : ''}</td><td class="num nw">${strong ? h`<b>${kr0(ore)}</b>` : kr0(ore)}</td></tr>`;
  const pct = String(r.inputs.ownershipPct).replace('.', ',');
  shell(h`<div class="fadein">${head}
    <div class="kpis">
      <div class="card kpi"><div class="n">${wholeKr(L.totalOre)} <small>kr</small></div><div class="l">Gränsbelopp ${y}</div><div class="c">utdelning upp till det beskattas med 20 %</div></div>
      <div class="card kpi"><div class="n">${wholeKr(k.dividendOre)} <small>kr</small></div><div class="l">Din utdelning ${y}</div><div class="c">${r.dividend.manual ? `angiven av ${r.dividend.updatedBy}` : 'utbetald enligt bokföringen (2898)'}</div></div>
      <div class="card kpi"><div class="n">${wholeKr(k.taxWithinLimitOre + k.taxAsWorkApproxOre)} <small>kr</small></div><div class="l">Skatt på utdelningen</div><div class="c">${k.asWorkOre ? 'ungefär, en del beskattas som lön' : '20 % av utdelningen'}</div></div>
      <div class="card kpi"><div class="n">${wholeKr(k.savedNextOre)} <small>kr</small></div><div class="l">Sparat till ${y + 1}</div><div class="c">för in det på nästa års K10</div></div>
    </div>
    <div class="ye">
      <div class="card doc">
        <b>Gränsbelopp för ${y}</b>
        <table style="margin-top:8px"><tbody>
          ${row('Grundbelopp', `4 inkomstbasbelopp (${kr0(L.ibbOre)} för ${y - 1})${r.inputs.ownershipPct < 100 ? `, ${pct} % av det` : ''}`, L.baseOre)}
          ${row('Lönebaserat utrymme', `Löner i bolaget ${r.basis.salaryYear ? `${r.basis.salaryYear.from}–${r.basis.salaryYear.to}` : y - 1}: ${kr0(r.basis.salariesOre)}${r.inputs.ownershipPct < 100 ? `, din andel ${pct} %` : ''}. Hälften av det som överstiger ${kr0(L.wageThresholdOre)}, högst 50 gånger din egen lön (${kr0(r.basis.ownSalaryOre)}).`, L.wageOre)}
          ${row('Sparat utdelningsutrymme från ' + (y - 1), 'Från förra årets K10. Räknas inte längre upp.', L.savedOre)}
          ${L.interestOre ? row('Räntebaserat utrymme', 'Angivet för hand, för omkostnadsbelopp över 100 000 kr.', L.interestOre) : ''}
          ${row('Gränsbelopp', '', L.totalOre, true)}
        </tbody></table>
        <b style="display:block;margin-top:18px">Utdelning under ${y}</b>
        <table style="margin-top:8px"><tbody>
          ${row('Erhållen utdelning', r.dividend.manual ? 'Angiven för hand.' : r.dividend.companyPaidOre != null && r.inputs.ownershipPct < 100 ? `Bolaget betalade ut ${kr0(r.dividend.companyPaidOre)}, din andel ${pct} %.` : 'Utbetald från 2898 enligt bokföringen.', k.dividendOre)}
          ${row('Inom gränsbeloppet', 'Beskattas med 20 % i inkomst av kapital.', k.withinLimitOre)}
          ${k.asWorkOre ? row('Över gränsbeloppet, som inkomst av tjänst', 'Upp till 90 inkomstbasbelopp. Beskattas som lön, utan arbetsgivaravgifter.', k.asWorkOre) : ''}
          ${k.asCapitalHighOre ? row('Över 90 inkomstbasbelopp', 'Beskattas med 30 % i inkomst av kapital.', k.asCapitalHighOre) : ''}
          ${row(`Sparat utdelningsutrymme till ${y + 1}`, 'Gränsbeloppet minus utdelningen.', k.savedNextOre, true)}
        </tbody></table>
        <p class="small mut" style="margin-top:14px">Uträknat av Bok enligt 3:12-reglerna från 2026. För in beloppen på K10 i Skatteverkets e-tjänst; rutnumren finns på årets blankett. Försäljning av andelar ingår inte.</p>
      </div>
      <aside class="stack3 noprint">
        ${r.warnings.length ? h`<div class="card stack3"><b>Att kontrollera</b><ul class="chk">${r.warnings.map((w) => h`<li><span class="ic warn">!</span><span class="small">${w}</span></li>`)}</ul></div>` : h`<div class="card"><b>Klar att föra in</b><div class="small mut">Lämna K10 med din inkomstdeklaration i Skatteverkets e-tjänst.</div></div>`}
        <div class="card stack3"><b>Uppgifterna</b><span class="small mut">Ägarandel ${pct} %, sparat utrymme ${kr0(r.inputs.savedOre)} och räntebaserat utrymme hämtas från Lön eller utdelning.</span>
          <div><a class="btn sm" href="#/k/${clientId}/lon-utdelning">Ändra uppgifterna</a></div></div>
      </aside>
    </div></div>`, here);
  $('[data-act=print]').onclick = () => window.print();
  $('[data-act=div]').onclick = async () => {
    const v = await ask({ title: `Din utdelning ${y}`, text: 'Lämna tomt för att läsa den ur bokföringen (utbetalt från 2898 under året, gånger din ägarandel).', ok: 'Spara',
      fields: [{ name: 'd', label: 'Utdelning till dig, kr', value: r.dividend.manual ? String(wholeKr(k.dividendOre)).replace(/\s/g, '') : '', inputmode: 'numeric' }] });
    if (!v) return;
    try {
      const d = v.d.trim() === '' ? null : parseKr(v.d);
      if (d != null && (!Number.isFinite(d) || d < 0)) { toast('Ange ett belopp i kronor.'); return; }
      await api('PUT', `/clients/${clientId}/k10/${y}`, { dividendOre: d });
      toast('Sparat.');
      route();
    } catch (e) { fail(e); }
  };
}

/* ---------- Skattekonto ---------- */
async function viewTaxAccount(clientId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const r = await api('GET', `/clients/${clientId}/tax-account`);
  const here = `#/k/${clientId}/skattekonto`;
  const sv = r.skatteverket;
  const head = h`<div class="top"><div><h1>Skattekonto</h1><div class="sub">${c.name} · ${r.lastImport ? `Senast inläst ${when(r.lastImport.at)} av ${r.lastImport.by}` : 'Inget inläst från Skatteverket ännu'}${r.syncing ? ' · Hämtar bokföringen från Fortnox …' : ''}</div></div>
    <div class="tools"><button class="btn${sv ? '' : ' pri'}" data-act="import">Klistra in från Skatteverket</button></div></div>`;
  const diffOk = r.differenceOre === 0;
  // Det som återstår när raderna som saknas är bokförda. Annat än noll: äldre rader eller fel i 1630.
  const unexplained = r.differenceOre == null ? null : r.differenceOre - r.missingSumOre;
  const kpis = h`<div class="kpis">
    <div class="card kpi"><div class="n">${sv ? wholeKr(sv.balanceOre) : '–'} <small>kr</small></div><div class="l">Saldo hos Skatteverket</div><div class="c">${sv ? `enligt skattekontot ${longDate(sv.date)}` : 'klistra in transaktionerna för att se det'}</div></div>
    <div class="card kpi"><div class="n">${wholeKr(sv ? r.ledger.atSkvDateOre : r.ledger.balanceOre)} <small>kr</small></div><div class="l">Konto 1630 i bokföringen</div><div class="c">${sv ? `samma dag, ${longDate(sv.date)}` : 'i dag'}${sv && r.ledger.balanceOre !== r.ledger.atSkvDateOre ? `, ${wholeKr(r.ledger.balanceOre)} kr i dag` : ''}</div></div>
    <div class="card kpi"><div class="n" style="${r.differenceOre ? 'color:var(--amb)' : ''}">${r.differenceOre == null ? '–' : wholeKr(r.differenceOre)} <small>kr</small></div><div class="l">Skillnad</div><div class="c">${r.differenceOre == null ? 'räknas när saldot är inläst' : diffOk ? 'skattekontot stämmer med bokföringen' : unexplained === 0 ? `förklaras av ${plural(r.missing.length, 'rad', 'rader')} som saknas i bokföringen` : `${wholeKr(unexplained)} kr förklaras inte av inlästa rader. Klistra in hela året, eller se över 1630 i Fortnox.`}</div></div>
    <div class="card kpi"><div class="n" style="${r.shortfallOre ? 'color:var(--red)' : ''}">${wholeKr(r.shortfallOre)} <small>kr</small></div><div class="l">Att betala in</div><div class="c">${r.shortfallOre ? `senast ${longDate(r.payBy)}, för det som dras de närmaste 45 dagarna` : r.upcoming.length ? 'saldot räcker till det som dras härnäst' : 'inget känt som dras härnäst'}</div></div>
  </div>`;
  const missing = r.missing.length ? h`<div class="card stack3"><div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px"><b>${plural(r.missing.length, 'rad saknas', 'rader saknas')} i bokföringen</b><span class="small mut">${wholeKr(r.missingSumOre)} kr sammanlagt</span></div>
      <span class="small mut">Jag har konterat dem nedan. Bok skapar en verifikation per rad i Fortnox, mot konto 1630.</span>
      <table><thead><tr><th style="width:28px"></th><th>Datum</th><th>Text hos Skatteverket</th><th>Konto</th><th class="num">Belopp</th><th></th></tr></thead><tbody>
      ${r.missing.map((x) => h`<tr><td>${x.suggestion ? h`<input type="checkbox" data-pick="${x.id}" checked>` : ''}</td><td class="nw">${x.date}</td><td>${x.text}</td>
        <td>${x.suggestion ? h`${x.suggestion.account} <span class="small mut">${x.suggestion.label}</span>` : h`<span class="small" style="color:var(--amb)">Ingen kontering, bokför för hand</span>`}</td>
        <td class="num">${wholeKr(x.amountOre)}</td><td class="num"><button class="btn sm" data-ign="${x.id}">Ignorera</button></td></tr>`)}</tbody></table>
      <div class="acts"><button class="btn pri" data-act="book">Bokför valda i Fortnox</button><span class="small mut">Positivt belopp ökar skattekontot (1630 debet).</span></div></div>`
    : sv ? h`<div class="card stack3"><b>Varje rad hos Skatteverket finns i bokföringen</b><span class="small mut">${[r.matchedCount ? `${plural(r.matchedCount, 'rad matchad', 'rader matchade')} mot 1630 på belopp och datum` : '', r.done.length ? `${plural(r.done.length, 'rad', 'rader')} bokförda eller ignorerade här` : ''].filter(Boolean).join(', ')}.</span></div>` : '';
  const up = h`<div class="card stack3"><b>Det här dras från skattekontot härnäst</b>
    ${r.upcoming.length ? h`<table><tbody>${r.upcoming.map((u) => h`<tr><td class="nw" style="width:110px">${longDate(u.due)}</td><td>${u.what}<div class="small mut">${u.note ?? ''}</div></td><td class="num">${wholeKr(u.ore)} kr</td></tr>`)}</tbody></table>
      <span class="small mut">${r.shortfallOre ? `Saldot räcker inte. Betala in ${wholeKr(r.shortfallOre)} kr senast ${longDate(r.payBy)}, till Skatteverkets bankgiro 5050-1055 med bolagets OCR.` : 'Saldot på skattekontot räcker.'} Beräknat ur bokföringen, inte ur Skatteverkets besked.</span>`
      : h`<span class="small mut">Inget i bokföringen tyder på moms, löneskatter eller preliminärskatt som ska dras de närmaste veckorna.</span>`}</div>`;
  const pr = r.prelim;
  const prelim = pr ? h`<div class="card stack3"><b>Preliminärskatt ${pr.yearId} mot bolagsskatten</b>
    <table><tbody><tr><td>Debiterad preliminärskatt hittills (2518)</td><td class="num">${wholeKr(pr.paidOre)} kr</td></tr>
      <tr><td>Beräknad bolagsskatt för året${pr.monthsElapsed < 11 ? h` <span class="small mut">(uppräknad från ${plural(pr.monthsElapsed, 'månad', 'månader')})</span>` : ''}</td><td class="num">${wholeKr(pr.estimatedTaxOre)} kr</td></tr>
      <tr class="tot"><td>${pr.diffOre > 0 ? 'Troligen för lite' : 'Troligen tillräckligt'}</td><td class="num">${wholeKr(Math.abs(pr.diffOre))} kr</td></tr></tbody></table>
    <span class="small mut">${pr.diffOre > 5_000_000 ? 'Gör en fyllnadsinbetalning i god tid före deklarationen, eller ändra preliminärskatten hos Skatteverket, så slipper bolaget kostnadsränta.' : pr.diffOre > 0 ? 'Mellanskillnaden är liten. En fyllnadsinbetalning före deklarationen minskar kostnadsräntan.' : 'Betalar bolaget mycket mer än skatten kan du sänka preliminärskatten hos Skatteverket.'} Bolagsskatten kommer från bokslutsförslaget.</span></div>` : '';
  const done = r.done.length ? h`<details class="card small"><summary>${plural(r.done.length, 'avgjord rad', 'avgjorda rader')}</summary><table style="margin-top:8px"><tbody>${r.done.map((d) => h`<tr><td class="nw">${d.date}</td><td>${d.text}</td><td class="num">${wholeKr(d.amountOre)}</td><td class="mut">${d.status === 'booked' ? `Bokförd ${d.voucherRef ?? ''}` : 'Ignorerad'} · ${d.decidedBy ?? ''}</td></tr>`)}</tbody></table></details>` : '';
  const intro = !sv ? h`<div class="card stack3"><b>Stäm av skattekontot mot bokföringen</b>
    <span class="small mut">Skatteverket har inget öppet API för skattekontot. Logga in på skatteverket.se, öppna Skattekonto för bolaget, markera transaktionerna och kopiera. Klistra sedan in dem här. Bok jämför med konto 1630, konterar det som saknas och visar vad som dras härnäst.</span></div>` : '';
  shell(h`<div class="fadein">${head}${!r.hasCopy ? h`<div class="card small mut">Bokföringen är inte hämtad. Hämta den under <a href="#/k/${clientId}/avstamning">Avstämning</a> först.</div>` : ''}${kpis}${intro}${missing}
    <div class="ye" style="display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-top:16px">${up}${prelim}</div>${done}</div>`, here);

  $('[data-act=import]').onclick = async () => {
    const a = await ask({ title: 'Klistra in från skattekontot', text: 'Markera tabellen med transaktioner i Skatteverkets e-tjänst, kopiera och klistra in. Datum, text, belopp och saldo läses. Rader som redan finns läses inte in igen.',
      fields: [{ name: 'text', label: 'Transaktioner', textarea: true, required: true }], ok: 'Läs' });
    if (!a) return;
    try {
      const p = await api('POST', `/clients/${clientId}/tax-account/import`, { text: a.text, dryRun: true });
      const ok = await ask({ title: `${plural(p.rows, 'rad', 'rader')} hittade`, ok: 'Läs in',
        text: `${p.from} – ${p.to}, sammanlagt ${wholeKr(p.sumOre)} kr.${p.balanceOre != null ? ` Saldo ${wholeKr(p.balanceOre)} kr den ${longDate(p.balanceDate)}.` : ' Inget saldo hittades, så avstämningen mot 1630 görs inte.'}${p.skipped ? ` ${plural(p.skipped, 'rad', 'rader')} utan datum hoppades över.` : ''}` });
      if (!ok) return;
      const res = await api('POST', `/clients/${clientId}/tax-account/import`, { text: a.text });
      toast(res.added ? `${plural(res.added, 'ny rad', 'nya rader')} inlästa` : 'Inga nya rader, allt fanns redan');
      await viewTaxAccount(clientId);
    } catch (e) { fail(e); }
  };
  const bk = $('[data-act=book]');
  if (bk) bk.onclick = async () => {
    const ids = [...document.querySelectorAll('[data-pick]')].filter((x) => x.checked).map((x) => x.dataset.pick);
    if (!ids.length) return toast('Välj minst en rad');
    bk.disabled = true;
    try {
      const res = await api('POST', `/clients/${clientId}/tax-account/book`, { ids });
      const errs = res.results.filter((x) => x.error);
      toast(`${plural(res.booked, 'verifikation', 'verifikationer')} skapade i Fortnox${errs.length ? `, ${errs.length} misslyckades: ${errs[0].error}` : ''}`);
      await viewTaxAccount(clientId);
    } catch (e) { bk.disabled = false; fail(e); }
  };
  document.querySelectorAll('[data-ign]').forEach((b) => { b.onclick = async () => {
    try { await api('POST', `/clients/${clientId}/tax-account/${b.dataset.ign}/ignore`); await viewTaxAccount(clientId); } catch (e) { fail(e); }
  }; });
  if (r.syncing) setTimeout(() => { if (location.hash === here && !$('#dlg.on')) viewTaxAccount(clientId).catch(fail); }, 2500);
}

/* ---------- Lön ---------- */
const MONTHS = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december'];
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
const monthName = (p) => `${MONTHS[Number(p.slice(5, 7)) - 1]} ${p.slice(0, 4)}`;

async function viewPayroll(clientId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const r = await api('GET', `/clients/${clientId}/payroll`);
  const here = `#/k/${clientId}/lon`;
  const nextAgi = r.agiDue.at(-1);
  const head = h`<div class="top"><div><h1>Lön</h1><div class="sub">${c.name} · ${nextAgi ? `Arbetsgivardeklarationen för ${monthName(nextAgi.period)} ska lämnas senast ${longDate(nextAgi.due)}` : r.runs.length ? 'Alla arbetsgivardeklarationer är lämnade' : 'Ingen lön bokförd ännu'}</div></div>
    <div class="tools"><button class="btn" data-act="emp">Lägg till anställd</button></div></div>`;
  const current = r.runs.find((x) => x.period === r.period);
  const taxText = (e) => (e.taxOre != null ? `${wholeKr(e.taxOre)} kr enligt skattetabell, annars ${String(e.taxPct).replace('.', ',')} %` : `${String(e.taxPct).replace('.', ',')} %`);
  const emps = h`<div class="card stack3"><b>Anställda</b>
    ${r.employees.length ? h`<table><thead><tr><th>Namn</th><th>Personnummer</th><th class="num">Månadslön</th><th>Skatteavdrag</th><th>Arbetsgivaravgift</th><th></th></tr></thead><tbody>
      ${r.employees.map((e) => h`<tr style="${e.active ? '' : 'opacity:.5'}"><td>${e.name}${e.isOwner ? h` <span class="small mut">företagsledare</span>` : ''}${e.active ? '' : h` <span class="small mut">slutat</span>`}</td><td class="nw">${e.pnr}</td><td class="num">${wholeKr(e.monthlySalaryOre)}</td>
        <td class="small">${taxText(e)}</td><td class="small">${e.fee.label}${e.fee.warning ? h`<div style="color:var(--amb)">${e.fee.warning}</div>` : ''}</td><td class="num"><button class="btn sm" data-edit="${e.id}">Ändra</button></td></tr>`)}</tbody></table>`
      : h`<span class="small mut">Lägg till dig själv som företagsledare, med månadslön och skatteavdrag. Skatteavdraget hittar du i Skatteverkets skattetabell för din kommun, eller som procent om du har jämkning eller sidoinkomst (30 %).</span>`}</div>`;
  let run = '';
  if (r.draft?.length) {
    run = h`<div class="card stack3"><div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px"><b>Lön för ${monthName(r.period)}</b>
        <label class="small mut nw">Utbetalning <input class="in" type="date" id="paydate" value="${r.defaultPayDate}" style="width:150px;display:inline-block;margin-left:6px"></label></div>
      <span class="small mut">Jag har fyllt i månadslönen och skatteavdraget. Ändra beloppen om den här månaden är annorlunda.</span>
      <table><thead><tr><th>Namn</th><th class="num">Bruttolön</th><th class="num">Skatteavdrag</th><th class="num">Netto till banken</th><th class="num">Arbetsgivaravgift</th></tr></thead><tbody>
      ${r.draft.map((l) => h`<tr data-line="${l.employeeId}" data-rate="${l.feeRate}"><td>${l.name}</td>
        <td class="num"><input class="in num" data-g value="${wholeKr(l.grossOre)}" inputmode="numeric" style="width:110px;text-align:right"></td>
        <td class="num"><input class="in num" data-t value="${wholeKr(l.taxOre)}" inputmode="numeric" style="width:110px;text-align:right"></td>
        <td class="num" data-net>${wholeKr(l.netOre)}</td><td class="num" data-fee>${wholeKr(l.feeOre)}</td></tr>`)}
      <tr class="tot"><td>Summa</td><td class="num" id="sg"></td><td class="num" id="st"></td><td class="num" id="sn"></td><td class="num" id="sf"></td></tr></tbody></table>
      <div class="acts"><button class="btn pri" data-act="run">Bokför lönen i Fortnox</button><span class="small mut" id="runnote"></span></div></div>`;
  } else if (!current && !r.employees.some((e) => e.active && e.monthlySalaryOre > 0)) {
    run = r.employees.length ? h`<div class="card small mut">Ingen anställd har en månadslön. Ange en under <b>Ändra</b> för att köra lönen.</div>` : '';
  }
  const runCard = (x) => {
    const a = x.agi;
    const st = x.status === 'done' ? h`<span class="small mut">Bokförd ${x.voucherRef} · ${x.by}</span>`
      : x.status === 'failed' ? h`<span class="small" style="color:var(--red)">Misslyckades: ${x.error}</span>` : h`<span class="small mut">Bokförs …</span>`;
    return h`<div class="card stack3"><div style="display:flex;justify-content:space-between;align-items:baseline;gap:12px"><b>${cap(monthName(x.period))} · utbetald ${longDate(x.payDate)}</b>${st}</div>
      <table><thead><tr><th>Namn</th><th>Personnummer (ruta 215)</th><th class="num">Bruttolön (ruta 011)</th><th class="num">Avdragen skatt (ruta 001)</th><th class="num">Arbetsgivaravgift</th></tr></thead><tbody>
        ${x.lines.map((l) => h`<tr><td>${l.name}</td><td class="nw">${l.pnr}</td><td class="num">${wholeKr(l.grossOre)}</td><td class="num">${wholeKr(l.taxOre)}</td><td class="num">${wholeKr(l.feeOre)}</td></tr>`)}
        <tr class="tot"><td colspan="3">Att betala till skattekontot (ruta 487 + 497)</td><td class="num">${wholeKr(a.taxOre)}</td><td class="num">${wholeKr(a.feesOre)}</td></tr></tbody></table>
      ${x.status === 'done' ? h`<div class="acts">${x.agiFiled ? h`<span class="small mut">Arbetsgivardeklarationen lämnad, markerad av ${x.agiFiled.by} ${when(x.agiFiled.at)}</span>`
          : h`<span class="small">Lämna arbetsgivardeklarationen på skatteverket.se och betala in <b>${wholeKr(a.toPayOre)} kr</b> senast <b>${longDate(a.due)}</b>.</span><button class="btn sm" data-filed="${x.id}">Markera som lämnad</button>`}</div>`
        : x.status === 'failed' ? h`<div class="acts"><button class="btn pri sm" data-retry="${x.id}">Försök igen</button><button class="btn sm" data-discard="${x.id}">Släng körningen</button><span class="small mut">Ett nytt försök bokför samma belopp och skapar ingen dubblett.</span></div>` : ''}</div>`;
  };
  shell(h`<div class="fadein">${head}
    ${r.warnings.map((w) => h`<div class="card small" style="border-color:var(--ambb)">${w}</div>`)}
    ${emps}${run}${r.runs.map(runCard)}
    <p class="small mut" style="margin-top:14px">Lönen bokförs som en verifikation på utbetalningsdagen: 7220 eller 7210 lön, 7510 och 2731 arbetsgivaravgifter, 2710 avdragen skatt och nettot från ${r.bankAccount}. Arbetsgivardeklarationen lämnas i Skatteverkets e-tjänst med beloppen ovan. Semester, förmåner och sjuklön ingår inte.</p></div>`, here);

  const empDialog = async (e) => {
    const a = await ask({ title: e ? `Ändra ${e.name}` : 'Lägg till anställd', ok: 'Spara',
      text: 'Skatteavdraget i kronor gäller när bruttolönen är exakt månadslönen. Annars används procentsatsen.',
      fields: [
        { name: 'name', label: 'Namn', value: e?.name ?? '', required: true },
        { name: 'pnr', label: e ? `Personnummer (${e.pnr}, lämna tomt för att behålla)` : 'Personnummer, ÅÅÅÅMMDD-NNNN', value: '', required: !e },
        { name: 'owner', label: 'Roll', options: [['1', 'Företagsledare (konto 7220)'], ['0', 'Anställd (konto 7210)']], value: e ? (e.isOwner ? '1' : '0') : '1' },
        { name: 'salary', label: 'Månadslön, kr', value: e ? wholeKr(e.monthlySalaryOre) : '', inputmode: 'numeric' },
        { name: 'taxkr', label: 'Skatteavdrag enligt skattetabellen, kr (lämna tomt för procent)', value: e?.taxOre != null ? wholeKr(e.taxOre) : '', inputmode: 'numeric' },
        { name: 'taxpct', label: 'Skatteavdrag i procent', value: e ? String(e.taxPct).replace('.', ',') : '30', inputmode: 'decimal' },
        ...(e ? [{ name: 'active', label: 'Status', options: [['1', 'Anställd'], ['0', 'Har slutat']], value: e.active ? '1' : '0' }] : []),
      ] });
    if (!a) return;
    try {
      await api('POST', `/clients/${clientId}/payroll/employees`, { id: e?.id, name: a.name, pnr: a.pnr, isOwner: a.owner === '1', monthlySalaryOre: parseKr(a.salary) || 0,
        taxOre: a.taxkr.trim() ? parseKr(a.taxkr) : null, taxPct: Number(String(a.taxpct).replace(',', '.')) || 0, active: a.active !== '0' });
      toast('Sparat');
      await viewPayroll(clientId);
    } catch (err) { fail(err); }
  };
  $('[data-act=emp]').onclick = () => empDialog(null);
  document.querySelectorAll('[data-edit]').forEach((b) => { b.onclick = () => empDialog(r.employees.find((e) => e.id === b.dataset.edit)); });

  const lines = () => [...document.querySelectorAll('[data-line]')].map((tr) => {
    const g = Math.max(0, Math.floor((parseKr(tr.querySelector('[data-g]').value) || 0) / 100) * 100);
    const t = Math.min(g, Math.max(0, Math.floor((parseKr(tr.querySelector('[data-t]').value) || 0) / 100) * 100));
    return { tr, employeeId: tr.dataset.line, grossOre: g, taxOre: t, netOre: g - t, feeOre: Math.floor(Math.round(g * Number(tr.dataset.rate)) / 100) * 100 };
  });
  const recalc = () => {
    const ls = lines();
    for (const l of ls) { l.tr.querySelector('[data-net]').textContent = wholeKr(l.netOre); l.tr.querySelector('[data-fee]').textContent = wholeKr(l.feeOre); }
    const sum = (k) => wholeKr(ls.reduce((s, l) => s + l[k], 0));
    $('#sg').textContent = sum('grossOre'); $('#st').textContent = sum('taxOre'); $('#sn').textContent = sum('netOre'); $('#sf').textContent = sum('feeOre');
    $('#runnote').textContent = `${sum('netOre')} kr betalas ut, ${wholeKr(ls.reduce((s, l) => s + l.taxOre + l.feeOre, 0))} kr till skattekontot nästa månad.`;
  };
  if ($('[data-act=run]')) {
    document.querySelectorAll('[data-line] input').forEach((i) => { i.oninput = recalc; });
    recalc();
    const b = $('[data-act=run]');
    b.onclick = async () => {
      const payDate = $('#paydate').value;
      const items = lines().map(({ employeeId, grossOre, taxOre }) => ({ employeeId, grossOre, taxOre }));
      const ok = await ask({ title: `Bokför lönen för ${monthName(payDate.slice(0, 7))}?`, ok: 'Bokför',
        text: `En verifikation skapas i Fortnox den ${longDate(payDate)}. Betala ut nettolönen från banken samma dag. Beloppen kan inte ändras efteråt här, bara i Fortnox.` });
      if (!ok) return;
      b.disabled = true;
      try {
        const res = await api('POST', `/clients/${clientId}/payroll/runs`, { payDate, items });
        toast(res.status === 'done' ? `Lönen bokförd som ${res.ref}` : `Bokföringen misslyckades: ${res.error}`);
        await viewPayroll(clientId);
      } catch (e) { b.disabled = false; fail(e); }
    };
  }
  document.querySelectorAll('[data-retry]').forEach((b) => { b.onclick = async () => {
    const x = r.runs.find((y) => y.id === b.dataset.retry);
    b.disabled = true;
    try {
      const res = await api('POST', `/clients/${clientId}/payroll/runs`, { payDate: x.payDate, items: x.lines.map((l) => ({ employeeId: l.employeeId, grossOre: l.grossOre, taxOre: l.taxOre })) });
      toast(res.status === 'done' ? `Lönen bokförd som ${res.ref}` : `Misslyckades igen: ${res.error}`);
      await viewPayroll(clientId);
    } catch (e) { b.disabled = false; fail(e); }
  }; });
  document.querySelectorAll('[data-discard]').forEach((b) => { b.onclick = async () => {
    if (!(await ask({ title: 'Släng körningen?', text: 'Bok kontrollerar först att verifikationen inte finns i Fortnox. Sedan kan du köra lönen igen med nya belopp.', ok: 'Släng', danger: true }))) return;
    try { await api('DELETE', `/clients/${clientId}/payroll/runs/${b.dataset.discard}`); await viewPayroll(clientId); } catch (e) { fail(e); }
  }; });
  document.querySelectorAll('[data-filed]').forEach((b) => { b.onclick = async () => {
    try { await api('POST', `/clients/${clientId}/payroll/runs/${b.dataset.filed}/agi-filed`); toast('Markerad som lämnad'); await viewPayroll(clientId); } catch (e) { fail(e); }
  }; });
}

/* ---------- Bokslut ---------- */
const ACCRUALS = { prepaid_cost: 'Förutbetald kostnad', accrued_cost: 'Upplupen kostnad', accrued_income: 'Upplupen intäkt', prepaid_income: 'Förutbetald intäkt' };
const ACCRUAL_HELP = { prepaid_cost: 'betald i år, hör till nästa år', accrued_cost: 'hör till i år, faktureras nästa år', accrued_income: 'intjänad i år, faktureras nästa år', prepaid_income: 'fakturerad i år, hör till nästa år' };
const YE_NAMES = { 1219: 'Ack. avskrivningar maskiner', 1229: 'Ack. avskrivningar inventarier', 1239: 'Ack. avskrivningar installationer', 1249: 'Ack. avskrivningar bilar', 1259: 'Ack. avskrivningar datorer',
  1790: 'Förutbetalda kostnader och upplupna intäkter', 2099: 'Årets resultat', 2512: 'Beräknad inkomstskatt', 2990: 'Upplupna kostnader och förutbetalda intäkter',
  7831: 'Avskrivning maskiner', 7832: 'Avskrivning inventarier', 7833: 'Avskrivning installationer', 7834: 'Avskrivning bilar', 7835: 'Avskrivning datorer',
  8811: 'Avsättning till periodiseringsfond', 8819: 'Återföring från periodiseringsfond', 8910: 'Skatt på årets resultat', 8999: 'Årets resultat' };
const yeName = (a) => YE_NAMES[a] ?? (a >= 2111 && a <= 2149 ? `Periodiseringsfond ${2000 + a - 2100}` : '');
const parseKr = (v) => Math.round(Number(String(v ?? '').replace(/\s/g, '').replace(',', '.')) * 100);

async function viewYearEnd(clientId, yearId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const r = await api('GET', `/clients/${clientId}/year-end${yearId ? `?year=${yearId}` : ''}`);
  const here = `#/k/${clientId}/bokslut${yearId ? `/${yearId}` : ''}`;
  if (!r.year) {
    shell(h`<div class="fadein"><div class="top"><div><h1>Bokslut</h1><div class="sub">${c.name}</div></div></div>
      <div class="card stack3"><b>Bok behöver bokföringen först</b><span class="small mut">Bokslutet räknas på Boks kopia av bokföringen i Fortnox. Hämta den under Avstämning.</span>
      <div><a class="btn pri" href="#/k/${clientId}/avstamning">Till avstämningen</a></div></div></div>`, here);
    return;
  }
  const y = r.year;
  const f = r.figures;
  const tabs = h`<div style="display:flex;gap:6px;flex-wrap:wrap;margin:14px 0">${r.years.map((x) => h`<a style="text-decoration:none" class="btn ${x.id === y.id ? 'pri' : 'ghost'} sm" href="#/k/${clientId}/bokslut/${x.id}">${x.from.slice(0, 4) === x.to.slice(0, 4) ? x.from.slice(0, 4) : `${x.from.slice(0, 7)} – ${x.to.slice(0, 7)}`}${x.closed ? ' · klart' : ''}</a>`)}</div>`;
  const sub = r.phase === 'done' ? 'Bokslutet är bokfört' : r.phase === 'ready' ? `Räkenskapsåret slutade ${longDate(y.to)}` : `Förhandsvisning: räkenskapsåret slutar ${longDate(y.to)}`;
  const head = h`<div class="top"><div><h1>Bokslut ${y.to.slice(0, 4)}</h1><div class="sub">${c.name} · ${sub}${r.syncedAt ? ` · bokföringen hämtad ${when(r.syncedAt)}` : ''}</div></div></div>`;
  if (r.phase === 'done') {
    shell(h`<div class="fadein">${head}${tabs}<div class="card stack3"><b>${r.posting?.status === 'done' ? `Bokslutet bokfördes av ${r.posting.startedBy} ${when(r.posting.finishedAt)}` : 'Bokslutet är redan gjort i Fortnox'}</b>
      <span class="small mut">${r.posting?.status === 'done' ? `Verifikationer i Fortnox: ${r.posting.refs.join(', ')}.` : 'Bolagsskatt eller årets resultat är bokförda för året (8910 eller 8999).'} Nästa steg är årsredovisningen och inkomstdeklarationen INK2.</span></div></div>`, here);
    return;
  }
  const save = async (patch) => {
    await api('PUT', `/clients/${clientId}/year-end/${y.id}`, { ...r.inputs, ...patch });
    await viewYearEnd(clientId, y.id);
  };
  const failed = r.posting?.status === 'failed';
  const canPost = r.phase === 'ready' && !r.needs.length && r.vouchers.length;
  const kpi = (n, l, cmt, style = '') => h`<div class="card kpi"><div class="n" style="${style}">${wholeKr(n)} <small>kr</small></div><div class="l">${l}</div><div class="c">${cmt}</div></div>`;
  shell(h`<div class="fadein">${head}${tabs}
    ${r.needs.map((n) => h`<div class="card nextstep" style="margin-bottom:12px"><div><b>Behöver ett svar från dig</b><div class="small mut">${n}</div></div><button class="btn pri" data-act="inputs">Ange</button></div>`)}
    ${failed ? h`<div class="card nextstep" style="margin-bottom:12px;border-color:var(--red)"><div><b>Bokföringen i Fortnox stoppades</b><div class="small mut">${r.posting.error}. ${r.posting.refs.some(Boolean) ? `Redan skapade: ${r.posting.refs.filter(Boolean).join(', ')}. Ett nytt försök skapar bara resten.` : 'Inget skapades i Fortnox.'}</div></div><button class="btn pri" data-act="post">Försök igen</button></div>` : ''}
    <div class="kpis">
      ${kpi(f.resultBeforeDispOre, 'Resultat före bokslutsdispositioner', 'efter avskrivningar och periodiseringar')}
      ${kpi(f.fundOre, 'Avsättning till periodiseringsfond', f.fundOre === f.maxFundOre ? 'högsta tillåtna, 25 %' : `högst ${wholeKr(f.maxFundOre)} kr`)}
      ${kpi(f.taxOre, 'Bolagsskatt', `20,6 % av ${wholeKr(f.taxableOre)} kr`)}
      ${kpi(f.resultAfterTaxOre, 'Årets resultat', 'efter skatt, kan delas ut eller balanseras', f.resultAfterTaxOre < 0 ? 'color:var(--red)' : '')}
    </div>
    ${r.warnings.length ? h`<div class="card stack3" style="margin-bottom:16px"><b>Att tänka på</b><ul class="chk">${r.warnings.map((w) => h`<li><span class="ic warn">!</span><span>${w}</span></li>`)}</ul></div>` : ''}
    <div class="ye">
      <div class="card"><div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px"><b>Skatteberäkning</b><button class="btn sm ghost" data-act="inputs">Ändra underlag</button></div>
        <table style="margin-top:8px"><tbody>${r.taxLines.map((t) => h`<tr${t.total ? new Raw(' class="tot"') : ''}><td>${t.label}${t.note ? h`<div class="small mut">${t.note}</div>` : ''}</td><td class="num nw">${wholeKr(t.ore)} kr</td></tr>`)}</tbody></table>
        <div class="small mut" style="margin-top:8px">Underskott från föregående år: ${wholeKr(r.inputs.lossCarryForwardOre)} kr${r.inputs.govRatePct != null ? ` · statslåneränta ${String(r.inputs.govRatePct).replace('.', ',')} %` : ''}${r.inputs.depreciate ? '' : ' · avskrivningar avstängda'}</div></div>
      <div class="stack3">
        <div class="card"><b>Avskrivningar enligt plan</b>
          ${r.assets.length ? h`<table style="margin-top:8px"><thead><tr><th>Grupp</th><th class="num">Bokfört värde</th><th class="num">Avskrivning</th></tr></thead><tbody>${r.assets.map((a) => h`<tr><td>${a.name}<div class="small mut">${a.from}–${a.acc}${a.bookedOre ? `, ${wholeKr(a.bookedOre)} kr redan bokat i år` : ''}</div></td><td class="num">${wholeKr(a.bookValueOre)}</td><td class="num">${wholeKr(a.depreciationOre)}</td></tr>`)}</tbody></table>
            <div class="small mut" style="margin-top:6px">Linjärt på fem år (20 % per år) enligt K2, årets köp från köpmånaden.</div>`
          : h`<div class="small mut" style="margin-top:6px">${r.inputs.depreciate ? 'Inga inventarier eller maskiner på 1210–1259.' : 'Avstängda under Ändra underlag.'}</div>`}</div>
        <div class="card"><div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px"><b>Periodiseringar</b>${r.phase !== 'done' ? h`<button class="btn sm ghost" data-act="accrual">Lägg till</button>` : ''}</div>
          ${r.inputs.accruals.length ? h`<table style="margin-top:8px"><tbody>${r.inputs.accruals.map((a, i) => h`<tr><td>${a.text}<div class="small mut">${ACCRUALS[a.kind]}, konto ${a.account}</div></td><td class="num nw">${wholeKr(a.amountOre)} kr</td><td style="width:30px"><button class="btn sm ghost" data-rm="${i}" title="Ta bort">×</button></td></tr>`)}</tbody></table>`
          : h`<div class="small mut" style="margin-top:6px">Kostnader eller intäkter som hör till ett annat år, t.ex. en årslicens betald i förskott eller en faktura för december som kommer i januari. Under 5 000 kr behövs inga enligt K2.</div>`}</div>
        ${r.funds.length ? h`<div class="card"><b>Periodiseringsfonder</b><table style="margin-top:8px"><tbody>${r.funds.map((x) => h`<tr><td>${x.name || yeName(x.account)}<div class="small mut">${x.account} · återförs senast ${x.year + 6}</div></td><td class="num">${wholeKr(x.ore)} kr</td></tr>`)}</tbody></table></div>` : ''}
      </div>
    </div>
    <div class="card" style="margin-top:16px"><b>Bokslutsverifikationer</b><div class="small mut">Daterade ${longDate(y.to)}, i serie ${r.series ?? 'A'}. Bokförs i Fortnox när du trycker på knappen, inte förr.</div>
      ${r.vouchers.map((v) => h`<div style="margin-top:12px"><div style="font-weight:500;font-size:14px">${v.description}</div><table class="small vlines"><tbody>${v.lines.map((l) => h`<tr><td class="nw" style="width:52px">${l.account}</td><td>${yeName(l.account)}</td><td class="num">${l.debitOre ? wholeKr(l.debitOre) : ''}</td><td class="num">${l.creditOre ? wholeKr(l.creditOre) : ''}</td></tr>`)}</tbody></table></div>`)}
      <div class="acts" style="margin-top:16px">${r.phase === 'ready' ? h`<button class="btn pri" data-act="post" ${canPost && !failed ? '' : new Raw('disabled')}>Bokför bokslutet i Fortnox</button>` : h`<span class="small mut">Kan bokföras efter ${longDate(y.to)}. Siffrorna ändras tills dess.</span>`}</div></div>
    <p class="small mut" style="margin-top:14px">Skatten räknas förenklat: ej avdragsgilla kostnader, skattefria intäkter, schablonintäkt, underskott och periodiseringsfond. Lämnas INK2 med fler justeringar ändras skatten. Bokslutet görs enligt K2.</p>
  </div>`, here);

  for (const b of document.querySelectorAll('[data-act=inputs]')) b.onclick = async () => {
    const v = await ask({ title: 'Underlag för skatten', text: 'Sparas för året. Förslaget räknas om direkt.', ok: 'Spara', fields: [
      { name: 'loss', label: 'Underskott från föregående år (kr)', value: r.inputs.lossCarryForwardOre ? String(r.inputs.lossCarryForwardOre / 100) : '0', inputmode: 'decimal' },
      { name: 'rate', label: `Statslåneräntan 30 november ${Number(y.to.slice(0, 4)) - 1} (%)`, value: r.inputs.govRatePct == null ? '' : String(r.inputs.govRatePct).replace('.', ','), inputmode: 'decimal' },
      { name: 'fund', label: 'Avsättning till periodiseringsfond', value: r.inputs.fundAllocation === 'max' ? 'max' : r.inputs.fundAllocation === 0 ? 'none' : 'amount', options: [['max', 'Högsta tillåtna (25 %)'], ['none', 'Ingen'], ['amount', 'Eget belopp']] },
      { name: 'fundKr', label: 'Eget belopp (kr)', value: typeof r.inputs.fundAllocation === 'number' ? String(r.inputs.fundAllocation / 100) : '', inputmode: 'decimal' },
      { name: 'dep', label: 'Avskrivningar', value: r.inputs.depreciate ? '1' : '0', options: [['1', 'Enligt plan, 20 % per år'], ['0', 'Inga (redan bokade eller görs på annat sätt)']] },
    ] });
    if (!v) return;
    const rate = v.rate.trim() === '' ? null : Number(v.rate.replace(',', '.'));
    await save({ lossCarryForwardOre: parseKr(v.loss) || 0, govRatePct: rate, depreciate: v.dep === '1',
      fundAllocation: v.fund === 'max' ? 'max' : v.fund === 'none' ? 0 : parseKr(v.fundKr) || 0 }).catch(fail);
  };
  const acc = $('[data-act=accrual]');
  if (acc) acc.onclick = async () => {
    const v = await ask({ title: 'Lägg till periodisering', ok: 'Lägg till', fields: [
      { name: 'kind', label: 'Slag', value: 'prepaid_cost', options: Object.entries(ACCRUALS).map(([k, t]) => [k, `${t}: ${ACCRUAL_HELP[k]}`]) },
      { name: 'text', label: 'Vad gäller det', value: '', required: true },
      { name: 'account', label: 'Kostnads- eller intäktskonto', value: '', required: true, inputmode: 'numeric' },
      { name: 'amount', label: 'Belopp utan moms (kr)', value: '', required: true, inputmode: 'decimal' },
    ] });
    if (!v) return;
    await save({ accruals: [...r.inputs.accruals, { kind: v.kind, text: v.text.trim(), account: Number(v.account.replace(/\s/g, '')), amountOre: parseKr(v.amount) }] }).catch(fail);
  };
  for (const b of document.querySelectorAll('[data-rm]')) b.onclick = () => save({ accruals: r.inputs.accruals.filter((_, i) => i !== Number(b.dataset.rm)) }).catch(fail);
  for (const b of document.querySelectorAll('[data-act=post]')) b.onclick = async () => {
    const ok = await ask({ title: `Bokför bokslutet ${y.to.slice(0, 4)}`, ok: 'Bokför i Fortnox',
      text: `${plural(r.vouchers.length, 'verifikation', 'verifikationer')} skapas i Fortnox med datum ${y.to}: ${r.vouchers.map((x) => x.description.toLowerCase()).join(', ')}. Bolagsskatt ${wholeKr(f.taxOre)} kr. De kan bara ändras i Fortnox efteråt.` });
    if (!ok) return;
    b.disabled = true;
    try {
      const res = await api('POST', `/clients/${clientId}/year-end/${y.id}/post`);
      toast(res.status === 'done' ? `Bokslutet är bokfört: ${res.refs.join(', ')}` : `Stoppades: ${res.error}`);
    } catch (e) { fail(e); }
    await viewYearEnd(clientId, y.id);
  };
}

/* ---------- Årsredovisning ---------- */
const tkr = (ore) => (ore == null ? '' : wholeKr(ore));
async function viewAnnual(clientId, yearId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const r = await api('GET', `/clients/${clientId}/annual-report${yearId ? `?year=${yearId}` : ''}`);
  const here = `#/k/${clientId}/arsredovisning${yearId ? `/${yearId}` : ''}`;
  if (!r.year) {
    shell(h`<div class="fadein"><div class="top"><div><h1>Årsredovisning</h1><div class="sub">${c.name}</div></div></div>
      <div class="card stack3"><b>Bok behöver bokföringen först</b><span class="small mut">Årsredovisningen görs på Boks kopia av bokföringen i Fortnox. Hämta den under Avstämning.</span>
      <div><a class="btn pri" href="#/k/${clientId}/avstamning">Till avstämningen</a></div></div></div>`, here);
    return;
  }
  const y = r.year;
  const i = r.inputs;
  const yl = (d) => d.slice(0, 4);
  const rrPrev = r.incomeStatement.some((x) => x.prev != null);
  const brPrev = r.balanceSheet.totalAssets.prev != null;
  const th = (t) => h`<th class="num" style="width:120px">${t}</th>`;
  const rrCols = h`<th class="num" style="width:44px">Not</th>${th(h`${y.from} –<br>${y.to}`)}${rrPrev ? th(h`${r.prevYear.from} –<br>${r.prevYear.to}`) : ''}`;
  const brCols = h`<th class="num" style="width:44px">Not</th>${th(y.to)}${brPrev ? th(r.prevYear?.hasRows ? r.prevYear.to : y.from) : ''}`;
  const row = (x, note = '', withPrev = brPrev) => h`<tr${x.total ? new Raw(' class="tot"') : ''}><td>${x.label}</td><td class="num mut">${note}</td><td class="num">${tkr(x.cur)}</td>${withPrev ? h`<td class="num">${tkr(x.prev)}</td>` : ''}</tr>`;
  const sumRow = (label, t) => row({ label, cur: t.cur, prev: t.prev, total: true });
  const brSide = (groups, noteFor = () => '') => groups.map((g) => h`<tr><td colspan="4" class="grp2">${g.group}</td></tr>${g.lines.map((l) => row(l, noteFor(l.label)))}`);
  const eq = r.balanceSheet.equity;
  const eqPrev = r.balanceSheet.equityPrev;
  const d = r.disposition;
  const ov = r.overview;
  const assetNote = r.assetsNote ? 3 : null;
  const doc = h`<article class="doc">
    <section class="arpg cover"><div class="small mut">${r.draft ? 'UTKAST' : ''}</div>
      <h1>Årsredovisning</h1><div class="big">${r.company.name}</div><div>Org.nr ${r.company.orgnr}</div>
      <p>Styrelsen avger härmed årsredovisning för räkenskapsåret ${y.from} – ${y.to}.</p>
      <p class="small mut">Årsredovisningen är upprättad i svenska kronor, hela kronor.</p></section>
    <section class="arpg"><h2>Förvaltningsberättelse</h2>
      <h3>Verksamheten</h3><p>${i.description || h`<span class="miss">Beskriv verksamheten.</span>`}</p>
      <p>Bolaget har sitt säte i ${i.seat || h`<span class="miss">kommun</span>`}.</p>
      <h3>Väsentliga händelser under räkenskapsåret</h3><p>${i.events || 'Inga väsentliga händelser har inträffat under räkenskapsåret.'}</p>
      <h3>Flerårsöversikt</h3>
      <table class="dt"><thead><tr><th></th>${ov.map((o) => h`<th class="num">${o.year}</th>`)}</tr></thead><tbody>
        <tr><td>Nettoomsättning</td>${ov.map((o) => h`<td class="num">${tkr(o.revenueOre)}</td>`)}</tr>
        <tr><td>Resultat efter finansiella poster</td>${ov.map((o) => h`<td class="num">${tkr(o.afterFinOre)}</td>`)}</tr>
        <tr><td>Soliditet (%)</td>${ov.map((o) => h`<td class="num">${o.solidityPct == null ? '–' : String(o.solidityPct).replace('.', ',')}</td>`)}</tr></tbody></table>
      <div class="small mut">Soliditet: justerat eget kapital (eget kapital och 79,4 % av obeskattade reserver) i procent av balansomslutningen.</div>
      <h3>Förändringar i eget kapital</h3>
      <table class="dt"><thead><tr><th></th><th class="num">Aktiekapital</th><th class="num">Balanserat resultat</th><th class="num">Årets resultat</th><th class="num">Totalt</th></tr></thead><tbody>
        ${eqPrev ? h`<tr><td>Belopp vid årets ingång</td><td class="num">${tkr(eqPrev.bound)}</td><td class="num">${tkr(eqPrev.retained)}</td><td class="num">${tkr(eqPrev.result)}</td><td class="num">${tkr(eqPrev.bound + eqPrev.retained + eqPrev.result)}</td></tr>
          <tr><td>Utdelning och omföringar</td><td class="num">${tkr(eq.bound - eqPrev.bound)}</td><td class="num">${tkr(eq.retained - eqPrev.retained)}</td><td class="num">${tkr(-eqPrev.result)}</td><td class="num">${tkr(eq.bound - eqPrev.bound + eq.retained - eqPrev.retained - eqPrev.result)}</td></tr>` : ''}
        <tr><td>Årets resultat</td><td></td><td></td><td class="num">${tkr(eq.result)}</td><td class="num">${tkr(eq.result)}</td></tr>
        <tr class="tot"><td>Belopp vid årets utgång</td><td class="num">${tkr(eq.bound)}</td><td class="num">${tkr(eq.retained)}</td><td class="num">${tkr(eq.result)}</td><td class="num">${tkr(eq.bound + eq.retained + eq.result)}</td></tr></tbody></table>
      <h3>Resultatdisposition</h3>
      <p>Styrelsen föreslår att till förfogande stående vinstmedel, ${tkr(d.availableOre)} kr, disponeras enligt följande:</p>
      <table class="dt" style="max-width:420px"><tbody>${d.dividendOre ? h`<tr><td>Utdelas till aktieägarna</td><td class="num">${tkr(d.dividendOre)}</td></tr>` : ''}<tr><td>Balanseras i ny räkning</td><td class="num">${tkr(d.carriedOre)}</td></tr>
        <tr class="tot"><td>Summa</td><td class="num">${tkr(d.availableOre)}</td></tr></tbody></table>
      ${d.dividendOre ? h`<p>Styrelsen anser att den föreslagna utdelningen är försvarlig med hänsyn till de krav som verksamhetens art, omfattning och risker ställer på storleken av bolagets egna kapital, och till bolagets konsolideringsbehov, likviditet och ställning i övrigt.</p>` : ''}</section>
    <section class="arpg"><h2>Resultaträkning</h2>
      <table class="dt"><thead><tr><th></th>${rrCols}</tr></thead><tbody>${r.incomeStatement.map((x) => row(x, '', rrPrev))}</tbody></table></section>
    <section class="arpg"><h2>Balansräkning</h2>
      <table class="dt"><thead><tr><th>Tillgångar</th>${brCols}</tr></thead><tbody>${brSide(r.balanceSheet.assets, (l) => (l === 'Maskiner och inventarier' && assetNote ? String(assetNote) : ''))}${sumRow('Summa tillgångar', r.balanceSheet.totalAssets)}</tbody></table>
      <table class="dt" style="margin-top:18px"><thead><tr><th>Eget kapital och skulder</th>${brCols}</tr></thead><tbody>${brSide(r.balanceSheet.liabilities)}${sumRow('Summa eget kapital och skulder', r.balanceSheet.totalLiabilities)}</tbody></table></section>
    <section class="arpg"><h2>Noter</h2>
      <h3>Not 1 Redovisnings- och värderingsprinciper</h3>
      <p>Årsredovisningen är upprättad i enlighet med årsredovisningslagen och Bokföringsnämndens allmänna råd (BFNAR 2016:10) om årsredovisning i mindre företag.</p>
      ${r.assetsNote ? h`<p>Materiella anläggningstillgångar redovisas till anskaffningsvärde minskat med avskrivningar. Avskrivningar görs linjärt över den förväntade nyttjandeperioden, fem år för inventarier och datorer.</p>` : ''}
      <h3>Not 2 Medelantal anställda</h3><p>Medelantalet anställda under räkenskapsåret: ${i.employees ?? h`<span class="miss">ange</span>`}.</p>
      ${r.assetsNote ? h`<h3>Not 3 Maskiner och inventarier</h3><table class="dt" style="max-width:520px"><tbody>
        <tr><td>Ingående anskaffningsvärden</td><td class="num">${tkr(r.assetsNote.costIb)}</td></tr>
        <tr><td>Inköp</td><td class="num">${tkr(r.assetsNote.bought)}</td></tr>
        ${r.assetsNote.sold ? h`<tr><td>Försäljningar och utrangeringar</td><td class="num">${tkr(-r.assetsNote.sold)}</td></tr>` : ''}
        <tr class="tot"><td>Utgående anskaffningsvärden</td><td class="num">${tkr(r.assetsNote.costUb)}</td></tr>
        <tr><td>Ingående avskrivningar</td><td class="num">${tkr(-r.assetsNote.accIb)}</td></tr>
        <tr><td>Årets avskrivningar</td><td class="num">${tkr(-r.assetsNote.depreciation)}</td></tr>
        <tr class="tot"><td>Utgående avskrivningar</td><td class="num">${tkr(-r.assetsNote.accUb)}</td></tr>
        <tr class="tot"><td>Redovisat värde</td><td class="num">${tkr(r.assetsNote.bookValue)}</td></tr></tbody></table>` : ''}
      <h3 style="margin-top:36px">Underskrifter</h3>
      <p>${i.signPlace || '__________'} den ____________</p>
      <div class="signs">${(i.signers.length ? i.signers : [{ name: '', role: 'Styrelseledamot' }]).map((sg) => h`<div><div class="line"></div><div>${sg.name || h`<span class="miss">namn</span>`}</div><div class="small mut">${sg.role}</div></div>`)}</div></section>
  </article>`;
  const ink = r.ink2;
  shell(h`<div class="fadein">
    <div class="top noprint"><div><h1>Årsredovisning ${yl(y.to)}</h1><div class="sub">${c.name} · K2${r.draft ? ' · utkast' : ''}${r.updatedBy ? ` · ändrad av ${r.updatedBy} ${when(r.updatedAt)}` : ''}</div></div>
      <div class="tools"><button class="btn" data-act="edit">Fyll i uppgifter</button><button class="btn pri" data-act="print">Skriv ut eller spara som PDF</button></div></div>
    <div class="noprint" style="display:flex;gap:6px;flex-wrap:wrap;margin:14px 0">${r.years.map((x) => h`<a style="text-decoration:none" class="btn ${x.id === y.id ? 'pri' : 'ghost'} sm" href="#/k/${clientId}/arsredovisning/${x.id}">${yl(x.to)}</a>`)}</div>
    <div class="ar">
      <div>${doc}</div>
      <aside class="stack3 noprint">
        ${r.warnings.length ? h`<div class="card stack3"><b>${plural(r.warnings.length, 'sak kvar', 'saker kvar')}</b><ul class="chk">${r.warnings.map((w) => h`<li><span class="ic warn">!</span><span class="small">${w}</span></li>`)}</ul></div>` : h`<div class="card"><b>Klar att skriva under</b><div class="small mut">Skriv ut, låt styrelsen skriva under och skicka till Bolagsverket efter årsstämman, senast sju månader efter räkenskapsårets slut.</div></div>`}
        <div class="card"><b>Inkomstdeklaration 2</b><div class="small mut" style="margin-bottom:8px">Underlag att föra in i Skatteverkets e-tjänst. Kontrollera punktnumren mot årets blankett.</div>
          <div class="kpi" style="margin-bottom:8px"><div class="n" style="font-size:22px">${wholeKr(ink.page1.ore)} <small>kr</small></div><div class="l">${ink.page1.point} ${ink.page1.label}</div></div>
          <table class="small"><thead><tr><th colspan="2">INK2S, skattemässiga justeringar</th></tr></thead><tbody>${ink.s.map((f) => h`<tr><td><span class="mut">${f.point}</span> ${f.label}</td><td class="num nw">${wholeKr(f.ore)}</td></tr>`)}</tbody></table>
          <details style="margin-top:10px"><summary class="small"><b style="font-weight:500">INK2R, räkenskapsschema (${plural(ink.r.length, 'fält', 'fält')})</b></summary>
            ${ink.r.length ? h`<table class="small" style="margin-top:6px"><tbody>${ink.r.map((f) => h`<tr><td>${f.sru}<div class="mut">${f.accounts.join(', ')}</div></td><td class="num nw">${wholeKr(f.ore)}</td></tr>`)}</tbody></table>` : h`<div class="small mut">Kontoplanen i Fortnox saknar SRU-koder.</div>`}
            <div class="small mut" style="margin-top:6px">Summerat per SRU-kod i Fortnox kontoplan, utan tecken.</div></details></div>
      </aside>
    </div>
  </div>`, here);

  const pr = $('[data-act=print]');
  if (pr) pr.onclick = () => window.print();
  $('[data-act=edit]').onclick = async () => {
    const v = await ask({ title: 'Uppgifter till årsredovisningen', ok: 'Spara', fields: [
      { name: 'description', label: 'Verksamheten', value: i.description, textarea: true },
      { name: 'seat', label: 'Styrelsens säte (kommun)', value: i.seat },
      { name: 'events', label: 'Väsentliga händelser under året (tomt: inga)', value: i.events, textarea: true },
      { name: 'employees', label: 'Medelantal anställda', value: i.employees == null ? '' : String(i.employees), inputmode: 'numeric' },
      { name: 'dividend', label: `Föreslagen utdelning (kr), högst ${wholeKr(d.availableOre)}`, value: i.dividendOre ? String(i.dividendOre / 100) : '0', inputmode: 'decimal' },
      { name: 'signers', label: 'Styrelsen, en per rad: namn, roll', value: i.signers.map((x) => `${x.name}, ${x.role}`).join('\n'), textarea: true },
      { name: 'signPlace', label: 'Ort för underskrift', value: i.signPlace },
    ] });
    if (!v) return;
    const signers = v.signers.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const [name, ...role] = l.split(','); return { name: name.trim(), role: role.join(',').trim() || 'Styrelseledamot' }; });
    try {
      await api('PUT', `/clients/${clientId}/annual-report/${y.id}`, { description: v.description, seat: v.seat, events: v.events, signers, signPlace: v.signPlace,
        employees: v.employees.trim() === '' ? null : Number(v.employees), dividendOre: parseKr(v.dividend) || 0 });
    } catch (e) { return fail(e); }
    await viewAnnual(clientId, y.id);
  };
}

/* ---------- Lön eller utdelning (3:12) ---------- */
async function viewOwner(clientId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const r = await api('GET', `/clients/${clientId}/owner`);
  const here = `#/k/${clientId}/lon-utdelning`;
  const head = h`<div class="top"><div><h1>Lön eller utdelning</h1><div class="sub">${c.name} · 3:12-reglerna från 2026${r.updatedBy ? ` · uppgifter ändrade av ${r.updatedBy} ${when(r.updatedAt)}` : ''}</div></div>
    <div class="tools"><a class="btn" href="#/k/${clientId}/k10">K10</a><button class="btn" data-act="inputs">Dina uppgifter</button></div></div>`;
  if (!r.year) {
    shell(h`<div class="fadein">${head}<div class="card stack3"><b>Bok behöver bokföringen först</b><span class="small mut">Råden räknas på Boks kopia av bokföringen i Fortnox. Hämta den under Avstämning.</span>
      <div><a class="btn pri" href="#/k/${clientId}/avstamning">Till avstämningen</a></div></div></div>`, here);
  } else {
    const n = r.next;
    const p = r.plan;
    const i = r.inputs;
    const yr = r.year.to.slice(0, 4);
    const rec = p?.recommended;
    const kr0 = (o) => `${wholeKr(o)} kr`;
    shell(h`<div class="fadein">${head}
      ${n ? h`<div class="kpis">
        <div class="card kpi"><div class="n">${wholeKr(n.limit.totalOre)} <small>kr</small></div><div class="l">Gränsbelopp ${n.dividendYear}</div><div class="c">utdelning upp till det beskattas med 20 %</div></div>
        <div class="card kpi"><div class="n">${wholeKr(n.freeEquityOre)} <small>kr</small></div><div class="l">Fritt eget kapital ${n.basisYear}</div><div class="c">${n.draft ? 'enligt utkastet till årsredovisning' : 'enligt årsredovisningen'}</div></div>
        <div class="card kpi"><div class="n">${wholeKr(n.suggestedOre)} <small>kr</small></div><div class="l">Föreslagen utdelning ${n.dividendYear}</div><div class="c">${kr0(n.netOre)} kvar efter skatt</div></div>
        ${rec ? h`<div class="card kpi"><div class="n">${wholeKr(rec.salaryOre)} <small>kr</small></div><div class="l">Lön ${yr} för ditt behov</div><div class="c">${p.reachable ? `${wholeKr(Math.round(rec.salaryOre / 12))} kr i månaden` : 'vinsten räcker inte till hela behovet'}</div></div>`
          : h`<div class="card kpi" style="display:flex;flex-direction:column;justify-content:space-between"><div class="l"><b style="font-weight:500">Hur mycket behöver du ut i år?</b></div><div class="c">Efter skatt. Då räknar Bok fram lönen.</div><div><button class="btn sm pri" data-act="inputs" style="margin-top:8px">Ange</button></div></div>`}
      </div>` : ''}
      ${r.warnings.length ? h`<div class="card stack3" style="margin-bottom:16px"><ul class="chk">${r.warnings.map((w) => h`<li><span class="ic warn">!</span><span>${w}</span></li>`)}</ul></div>` : ''}
      <div class="ye">
        ${n ? h`<div class="card"><b>Utdelning ${n.dividendYear} på vinsten ${n.basisYear}</b>
          <table style="margin-top:8px"><tbody>
            <tr><td>Grundbelopp<div class="small mut">4 inkomstbasbelopp (${wholeKr(n.limit.ibbOre)} kr för ${n.dividendYear - 1})${i.ownershipPct < 100 ? `, ${String(i.ownershipPct).replace('.', ',')} % av det` : ''}</div></td><td class="num nw">${kr0(n.limit.baseOre)}</td></tr>
            <tr><td>Lönebaserat utrymme<div class="small mut">Löner ${n.basisYear}: ${kr0(n.salariesOre)}. Hälften av det som överstiger ${kr0(n.limit.wageThresholdOre)}.</div></td><td class="num nw">${kr0(n.limit.wageOre)}</td></tr>
            <tr><td>Sparat utdelningsutrymme<div class="small mut">från förra årets K10</div></td><td class="num nw">${kr0(n.limit.savedOre)}</td></tr>
            ${n.limit.interestOre ? h`<tr><td>Räntebaserat utrymme</td><td class="num nw">${kr0(n.limit.interestOre)}</td></tr>` : ''}
            <tr class="tot"><td>Gränsbelopp</td><td class="num nw">${kr0(n.limit.totalOre)}</td></tr></tbody></table>
          <p class="small" style="margin:10px 0 0">${n.suggestedOre ? `Dela ut ${kr0(n.suggestedOre)}. Det beskattas med 20 %, alltså ${kr0(n.suggestedOre - n.netOre)}.` : 'Det finns inget att dela ut med låg skatt.'} ${n.limit.totalOre > n.suggestedOre ? `Det som inte delas ut, ${kr0(n.limit.totalOre - n.suggestedOre)}, sparas till nästa år.` : ''}</p>
          ${n.bankOre != null && n.suggestedOre > n.bankOre ? h`<p class="small" style="color:var(--red)">Banken har bara ${kr0(n.bankOre)}. Utdelningen måste kunna betalas.</p>` : ''}
          <div class="acts" style="margin-top:12px">${n.plannedDividendOre === n.suggestedOre ? h`<span class="small mut">Föreslaget i årsredovisningen ${n.basisYear}.</span>` : h`<button class="btn pri sm" data-act="to-annual" ${n.suggestedOre ? '' : new Raw('disabled')}>Föreslå i årsredovisningen ${n.basisYear}</button>`}
            <a class="btn ghost sm" href="#/k/${clientId}/arsredovisning/${n.basisYearId}">Till årsredovisningen</a></div></div>` : h`<div class="card"><b>Utdelning</b><div class="small mut">Det finns inget avslutat år att dela ut från i Boks kopia.</div></div>`}
        ${p ? h`<div class="card"><b>Lön ${yr} och utdelning ${Number(yr) + 1}</b>
          <div class="small mut" style="margin-bottom:8px">Bolagets resultat före din lön: ${kr0(r.profit.ore)} ${r.profit.manual ? '(ditt eget antagande)' : r.profit.monthsElapsed >= 11 ? '(hittills i år)' : `(prognos för helåret, ${r.profit.monthsElapsed} månader hittills)`}. Vinsten efter lön och bolagsskatt delas ut nästa år upp till gränsbeloppet, resten blir kvar i bolaget.</div>
          <table class="small"><thead><tr><th>Lön per år</th><th class="num">Utdelning</th><th class="num">Till dig</th><th class="num" title="Det du får efter skatt per krona av bolagets vinst som går åt">Per krona</th><th class="num">Kvar i bolaget</th></tr></thead>
            <tbody>${p.points.map((x) => h`<tr${rec && x.salaryOre === rec.salaryOre ? new Raw(' class="tot"') : ''}><td class="nw">${kr0(x.salaryOre)}${x.salaryOre === p.breakpointOre ? h`<div class="mut">brytpunkten</div>` : x.salaryOre === p.wageThresholdOre ? h`<div class="mut">8 inkomstbasbelopp</div>` : x.salaryOre === p.affordableOre && x.salaryOre ? h`<div class="mut">hela vinsten som lön</div>` : ''}</td>
              <td class="num">${wholeKr(x.dividendOre)}</td><td class="num">${wholeKr(x.netOre)}</td><td class="num">${x.perKrona == null ? '–' : `${Math.round(x.perKrona * 100)} öre`}</td><td class="num">${wholeKr(x.leftInCompanyOre)}</td></tr>`)}</tbody></table>
          <p class="small" style="margin:10px 0 0">${rec ? (p.reachable ? `Du behöver ${kr0(i.needNetOre)} efter skatt. ${rec.salaryOre ? `Ta ut ${kr0(rec.salaryOre)} i lön i år (${kr0(Math.round(rec.salaryOre / 12))} i månaden) och ${kr0(rec.dividendOre)} i utdelning nästa år.` : `Utdelningen nästa år, ${kr0(rec.dividendOre)}, räcker. Ingen lön behövs.`}` : `Vinsten räcker inte till ${kr0(i.needNetOre)} efter skatt. Raden ovan visar lön upp till brytpunkten.`) : 'Utdelning inom gränsbeloppet är billigast. Behöver du mer är lön upp till brytpunkten näst billigast, och den ger pension och sjukpenning. Över brytpunkten är det bättre att låta pengarna stå kvar i bolaget.'}
          ${p.points.some((x) => x.wageSpaceOre) ? ` Lön över ${kr0(p.wageThresholdOre)} ökar gränsbeloppet med hälften av det som överstiger.` : ''}</p>
          ${r.salariesOre ? h`<p class="small mut">Lön bokförd hittills i år: ${kr0(r.salariesOre)}.</p>` : ''}</div>` : ''}
      </div>
      <div class="card" style="margin-top:16px"><div style="display:flex;justify-content:space-between;align-items:baseline;gap:8px"><b>Antaganden</b><button class="btn sm ghost" data-act="inputs">Ändra</button></div>
        <div class="small mut" style="margin-top:6px">Ägarandel ${String(i.ownershipPct).replace('.', ',')} % · sparat utdelningsutrymme ${kr0(i.savedOre)} · kommunalskatt ${String(i.municipalPct).replace('.', ',')} % · brytpunkt för statlig skatt ${kr0(i.breakpointOre)} · arbetsgivaravgift 31,42 % · bolagsskatt 20,6 %.
        Lön räknas förenklat utan grundavdrag och jobbskatteavdrag, så lön är i verkligheten något billigare än här. Pension och sjukpenninggrundande inkomst syns inte i siffrorna men talar för lön. Inkomstbasbeloppen och reglerna är hämtade från sekundära källor och ska kontrolleras mot Skatteverket. Det här är beslutsunderlag, inte skatterådgivning.</div></div>
    </div>`, here);
  }
  for (const b of document.querySelectorAll('[data-act=inputs]')) b.onclick = async () => {
    const i = r.inputs;
    const v = await ask({ title: 'Dina uppgifter', text: 'Används bara för råden om lön och utdelning.', ok: 'Spara', fields: [
      { name: 'own', label: 'Din ägarandel (%)', value: String(i.ownershipPct).replace('.', ','), inputmode: 'decimal' },
      { name: 'saved', label: 'Sparat utdelningsutrymme enligt senaste K10 (kr)', value: String(i.savedOre / 100), inputmode: 'decimal' },
      { name: 'interest', label: 'Räntebaserat utrymme (kr), bara om omkostnadsbeloppet är över 100 000 kr', value: String(i.interestSpaceOre / 100), inputmode: 'decimal' },
      { name: 'mun', label: 'Din kommunalskatt (%)', value: String(i.municipalPct).replace('.', ','), inputmode: 'decimal' },
      { name: 'bp', label: 'Brytpunkt för statlig skatt, årslön (kr)', value: String(i.breakpointOre / 100), inputmode: 'decimal' },
      { name: 'need', label: 'Vad du behöver ut efter skatt under ett år (kr), tomt: visa bara jämförelsen', value: i.needNetOre == null ? '' : String(i.needNetOre / 100), inputmode: 'decimal' },
      { name: 'profit', label: 'Bolagets resultat i år före din lön (kr), tomt: från bokföringen', value: i.profitOre == null ? '' : String(i.profitOre / 100), inputmode: 'decimal' },
    ] });
    if (!v) return;
    const num = (x) => Number(String(x).replace(/\s/g, '').replace(',', '.'));
    try {
      await api('PUT', `/clients/${clientId}/owner`, { ownershipPct: num(v.own), savedOre: parseKr(v.saved) || 0, interestSpaceOre: parseKr(v.interest) || 0,
        municipalPct: num(v.mun), breakpointOre: parseKr(v.bp), profitOre: v.profit.trim() === '' ? null : parseKr(v.profit), needNetOre: v.need.trim() === '' ? null : parseKr(v.need) });
    } catch (e) { return fail(e); }
    await viewOwner(clientId);
  };
  const ta = $('[data-act=to-annual]');
  if (ta) ta.onclick = async () => {
    try {
      const ar = await api('GET', `/clients/${clientId}/annual-report?year=${r.next.basisYearId}`);
      await api('PUT', `/clients/${clientId}/annual-report/${r.next.basisYearId}`, { ...ar.inputs, dividendOre: r.next.suggestedOre });
      toast(`Utdelningen ${wholeKr(r.next.suggestedOre)} kr är föreslagen i årsredovisningen ${r.next.basisYear}`);
    } catch (e) { return fail(e); }
    await viewOwner(clientId);
  };
}

/* ---------- Moms ---------- */
const longDate = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('sv-SE', { day: 'numeric', month: 'long', year: 'numeric' });
const BOXES = { '05': 'Momspliktig försäljning', 10: 'Utgående moms 25 %', 11: 'Utgående moms 12 %', 12: 'Utgående moms 6 %', 20: 'Inköp av varor från annat EU-land', 21: 'Inköp av tjänster från annat EU-land', 22: 'Inköp av tjänster från land utanför EU', 23: 'Inköp av varor i Sverige, omvänd skattskyldighet', 24: 'Övriga inköp av tjänster, omvänd skattskyldighet', 30: 'Utgående moms 25 % på inköp i ruta 20–24', 31: 'Utgående moms 12 % på inköp i ruta 20–24', 32: 'Utgående moms 6 % på inköp i ruta 20–24', 35: 'Försäljning av varor till annat EU-land', 36: 'Försäljning av varor utanför EU', 39: 'Försäljning av tjänster till annat EU-land', 40: 'Övrig försäljning av tjänster utomlands', 42: 'Övrig försäljning, momsfri', 48: 'Ingående moms att dra av', 50: 'Beskattningsunderlag vid import', 60: 'Utgående moms 25 % vid import', 61: 'Utgående moms 12 % vid import', 62: 'Utgående moms 6 % vid import' };
const wholeKr = (ore) => krShort.format(Math.trunc(ore / 100) || 0);

async function viewVat(clientId, start) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const ov = await api('GET', `/clients/${clientId}/vat`);
  const sel = start || ov.due?.start || ov.periods[1]?.start || ov.periods[0].start;
  const d = await api('GET', `/clients/${clientId}/vat/${sel}`);
  const KINDV = { month: 'Månadsvis', quarter: 'Kvartalsvis', year: 'Helår' };
  const rep = d.report;
  const pay = rep ? Number(rep.boxes['49'] ?? 0) : null;
  const boxes = rep ? Object.entries(rep.boxes).filter(([k]) => k !== '49').sort(([a], [b]) => Number(a) - Number(b)) : [];
  const ICON = { ok: '✓', warn: '·', fail: '!' };
  shell(h`<div class="fadein">
    <div class="top"><div><h1>Moms</h1><div class="sub">${c.name} · ${KINDV[ov.kind]} · <a href="#/k/${clientId}/installningar">ändra under Inställningar</a></div></div></div>
    ${ov.due ? h`<div class="card nextstep"><div><b>Momsen för ${ov.due.label} ska in senast ${longDate(ov.due.deadline)}</b>
      <div class="small mut">${ov.daysLeft === 0 ? 'Det är i dag.' : `Om ${ov.daysLeft} ${ov.daysLeft === 1 ? 'dag' : 'dagar'}.`} Lämnas från momsrapporten i Fortnox. Bok kontrollerar först att perioden är komplett.</div></div>
      ${ov.due.start !== sel ? h`<a class="btn pri" href="#/k/${clientId}/moms/${ov.due.start}">Visa perioden</a>` : ''}</div>`
      : h`<div class="card nextstep"><div><b>Nästa deadline: ${longDate(ov.periods[0].deadline)}</b>
      <div class="small mut">För ${ov.periods[0].label}, som pågår till och med ${longDate(ov.periods[0].end)}. Inget att deklarera just nu.</div></div></div>`}
    <div class="tabs" style="display:flex;gap:6px;flex-wrap:wrap;margin:14px 0">${ov.periods.map((p) => h`<a style="text-decoration:none" class="btn ${p.start === sel ? 'pri' : 'ghost'} sm" href="#/k/${clientId}/moms/${p.start}">${p.label}${p.closed ? '' : ' · pågår'}</a>`)}</div>
    <div class="grid2" style="align-items:start">
      <div class="card stack3"><h2 style="margin:0">Är ${d.period.label} klar?</h2>
        <span class="small mut">Deadline ${longDate(d.period.deadline)}.</span>
        <ul class="chk">${d.checklist.map((x) => h`<li><span class="ic ${x.level}">${ICON[x.level]}</span><span>${x.text}${x.link ? h` <a href="${x.link}">Visa</a>` : ''}</span></li>`)}</ul></div>
      <div class="card stack3"><div class="sect" style="margin:0"><h2 style="margin:0">Momsdeklarationen</h2>
          ${d.canCompute ? h`<button class="btn ${rep ? 'ghost' : 'pri'} sm" data-act="vat-compute">${rep ? 'Räkna om' : 'Räkna fram ur Fortnox'}</button>` : ''}</div>
        ${rep ? h`<div class="kpi"><div class="n">${wholeKr(Math.abs(pay))} kr</div><div class="l">${pay >= 0 ? 'att betala' : 'att få tillbaka'} (ruta 49)</div></div>
          ${rep.warnings.length ? h`<ul class="chk">${rep.warnings.map((w) => h`<li><span class="ic warn">·</span><span>${w}</span></li>`)}</ul>` : ''}
          <table class="ver vatb"><thead><tr><th>Ruta</th><th></th><th class="num">Kr</th></tr></thead><tbody>${boxes.map(([k, v]) => h`<tr><td>${k}</td><td class="small">${BOXES[Number(k)] || BOXES[k] || ''}</td><td class="num">${wholeKr(v)}</td></tr>`)}</tbody></table>
          <span class="small mut">Räknat ur ${rep.rows_count} verifikationsrader av ${rep.computed_by}, ${when(rep.computed_at)}. Rutorna följer BAS standardkonton. Jämför med momsrapporten i Fortnox, det är den som lämnas in.</span>`
        : h`<span class="small mut">${d.canCompute ? 'Bok läser periodens verifikationer i Fortnox och räknar fram rutorna, så att du kan jämföra med momsrapporten innan du lämnar in. Det tar en stund.' : 'Koppla Fortnox för att räkna fram rutorna.'}</span>`}
      </div></div></div>`, `#/k/${clientId}/moms`);
  const b = $('[data-act=vat-compute]');
  if (b) b.onclick = async () => {
    b.disabled = true; b.textContent = 'Läser verifikationerna…';
    try { await api('POST', `/clients/${clientId}/vat/${sel}/compute`); toast('Momsen är framräknad.'); route(); } catch (e) { fail(e); b.disabled = false; }
  };
}

/* ---------- Utfall ---------- */
const pct = (x) => (x == null ? '–' : `${Math.round(x * 100)}`);
async function viewReport(clientId, days) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const r = await api('GET', `/clients/${clientId}/report?days=${days}`);
  const s = r.summary;
  const bankDone = r.bank.total ? r.bank.auto / r.bank.total : null;
  const lvl = { block: 'block', review: 'review', ok: 'ok', info: 'mut' };
  const go2 = { suppliers: [`#/k/${clientId}/leverantorer`, 'Leverantörer och regler'], settings: [`#/k/${clientId}/installningar`, 'Inställningar'] };
  const maxWeek = Math.max(1, ...r.weeks.map((w) => w.invoices));
  shell(h`<div class="fadein">
    <div class="top"><div><h1>Hur bra Bok gissar</h1><div class="sub">${c.name} · Hur ofta förslagen stämde och vad som gick automatiskt</div></div>
      <div class="tools"><div class="seg" role="radiogroup" aria-label="Period">${[7, 30, 90].map((d) => h`<label><input type="radio" name="days" value="${d}" ${d === days ? new Raw('checked') : ''}><span>${d} dagar</span></label>`)}</div></div></div>

    <div class="kpis">
      <div class="card kpi"><div class="n"><span data-count="${s.autoShare == null ? '' : Math.round(s.autoShare * 100)}">${pct(s.autoShare)}</span><small> %</small></div><div class="l">Gick automatiskt</div><div class="c">${s.auto} av ${s.decided} avgjorda</div></div>
      <div class="card kpi"><div class="n"><span data-count="${s.proposalAccuracy == null ? '' : Math.round(s.proposalAccuracy * 100)}">${pct(s.proposalAccuracy)}</span><small> %</small></div><div class="l">Förslagen stämde</div><div class="c">${s.reviewedUnchanged + s.reviewedChanged ? `${s.reviewedUnchanged} av ${s.reviewedUnchanged + s.reviewedChanged} godkända utan ändring` : 'inga granskade förslag med konto än'}</div></div>
      <div class="card kpi"><div class="n ${s.autoWrong ? 'red' : ''}"><span data-count="${s.autoWrong}">${s.autoWrong}</span></div><div class="l">Fel efter automatik</div><div class="c">${s.auto ? `av ${s.auto} automatiska bokningar` : 'inget har bokats automatiskt än'}</div></div>
      <div class="card kpi"><div class="n"><span data-count="${bankDone == null ? '' : Math.round(bankDone * 100)}">${pct(bankDone)}</span><small> %</small></div><div class="l">Bankrader utan dig</div><div class="c">${r.bank.total ? `${r.bank.auto} av ${r.bank.total} rader` : 'ingen bank inläst i perioden'}</div></div>
    </div>

    <div class="card"><h2>Nästa steg</h2><ul class="advice">${r.advice.map((a) => h`<li>${chip([{ block: 'Stoppa', review: 'Se över', ok: 'Möjligt', info: 'Läge' }[a.level], lvl[a.level]])}<span>${a.text}</span>${a.action ? h`<a class="btn ghost sm" href="${go2[a.action][0]}">${go2[a.action][1]}</a>` : ''}</li>`)}</ul></div>

    <div class="sect"><h2>Vecka för vecka</h2><span class="small mut">Fakturor och kvitton som kom in, senaste 8 veckorna</span></div>
    <div class="card scroll" style="padding:4px 8px"><table class="stack weeks"><thead><tr><th>Vecka</th><th class="num">In</th><th>Fördelning</th><th class="num">Automatiskt</th><th class="num">Förslag rätt</th><th class="num">Fel</th></tr></thead>
      <tbody>${r.weeks.slice().reverse().map((w) => { const other = w.invoices - w.auto - w.reviewedUnchanged - w.reviewedChanged; return h`<tr>
        <td data-l="Vecka" class="nw">v. ${isoWeek(w.week)} <span class="small mut">${DAY.format(new Date(w.week))}</span></td>
        <td data-l="In" class="num">${w.invoices}</td>
        <td data-l="Fördelning"><div class="wbar" style="width:${Math.max(4, (w.invoices / maxWeek) * 100)}%" title="${w.auto} automatiskt, ${w.reviewedUnchanged} granskade utan ändring, ${w.reviewedChanged} ändrade, ${other} utan förslag eller väntar">
          ${w.invoices ? h`<i class="a" style="flex:${w.auto - w.autoWrong}"></i><i class="x" style="flex:${w.autoWrong}"></i><i class="u" style="flex:${w.reviewedUnchanged}"></i><i class="c" style="flex:${w.reviewedChanged}"></i><i class="o" style="flex:${other}"></i>` : ''}</div></td>
        <td data-l="Automatiskt" class="num">${w.autoShare == null ? '–' : `${pct(w.autoShare)} %`}</td>
        <td data-l="Förslag rätt" class="num">${w.proposalAccuracy == null ? '–' : `${pct(w.proposalAccuracy)} %`}</td>
        <td data-l="Fel" class="num">${w.autoWrong ? h`<b class="red">${w.autoWrong}</b>` : '0'}</td></tr>`; })}</tbody></table>
      <div class="legend small mut"><span><i class="a"></i>Automatiskt</span><span><i class="x"></i>Automatiskt, fel</span><span><i class="u"></i>Granskat, förslaget rätt</span><span><i class="c"></i>Granskat, konto ändrat</span><span><i class="o"></i>Utan förslag eller väntar</span></div></div>

    <div class="grid2" style="margin-top:22px">
      <div class="card"><h2>Underlag in</h2>
        <p style="margin:0 0 8px">${r.documents.total} underlag, ${r.documents.readWithoutHelp} lästes utan hjälp${r.documents.needsHuman ? `, ${r.documents.needsHuman} behövde en människa` : ''}.</p>
        <div class="small mut">${Object.entries(r.documents.byChannel).map(([k, v]) => `${CHANNEL[k] || k} ${v}`).join(' · ') || 'Inga underlag i perioden.'}</div></div>
      <div class="card"><h2>Granskat</h2>
        <p style="margin:0 0 8px">${s.reviewed} godkänd${s.reviewed === 1 ? '' : 'a'} av en människa, ${s.rejected} avvisad${s.rejected === 1 ? '' : 'e'}, ${s.waiting} väntar.</p>
        <div class="small mut">${s.reviewedWithoutProposal ? `${s.reviewedWithoutProposal} saknade regel och fick konto för hand. ` : ''}${s.couldHaveBeenAuto.length ? `${s.couldHaveBeenAuto.length} hade kunnat gå automatiskt: förslaget var rätt och bara en gräns eller regelns läge stod i vägen.` : ''}</div></div>
    </div>

    ${r.errors.length ? h`<div class="sect"><h2>Fel efter automatik</h2></div><div class="card scroll" style="padding:4px 8px"><table class="stack"><thead><tr><th>Leverantör</th><th class="num">Belopp</th><th>Fel</th><th>Markerat</th></tr></thead>
      <tbody>${r.errors.map((e) => h`<tr class="row" data-href="#/k/${clientId}/f/${e.invoice_id}"><td data-l="Leverantör">${e.supplier_name}</td><td data-l="Belopp" class="num">${money(e.total_ore)}</td>
        <td data-l="Fel">${ERRKIND[e.kind] || e.kind}${e.note ? h`<div class="small mut">${e.note}</div>` : ''}</td><td data-l="Markerat" class="small mut">${e.reported_by} · ${when(e.created_at)}</td></tr>`)}</tbody></table></div>` : ''}
  </div>`, `#/k/${clientId}/utfall`);
  document.querySelectorAll('input[name=days]').forEach((i) => (i.onchange = () => go(`#/k/${clientId}/utfall/${i.value}`)));
  document.querySelectorAll('tr[data-href]').forEach((tr) => (tr.onclick = () => go(tr.dataset.href)));
  countUp(document.querySelectorAll('[data-count]'));
}
function isoWeek(monday) {
  const d = new Date(`${monday}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 3);
  const jan4 = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((d - jan4) / 86400000 - 3 + ((jan4.getUTCDay() + 6) % 7)) / 7);
}
/** Siffrorna räknas upp när sidan visas. Inte för den som valt mindre rörelse. */
function countUp(els) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  els.forEach((el) => {
    const to = Number(el.dataset.count);
    if (!el.dataset.count || !Number.isFinite(to) || to === 0) return;
    const t0 = performance.now();
    const tick = (t) => {
      const p = Math.min((t - t0) / 1100, 1);
      el.textContent = String(Math.round(to * (1 - Math.pow(2, -10 * p))));
      if (p < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

/* ---------- Frågor till kunden (byråns sida) ---------- */
function questionsCard(questions, clientId) {
  if (!questions?.length) return '';
  return h`<div class="card"><h2>Frågor till kunden</h2><div class="stack3">${questions.map((q) => h`<div class="qa">
    <div class="small mut">${q.asked_by} frågade ${when(q.created_at)}</div><div>${q.text}</div>
    ${q.answered_at ? h`<div class="ansb"><div class="small mut">${q.answered_by_name || 'Kunden'} svarade ${when(q.answered_at)}</div>${q.answer ? h`<div>${q.answer}</div>` : ''}
      ${q.answer_document_id ? h`<a class="small" href="#/k/${clientId}/u/${q.answer_document_id}">Bifogad fil →</a>` : ''}</div>`
      : h`<div>${chip(['Väntar på svar', 'review'])}</div>`}</div>`)}</div></div>`;
}

async function askCustomerDialog(clientId, about) {
  const c = client(clientId);
  const r = await ask({ title: 'Fråga kunden', text: `Frågan visas för ${c?.name ?? 'kunden'} i kundappen och gäller ${about}. Skriv som till en företagare: kort och utan bokföringstermer.`,
    fields: [{ name: 'text', label: 'Fråga', textarea: true, required: true, value: '' }], ok: 'Skicka' });
  return r?.text?.trim() || null;
}

/* ---------- Kundens användare (byråns sida) ---------- */
async function viewCustomers(clientId) {
  const c = client(clientId);
  if (!c) throw new Error('Klienten finns inte eller du saknar behörighet');
  const r = await api('GET', `/clients/${clientId}/customers`);
  shell(h`<div class="fadein">
    <div class="top"><div><h1>Kundens användare</h1><div class="sub">${c.name} · Kunden laddar upp underlag och svarar på frågor. Kunden ser aldrig kontering eller regler.</div></div>
      <div class="tools"><button class="btn pri" data-act="invite">Bjud in kund</button></div></div>
    ${r.items.length ? h`<div class="card scroll" style="padding:4px 8px"><table class="stack"><thead><tr><th>Namn</th><th>E-post</th><th>Läge</th><th></th></tr></thead>
      <tbody>${r.items.map((u) => h`<tr><td data-l="Namn"><b style="font-weight:500">${u.name}</b></td><td data-l="E-post">${u.email}</td>
        <td data-l="Läge">${u.active ? chip(['Aktiv', 'ok']) : u.invite_expires_at && new Date(u.invite_expires_at) > new Date() ? chip(['Inbjuden', 'review']) : chip(['Länken har gått ut', 'mut'])}</td>
        <td data-l=""><div class="acts" style="justify-content:flex-end">${u.active ? '' : h`<button class="btn" data-act="reinvite" data-id="${u.id}" data-name="${u.name}">Ny länk</button>`}</div></td></tr>`)}</tbody></table></div>`
      : h`<div class="card empty">Ingen på ${c.name} har en inloggning än. Bjud in den som sköter kvitton och fakturor.</div>`}
  </div>`, `#/k/${clientId}/kunder`);
  const showLink = (name, path) => ask({
    title: `Länk till ${name}`, ok: 'Klar', cancel: null,
    text: `Skicka länken till ${name}. Den gäller i ${r.inviteDays} dagar och kan bara användas en gång. Kunden väljer sitt eget lösenord.`,
    body: h`<div class="inline nw"><input class="in" id="ilink" readonly value="${location.origin + path}"><button type="button" class="btn" id="icopy">Kopiera</button></div>`,
  });
  const wireCopy = () => setTimeout(() => {
    const b = $('#icopy');
    if (b) b.onclick = async () => { $('#ilink').select(); try { await navigator.clipboard.writeText($('#ilink').value); b.textContent = 'Kopierad'; } catch { document.execCommand('copy'); b.textContent = 'Kopierad'; } };
  });
  $('[data-act=invite]').onclick = async () => {
    const f = await ask({ title: 'Bjud in kund', text: `Personen får en egen inloggning till ${c.name} och kan ladda upp underlag och svara på era frågor.`, ok: 'Skapa länk', fields: [
      { name: 'name', label: 'Namn', required: true }, { name: 'email', label: 'E-post', required: true, type: 'email' }] });
    if (!f) return;
    try {
      const x = await api('POST', `/clients/${clientId}/customers`, f);
      await route();
      wireCopy(); await showLink(f.name, x.invitePath);
    } catch (e) { fail(e); }
  };
  document.querySelectorAll('[data-act=reinvite]').forEach((b) => (b.onclick = async () => {
    try {
      const x = await api('POST', `/clients/${clientId}/customers/${b.dataset.id}/invite`);
      wireCopy(); await showLink(b.dataset.name, x.invitePath);
      route();
    } catch (e) { fail(e); }
  }));
}

/* ---------- Inbjudan: kunden väljer lösenord ---------- */
async function renderInvite(token) {
  let info;
  try { info = await api('GET', `/auth/invite/${token}`); } catch (e) {
    $('#root').innerHTML = val(h`<div class="login"><div class="card stack3"><div class="brand" style="padding:0"><i></i><span>Bok</span></div>
      <h1 style="font-size:24px">Länken fungerar inte</h1><p class="mut" style="margin:0">${e.message}</p><a class="btn" href="#/logga-in">Till inloggningen</a></div></div>`);
    return;
  }
  $('#root').innerHTML = val(h`<div class="login"><form class="card stack3" id="lf">
    <div class="brand" style="padding:0"><i></i><span>Bok</span></div>
    <h1 style="font-size:24px">Välkommen, ${info.name.split(' ')[0]}</h1>
    <p class="mut" style="margin:0">Välj ett lösenord för ${info.clientName}. Sedan kan du lägga in kvitton och fakturor direkt från mobilen.</p>
    <input type="email" name="email" value="${info.email}" autocomplete="username" hidden>
    <label class="f">E-post<input class="in" value="${info.email}" disabled></label>
    <label class="f">Nytt lösenord, minst 10 tecken<input class="in" name="password" type="password" minlength="10" autocomplete="new-password" required></label>
    <div class="err" id="lerr" role="alert"></div>
    <button class="btn pri" style="justify-content:center">Kom igång</button></form></div>`);
  $('#lf [name=password]').focus();
  $('#lf').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', `/auth/invite/${token}`, { password: new FormData(e.target).get('password') });
      await refreshMe();
      go('#/kund');
    } catch (err) { $('#lerr').textContent = err.message; }
  };
}

/* ---------- Kundens sida ---------- */
function kshell(content) {
  $('#root').innerHTML = val(h`<div class="kw"><header class="khead">
      <div class="brand" style="padding:0"><i></i><span>Bok</span></div>
      ${S.customerOf.length > 1 ? h`<select class="in" id="kpick" aria-label="Bolag" style="width:auto">${S.customerOf.map((c) => h`<option value="${c.id}" ${location.hash.includes(c.id) ? new Raw('selected') : ''}>${c.name}</option>`)}</select>` : ''}
      <button class="back" data-act="logout">Logga ut</button></header>
    <main class="kmain" id="main" tabindex="-1">${content}</main></div>`);
  $('[data-act=logout]').onclick = async () => { await api('POST', '/auth/logout'); S.me = null; go('#/logga-in'); };
  const p = $('#kpick');
  if (p) p.onchange = () => go(`#/kund/${p.value}`);
}

/** Läget för ett underlag, i kundens ord. */
function customerStatus(d) {
  if (d.has_question) return ['Behöver ditt svar', 'review'];
  if (d.invoice_status === 'booked') return ['Bokförd', 'ok'];
  if (['auto_approved', 'approved'].includes(d.invoice_status)) return ['Bokförs', 'ok'];
  if (d.invoice_status === 'rejected') return ['Bokförs inte', 'mut'];
  if (d.invoice_status === 'duplicate') return ['Fanns redan', 'mut'];
  if (d.invoice_status) return ['Hos din konsult', 'mut'];
  if (d.extraction_status === 'pending') return ['Läses in', 'mut'];
  if (d.extraction_status === 'done') return ['Mottagen', 'ok'];
  return ['Hos din konsult', 'mut'];
}
const MONTH = new Intl.DateTimeFormat('sv-SE', { month: 'long' });
const DAY = new Intl.DateTimeFormat('sv-SE', { day: 'numeric', month: 'short' });
const touch = matchMedia('(pointer:coarse)').matches;

async function viewCustomer(clientId) {
  if (!clientId || !S.customerOf.some((c) => c.id === clientId)) throw new Error('Du har ingen behörighet till bolaget');
  const k = await api('GET', `/kund/${clientId}`);
  const open = k.questions.filter((q) => !q.answered_at);
  const answered = k.questions.filter((q) => q.answered_at);
  const first = S.me.name.split(' ')[0];
  const month = MONTH.format(new Date());
  const about = (q) => q.bank_text
    ? h`Köp ${DAY.format(new Date(q.bank_date))} · ${q.bank_text} · ${money(-q.bank_amount_ore)}`
    : q.invoice_no
    ? h`Faktura ${q.invoice_no} från ${q.supplier_name}${q.total_ore != null ? h` · ${money(q.total_ore, q.currency)}` : ''}`
    : q.filename ? h`${q.filename}` : h`Ett underlag`;
  const fileLink = (docId) => `/kund/${clientId}/documents/${docId}/file`;
  // Betalsättet kommer ihåg det kunden valde senast, annars bolagets standard.
  const payKey = `bok.paid.${clientId}`;
  const cards = k.client.cards || [];
  const opts = payOptions(cards, cards.length ? 'Bankkortet' : 'Företagskort').map(([v, l]) => [v, v === 'own_money' ? 'Eget kort (utlägg)' : l]);
  const fallback = k.client.receipt_paid_with_default === 'own_money' ? 'own_money' : payValue('company_card', k.client.default_card_id);
  const saved = localStorage.getItem(payKey);
  const paid = opts.some(([v]) => v === saved) ? saved : fallback;
  const pay = h`<div class="seg${opts.length > 2 ? ' wrap' : ''}" role="radiogroup" aria-label="Kvittot betalades med">${opts.map(([v, l]) => h`
      <label><input type="radio" name="paid" value="${v}" ${paid === v ? new Raw('checked') : ''}><span>${l}</span></label>`)}</div>`;

  kshell(h`<div class="fadein kcol">
    <div><h1>Hej ${first}</h1><div class="sub">${k.client.name} · Bokföringen sköts av ${k.client.firm_name}</div></div>

    ${touch ? h`<div class="card kup"><b style="font-size:17px">Lägg in kvitto eller faktura</b>
        <span class="small mut">Fota kvittot eller välj en PDF. Vi läser av det och bokför det som är tydligt.</span>
        <span class="small mut" style="margin-top:6px">Kvittot betalades med</span>${pay}
        <div class="kbtns"><label class="btn pri" for="cam">Fota kvitto</label><label class="btn" for="file">Välj fil</label></div>
        <input type="file" id="cam" accept="image/*" capture="environment" hidden><input type="file" id="file" multiple accept="application/pdf,image/*" hidden></div>`
      : h`<label class="drop kdrop" id="drop">
        <span class="big" aria-hidden="true">+</span><b style="font-size:17px">Lägg in kvitto eller faktura</b>
        <span class="small mut">Dra in filer var som helst, eller klicka för att välja. Vi läser av det och bokför det som är tydligt.</span>
        <input type="file" id="file" multiple accept="application/pdf,image/*" hidden></label>
        <div class="acts" style="justify-content:center"><span class="small mut">Kvitton betalades med</span>${pay}</div>`}
    ${k.client.inbound_address ? h`<p class="small mut mailrow" style="margin:-4px 0 0">Kvitton och fakturor på mejl? Vidarebefordra dem till ${addr(k.client.inbound_address)}</p>` : ''}
    <div id="ups" class="stack3" aria-live="polite"></div>

    <section>
      <div class="sect" style="margin-top:6px"><h2 style="margin:0">Frågor från byrån</h2>${open.length ? h`<span class="st review"><i></i>${open.length} väntar på dig</span>` : ''}</div>
      ${open.length ? open.map((q) => h`<form class="qcard" data-q="${q.id}" data-bank="${q.bank_text ? payValue('company_card', q.bank_card_id) : ''}">
          <div class="small mut">${about(q)}${q.document_id ? h` · <a href="${fileLink(q.document_id)}" target="_blank" rel="noopener">Visa underlaget</a>` : ''}</div>
          <p style="margin:8px 0 10px;font-size:16px">${q.text}</p>
          <textarea class="in" name="text" rows="2" placeholder="Skriv ditt svar"></textarea>
          <div class="acts" style="margin-top:10px;justify-content:space-between">
            <label class="btn"><input type="file" name="file" accept="application/pdf,image/*" hidden><span data-fn>Bifoga fil</span></label>
            <button class="btn pri">Skicka svar</button></div>
          <div class="small mut" style="margin-top:6px">${q.asked_by} · ${DAY.format(new Date(q.created_at))}</div></form>`)
        : h`<div class="qcard mut">Inga frågor just nu. Tack!</div>`}
      ${answered.length ? h`<details class="small mut" style="margin-top:4px"><summary>${answered.length} besvarade de senaste två veckorna</summary>
        <div class="stack3" style="margin-top:10px">${answered.map((q) => h`<div class="qcard" style="margin:0"><div class="small mut">${about(q)}</div><div style="color:var(--ink);margin:4px 0">${q.text}</div>
          <div class="ansb"><span class="small mut">Ditt svar:</span> <span style="color:var(--ink)">${q.answer || ''}</span>${q.answer_filename ? h` <span class="chip">${q.answer_filename}</span>` : ''}</div></div>`)}</div></details>` : ''}
    </section>

    <section>
      <div class="sect"><h2 style="margin:0">Skickat</h2><span class="small mut">${month[0].toUpperCase() + month.slice(1)}: ${k.month.documents} inskickade, ${k.month.booked} bokförda</span></div>
      ${k.documents.length ? h`<div class="card klist">${k.documents.map((d) => h`<a class="krow" href="${fileLink(d.id)}" target="_blank" rel="noopener">
          <span><span class="kt">${d.supplier_name || d.filename}</span><span class="small mut">${DAY.format(new Date(d.received_at))}${d.supplier_name ? ` · ${d.filename}` : ''}</span></span>
          <span class="kr">${d.total_ore != null ? h`<span class="num">${money(d.total_ore, d.currency)}</span>` : ''}${d.extraction_status === 'pending' && !d.invoice_status ? h`<span class="st mut"><span class="spin" style="width:9px;height:9px;border-width:1.5px"></span>Läses in</span>` : chip(customerStatus(d))}</span></a>`)}</div>`
        : h`<div class="card empty">Inget skickat än. Börja med ett kvitto från i dag.</div>`}
    </section>
  </div>`);

  const paidWith = () => document.querySelector('input[name=paid]:checked')?.value || paid;
  document.querySelectorAll('input[name=paid]').forEach((r) => (r.onchange = () => localStorage.setItem(payKey, r.value)));
  $('#file').onchange = (e) => customerUpload(clientId, [...e.target.files], 'upload', paidWith());
  if ($('#cam')) $('#cam').onchange = (e) => customerUpload(clientId, [...e.target.files], 'photo', paidWith());

  document.querySelectorAll('form[data-q]').forEach((f) => {
    const fi = f.querySelector('[name=file]');
    fi.onchange = () => { f.querySelector('[data-fn]').textContent = fi.files[0]?.name || 'Bifoga fil'; };
    f.onsubmit = async (e) => {
      e.preventDefault();
      const btn = f.querySelector('button.pri');
      const text = f.querySelector('[name=text]').value.trim();
      const file = fi.files[0];
      if (!text && !file) { toast('Skriv ett svar eller bifoga en fil.'); return; }
      btn.disabled = true;
      try {
        // Ett kvitto till ett kortköp är betalt med kortet köpet syns på.
        const up = file ? await sendFile(clientId, file, 'upload', f.dataset.bank || undefined) : null;
        await api('POST', `/kund/${clientId}/questions/${f.dataset.q}/answer`, { ...(text ? { text } : {}), ...(up ? { documentId: up.documentId } : {}) });
        toast('Tack! Svaret är skickat till byrån.');
        route();
      } catch (err) { fail(err); btn.disabled = false; }
    };
  });

  // Underlag som läses in just nu: titta igen om en stund.
  if (k.documents.some((d) => d.extraction_status === 'pending' && !d.invoice_status)) S.timer = setTimeout(() => location.hash.startsWith('#/kund') && route(), 3000);
}

const readB64 = (f) => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = no; r.readAsDataURL(f); });
/** pay: "bank", "kort:<id>" eller "own_money" (se payOptions). Utan pay gäller bolagets standard. */
async function sendFile(clientId, f, channel, pay) {
  if (f.size > SIZE_LIMIT) throw new Error(`${f.name} är större än 20 MB`);
  return api('POST', `/kund/${clientId}/documents`, { filename: f.name, mime: mimeOf(f), channel, contentBase64: await readB64(f), ...(pay ? payBody(pay) : {}) });
}

async function customerUpload(clientId, files, channel, paidWith) {
  const ups = $('#ups');
  for (const f of files) {
    const row = document.createElement('div');
    row.className = 'qcard krow';
    row.style.margin = '0';
    row.innerHTML = val(h`<span class="kt">${f.name}</span><span class="st mut"><span class="spin" style="width:9px;height:9px;border-width:1.5px"></span>Skickar</span>`);
    ups?.append(row);
    try {
      const r = await sendFile(clientId, f, channel, paidWith);
      row.lastElementChild.outerHTML = val(r.duplicate ? chip(['Fanns redan', 'mut']) : chip(['Mottagen', 'ok']));
    } catch (e) {
      row.lastElementChild.outerHTML = val(chip(['Gick inte', 'block']));
      fail(e);
    }
  }
  setTimeout(() => location.hash.startsWith('#/kund') && route(), 900);
}

/* ---------- Adresser, kopiering och filtyper ---------- */
const addr = (a) => h`<span class="addr">${a}</span><button class="btn ghost sm" type="button" data-copy="${a}">Kopiera</button>`;
document.addEventListener('click', async (e) => {
  const b = e.target.closest?.('[data-copy]');
  if (!b) return;
  try { await navigator.clipboard.writeText(b.dataset.copy); } catch { /* utan https: markera texten för hand */ }
  b.textContent = 'Kopierad';
  setTimeout(() => (b.textContent = 'Kopiera'), 1600);
});
const EXT_MIME = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', heic: 'image/heic', heif: 'image/heif', webp: 'image/webp' };
/** Vissa webbläsare anger ingen filtyp för t.ex. HEIC. Då avgör filändelsen. */
const mimeOf = (f) => f.type || EXT_MIME[f.name.split('.').pop()?.toLowerCase()] || 'application/octet-stream';
const readable = (f) => /^(application\/pdf|image\/)/.test(mimeOf(f));

/* ---------- Dra och släpp var som helst i fönstret ---------- */
/** Vart en släppt fil ska: bolaget på sidan, eller det enda bolaget. */
function dropTarget() {
  const hash = location.hash || '#/';
  let r;
  if ((r = hash.match(/^#\/kund(?:\/([\w-]+))?/))) {
    const c = S.customerOf.find((x) => x.id === (r[1] || S.customerOf[0]?.id));
    return c && { name: c.name, run: (fs) => customerUpload(c.id, fs, 'upload', document.querySelector('input[name=paid]:checked')?.value) };
  }
  const c = (r = hash.match(/^#\/k\/([\w-]+)/)) ? client(r[1]) : S.clients.length === 1 ? S.clients[0] : null;
  return c && { name: c.name, run: (fs) => upload(c.id, fs) };
}
const overlay = document.createElement('div');
overlay.className = 'dropov';
overlay.setAttribute('aria-hidden', 'true');
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
const hideOverlay = () => { dragDepth = 0; overlay.classList.remove('on'); };
window.addEventListener('dragenter', (e) => {
  if (!hasFiles(e) || !S.me) return;
  if (dragDepth++ === 0) {
    const t = dropTarget();
    overlay.innerHTML = val(t ? h`<div><b>Släpp för att lägga in</b><span>Till ${t.name}. Allt tolkas direkt.</span></div>`
      : h`<div><b>Välj bolag först</b><span>Öppna bolaget till vänster och släpp filerna där.</span></div>`);
    if (!overlay.isConnected) document.body.append(overlay);
    overlay.classList.add('on');
  }
});
window.addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = S.me && dropTarget() ? 'copy' : 'none';
});
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) hideOverlay(); });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  hideOverlay();
  const t = S.me && dropTarget();
  if (!t) return toast('Öppna ett bolag först och släpp filerna där.');
  const files = [...e.dataTransfer.files];
  const ok = files.filter(readable);
  if (ok.length < files.length) toast(`${files.length - ok.length} fil${files.length - ok.length === 1 ? '' : 'er'} hoppades över: bara PDF och bilder kan läsas in.`);
  if (ok.length) t.run(ok);
});

/* ---------- Tangentbord ---------- */
document.addEventListener('keydown', (e) => {
  if ($('#dlg').classList.contains('on')) return;
  const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '');
  if (typing && !((e.metaKey || e.ctrlKey) && e.key === 'Enter')) return;
  S.view?.keys?.(e);
});

route();
