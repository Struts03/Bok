// Bok: konsultens arbetsyta. Ingen byggsteg, bara moduler i webbläsaren.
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
    headers: { 'content-type': 'application/json', 'x-bok': '1' },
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
function ask({ title, text, fields = [], ok = 'OK', danger = false }) {
  return new Promise((resolve) => {
    const ov = $('#dlg');
    $('#dlgb').innerHTML = val(h`<form class="stack3" id="dlgf">
      <h2>${title}</h2>${text ? h`<p class="mut small" style="margin:0">${text}</p>` : ''}
      ${fields.map((f) => h`<label class="f">${f.label}${f.options
        ? h`<select class="in" name="${f.name}">${f.options.map((o) => h`<option value="${o[0]}" ${o[0] === f.value ? new Raw('selected') : ''}>${o[1]}</option>`)}</select>`
        : h`<input class="in" name="${f.name}" value="${f.value ?? ''}" ${f.required ? new Raw('required') : ''} inputmode="${f.inputmode ?? 'text'}">`}</label>`)}
      <div class="acts" style="justify-content:flex-end"><button type="button" class="btn" data-x>Avbryt</button><button class="btn ${danger ? 'danger' : 'pri'}">${ok}</button></div></form>`);
    ov.classList.add('on');
    const close = (v) => { ov.classList.remove('on'); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') close(null); };
    document.addEventListener('keydown', onKey);
    $('#dlgb [data-x]').onclick = () => close(null);
    $('#dlgf').onsubmit = (e) => { e.preventDefault(); close(Object.fromEntries(new FormData(e.target))); };
    ($('#dlgb input,#dlgb select') || $('#dlgb .pri'))?.focus();
  });
}

/* ---------- Ordlista ---------- */
const REASON = {
  DUPLICATE_CERTAIN: 'Dubblett', WRONG_BUYER: 'Fel mottagare', PERIOD_LOCKED: 'Låst period', BANK_DETAILS_CHANGED: 'Nytt bankgiro',
  SUM_MISMATCH: 'Summan går inte ihop', MISSING_INVOICE_FIELDS: 'Uppgifter saknas', EXTRACTION_UNCERTAIN_PHOTO: 'Osäker tolkning (foto)',
  EXTRACTION_UNCERTAIN: 'Osäker tolkning', UNKNOWN_SUPPLIER: 'Ny leverantör', NO_RULE: 'Ingen regel', RULE_NOT_AUTO: 'Regeln föreslår bara',
  VAT_DEVIATION: 'Avvikande moms', MULTIPLE_VAT_RATES: 'Flera momssatser', FOREIGN_CURRENCY: 'Utländsk valuta', CREDIT_NOTE: 'Kreditfaktura',
  OVER_CLIENT_LIMIT: 'Över klientens gräns', OVER_RULE_LIMIT: 'Över regelns gräns', AMOUNT_ANOMALY: 'Ovanligt belopp', POSSIBLE_DUPLICATE: 'Möjlig dubblett',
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
const MODE = { shadow: 'Skugga', suggest: 'Föreslår', auto: 'Automatisk', paused: 'Pausad' };
const chip = ([label, cls]) => h`<span class="st ${cls}"><i></i>${label}</span>`;
const fmtField = (name, v, cur) => {
  if (v == null || v === '') return '–';
  if (name.endsWith('Ore')) return money(Number(v), cur);
  if (name === 'vatRates') return String(v).split(',').map((x) => `${x.replace('.', ',')} %`).join(', ');
  return v;
};

/* ---------- Tillstånd och routing ---------- */
const S = { me: null, clients: [], sel: 0, view: null };
const go = (hash) => { if (location.hash === hash) route(); else location.hash = hash; };
window.addEventListener('hashchange', route);
const client = (id) => S.clients.find((c) => c.id === id);

async function route() {
  const hash = location.hash || '#/';
  if (hash === '#/logga-in') return renderLogin();
  if (!S.me) {
    try { const me = await api('GET', '/me'); S.me = me.user; S.clients = me.clients; } catch { return; }
  }
  const m = (re) => hash.match(re);
  let r;
  try {
    if ((r = m(/^#\/k\/([\w-]+)\/f\/([\w-]+)$/))) await viewInvoice(r[1], r[2]);
    else if ((r = m(/^#\/k\/([\w-]+)\/u\/([\w-]+)$/))) await viewDocument(r[1], r[2]);
    else if ((r = m(/^#\/k\/([\w-]+)\/underlag$/))) await viewDocuments(r[1]);
    else if ((r = m(/^#\/k\/([\w-]+)\/leverantorer$/))) await viewSuppliers(r[1]);
    else await viewQueue();
  } catch (e) {
    if (e.message !== 'Inte inloggad') shell(h`<div class="card"><h2>Det gick inte att visa sidan</h2><p class="err">${e.message}</p></div>`);
  }
}

async function refreshMe() {
  const me = await api('GET', '/me');
  S.me = me.user; S.clients = me.clients;
}

function shell(content, active = location.hash) {
  const open = S.clients.reduce((n, c) => n + c.open_invoices + c.open_documents, 0);
  const nl = (href, label, extra = '') => h`<a class="nl ${active === href || active.startsWith(href + '/') ? 'on' : ''}" href="${href}"><span>${label}</span>${extra}</a>`;
  $('#root').innerHTML = val(h`<div class="app">
    <nav class="side" aria-label="Huvudmeny">
      <div class="brand"><i></i><span>Bok</span></div>
      <div class="grp">Dagligt arbete</div>
      ${nl('#/', 'Att göra', open ? h`<b>${open}</b>` : '')}
      <div class="grp">Klienter</div>
      ${S.clients.map((c) => h`
        ${nl(`#/k/${c.id}/underlag`, c.name, c.open_invoices + c.open_documents ? h`<b>${c.open_invoices + c.open_documents}</b>` : '')}
        ${active.startsWith(`#/k/${c.id}`) ? nl(`#/k/${c.id}/leverantorer`, h`<span class="mut" style="padding-left:10px">Leverantörer och regler</span>`) : ''}`)}
      <div class="who"><span class="who-name">${S.me.name}<br></span><button class="back" data-act="logout">Logga ut</button></div>
    </nav>
    <main id="main" tabindex="-1">${content}</main></div>`);
  $('[data-act=logout]').onclick = async () => { await api('POST', '/auth/logout'); S.me = null; go('#/logga-in'); };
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
async function viewQueue() {
  const [q, ov] = await Promise.all([api('GET', '/queue'), api('GET', '/overview')]);
  const items = q.items;
  const autoPct = ov.invoices ? Math.round((ov.auto / ov.invoices) * 100) : 0;
  const n = items.length + q.documents.length;
  shell(h`<div class="fadein">
    <div class="top"><div><h1>Att göra</h1><div class="sub">${n ? `${items.length} fakturor och ${q.documents.length} underlag behöver dig` : 'Inget väntar på dig just nu'}</div></div>
      <div class="tools"><span class="live"><i></i>Tolkning och bokning är igång</span></div></div>
    <div class="kpis">
      <div class="card kpi"><div class="n">${ov.documents}</div><div class="l">Underlag in</div><div class="c">senaste 30 dagarna</div></div>
      <div class="card kpi"><div class="n">${autoPct}<small> %</small></div><div class="l">Gick automatiskt</div><div class="c">${ov.auto} av ${ov.invoices} fakturor</div></div>
      <div class="card kpi"><div class="n">${ov.booked}</div><div class="l">Bokförda</div><div class="c">${krShort.format(ov.booked_ore / 100)} kr</div></div>
      <div class="card kpi"><div class="n">${ov.open}</div><div class="l">Väntar på granskning</div><div class="c">${ov.blocked ? `varav ${ov.blocked} blockerade` : 'inga blockerade'}</div></div>
    </div>
    ${items.length ? h`<div class="card scroll" style="padding:4px 8px"><table class="stack" id="qt">
      <thead><tr><th>Leverantör</th><th class="hideM">Klient</th><th>Faktura</th><th class="num">Belopp</th><th>Varför</th><th>Status</th></tr></thead>
      <tbody>${items.map((x, i) => h`<tr class="row ${i === S.sel ? 'sel' : ''}" data-i="${i}" data-href="#/k/${x.client_id}/f/${x.id}">
        <td data-l="Leverantör"><b style="font-weight:500">${x.supplier_name || 'Okänd säljare'}</b></td>
        <td data-l="Klient" class="hideM mut">${x.client_name}</td>
        <td data-l="Faktura">${x.invoice_no}<div class="small mut">${x.invoice_date}</div></td>
        <td data-l="Belopp" class="num">${money(x.total_ore, x.currency)}</td>
        <td data-l="Varför"><div class="reasons">${(x.reasons || []).slice(0, 3).map((c) => h`<span class="chip">${REASON[c] || c}</span>`)}${x.booking_state === 'needs_human' || x.booking_state === 'failed' ? h`<span class="chip">Bokningen misslyckades</span>` : ''}</div></td>
        <td data-l="Status">${chip(STATUS[x.status] || [x.status, 'mut'])}</td></tr>`)}</tbody></table></div>
      <div class="hint"><span><kbd>J</kbd> <kbd>K</kbd> flytta</span><span><kbd>↵</kbd> öppna</span></div>`
      : h`<div class="card empty">Inga fakturor att granska. Det som är säkert har bokförts automatiskt.</div>`}
    ${q.documents.length ? h`<div class="sect"><h2>Underlag som behöver dig</h2><span class="small mut">Tolkningen var inte säker på vad det är</span></div>
      <div class="card scroll" style="padding:4px 8px"><table class="stack"><thead><tr><th>Fil</th><th class="hideM">Klient</th><th>Typ</th><th>Orsak</th></tr></thead>
      <tbody>${q.documents.map((d) => h`<tr class="row" data-href="#/k/${d.client_id}/u/${d.id}"><td data-l="Fil">${d.filename}<div class="small mut">${when(d.received_at)}</div></td>
        <td data-l="Klient" class="hideM mut">${d.client_name}</td><td data-l="Typ">${DOCTYPE[d.doc_type] || '–'}</td><td data-l="Orsak" class="small">${d.extraction_note || ''}</td></tr>`)}</tbody></table></div>` : ''}
  </div>`, '#/');
  document.querySelectorAll('tr[data-href]').forEach((tr) => (tr.onclick = () => go(tr.dataset.href)));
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

/* ---------- PDF med markeringar ---------- */
async function renderPdf(el, url, boxes) {
  el.innerHTML = '<span class="spin"></span>';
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
      for (const b of boxes.filter((x) => x.page === p && x.bbox)) {
        const d = document.createElement('div');
        d.className = 'box';
        d.dataset.f = b.name;
        const [x0, y0, x1, y1] = b.bbox;
        Object.assign(d.style, { left: `${x0 * scale - 3}px`, top: `${y0 * scale - 3}px`, width: `${(x1 - x0) * scale + 6}px`, height: `${(y1 - y0) * scale + 6}px` });
        wrap.append(d);
      }
      el.append(wrap);
    }
  } catch (e) {
    el.innerHTML = val(h`<p class="mut small">Kunde inte visa filen: ${e.message}</p>`);
  }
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
function fieldRows(fields, cur) {
  const by = new Map();
  for (const f of fields) by.set(f.name, [...(by.get(f.name) || []), f]);
  const names = [...by.keys()].sort((a, b) => FIELD_ORDER.indexOf(a) - FIELD_ORDER.indexOf(b));
  return names.map((name) => {
    const fs = by.get(name);
    const agree = new Set(fs.map((f) => f.value)).size === 1;
    const src = fs.some((f) => f.bbox);
    const conf = Math.min(...fs.map((f) => Number(f.confidence)));
    return h`<div class="fld ${src ? 'src' : ''}" data-f="${name}" title="${fs.map((f) => `${METHOD[f.method] || f.method}: ${f.source_text ?? f.sourceText ?? ''}`).join('\n')}">
      <span class="k">${FIELD[name] || name}</span>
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
  const p = t.proposals[t.proposals.length - 1];
  const reasons = p?.reasons || [];
  const checks = (p?.checks || []).slice().sort((a, b) => ({ fail: 0, warn: 1, ok: 2 })[a.level] - ({ fail: 0, warn: 1, ok: 2 })[b.level]);
  const okCount = checks.filter((c) => c.level === 'ok').length;
  const lines = p?.lines || [];
  const reviewable = inv.status === 'awaiting_review';
  const decidable = ['awaiting_review', 'awaiting_customer', 'blocked', 'extracted'].includes(inv.status);
  const booking = t.bookings[t.bookings.length - 1];
  const c = client(clientId);

  shell(h`<div class="fadein">
    <button class="back" data-act="back">← Att göra</button>
    <div class="top"><div><h1>${inv.supplier_name || 'Okänd säljare'}</h1>
      <div class="sub">${inv.kind === 'credit_note' ? 'Kreditfaktura' : 'Faktura'} ${inv.invoice_no} · ${c?.name ?? ''} · ${inv.invoice_date}</div></div>
      <div class="tools">${chip(STATUS[inv.status] || [inv.status, 'mut'])}<span class="kpi"><span class="n" style="font-size:24px">${money(Number(inv.total_ore), inv.currency)}</span></span></div></div>
    <div class="detail">
      <div class="pdfw" id="pdf" aria-label="Originalet"></div>
      <div class="stack3">
        ${reasons.length ? h`<div class="card"><h2>${reasons.some((r) => BLOCKING.has(r)) ? 'Blockerad' : 'Därför behöver den dig'}</h2>
          <ul class="chk">${checks.filter((x) => x.level !== 'ok').map((x) => h`<li><span class="ic ${x.level}">${x.level === 'fail' ? '!' : '·'}</span><span>${x.message}</span></li>`)}</ul>
          ${okCount ? h`<details class="small mut" style="margin-top:8px"><summary>${okCount} kontroller godkända</summary><ul class="chk" style="margin-top:6px">${checks.filter((x) => x.level === 'ok').map((x) => h`<li><span class="ic ok">✓</span><span>${x.message}</span></li>`)}</ul></details>` : ''}
          <div class="acts" style="margin-top:12px">${actionsFor(reasons, inv, clientId)}</div></div>` : ''}

        <div class="card"><div class="sect" style="margin:0 0 6px"><h2 style="margin:0">Utläst ur underlaget</h2><span class="small mut">Peka på ett fält för att se var det står</span></div>
          <div id="flds">${fieldRows(t.fields, inv.currency)}</div></div>

        <div class="card"><h2>Kontering</h2>
          ${lines.length ? h`<table class="ver"><thead><tr><th>Konto</th><th class="num">Debet</th><th class="num">Kredit</th></tr></thead>
            <tbody>${lines.map((l) => h`<tr><td>${l.account}</td><td class="num">${l.debitOre ? kr.format(l.debitOre / 100) : ''}</td><td class="num">${l.creditOre ? kr.format(l.creditOre / 100) : ''}</td></tr>`)}</tbody></table>
            <div class="small mut" style="margin-top:6px">${p.rule_version ? `Från leverantörens regel, version ${p.rule_version} (${MODE[p.rule_mode] || p.rule_mode})` : ''}</div>`
          : h`<p class="mut small" style="margin:0">Ingen regel för leverantören. Ange kostnadskonto när du godkänner.</p>`}
          ${reviewable ? h`<div class="acts" style="margin-top:14px">
            <label class="f" style="width:150px">Kostnadskonto<input class="in" id="acct" inputmode="numeric" placeholder="${lines[0]?.account ?? 't.ex. 6110'}"></label>
            <button class="btn pri" data-act="approve" style="align-self:end">Godkänn och bokför <kbd style="background:transparent;color:inherit">⌘↵</kbd></button>
            <button class="btn danger" data-act="reject" style="align-self:end">Avvisa</button></div>`
          : decidable ? h`<div class="acts" style="margin-top:14px"><button class="btn danger" data-act="reject">Avvisa</button></div>` : ''}
        </div>

        ${booking ? h`<div class="card"><h2>Bokning i ${c?.ledger_connected ? 'Fortnox' : 'huvudboken'}</h2>
          <p style="margin:0">${booking.state === 'booked' ? h`Bokförd${booking.ledger_ref?.givenNumber ? h` som leverantörsfaktura ${booking.ledger_ref.givenNumber}` : ''}.` : h`Läge: ${booking.state}`}
          <span class="small mut">Vårt id ${booking.marker}</span></p>${booking.last_error ? h`<p class="err">${booking.last_error}</p>` : ''}</div>` : ''}

        <div class="card"><h2>Händelser</h2><ul class="chain">${t.log.map((e) => h`<li class="${/block|fail|reject/.test(e.action) ? 'warn' : ''}"><b style="font-weight:500">${e.action}</b> <span class="mut small">${e.actor} · ${when(e.at)}</span></li>`)}</ul>
          <p class="small mut" style="margin:0">Original: ${t.document.filename}</p></div>
      </div></div></div>`, `#/k/${clientId}/underlag`);

  renderPdf($('#pdf'), `/clients/${clientId}/documents/${t.document.id}/file`, t.fields.filter((f) => f.bbox).map((f) => ({ name: f.name, page: f.page, bbox: f.bbox })))
    .then(() => linkHighlights($('#flds')));
  linkHighlights($('#flds'));

  const act = async (name, fn) => {
    const btn = document.querySelector(`[data-act="${name}"]`);
    if (btn) btn.disabled = true;
    try { await fn(); } catch (e) { fail(e); } finally { if (btn) btn.disabled = false; }
  };
  const approve = () => act('approve', async () => {
    const a = $('#acct')?.value.trim();
    await api('POST', `/clients/${clientId}/proposals/${p.id}/approve`, { expectedVersion: inv.version, ...(a ? { account: Number(a) } : {}) });
    toast(a && lines[0] && Number(a) !== lines[0].account ? `Godkänd med konto ${a}. Ändringen är noterad för regelgranskning.` : 'Godkänd. Bokförs nu.');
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
  const d = await api('GET', `/clients/${clientId}/documents`);
  shell(h`<div class="fadein">
    <div class="top"><div><h1>${c.name}</h1><div class="sub">Org.nr ${c.orgnr} · ${c.ledger_connected ? 'Kopplad till Fortnox' : 'Inte kopplad till Fortnox'}</div></div>
      <div class="tools">${!c.ledger_connected ? h`<a class="btn" href="/oauth/fortnox/start?clientId=${clientId}">Koppla Fortnox</a>` : ''}<a class="btn" href="#/k/${clientId}/leverantorer">Leverantörer och regler</a></div></div>
    <label class="drop" id="drop"><span class="big">+</span><b>Släpp fakturor här</b><span class="small mut">PDF eller bild. Allt tolkas direkt, och det som är säkert bokförs.</span>
      <input type="file" id="file" multiple accept="application/pdf,image/*" hidden></label>
    <div class="sect"><h2>Underlag</h2><span class="small mut">${d.items.length} senaste</span></div>
    ${d.items.length ? h`<div class="card scroll" style="padding:4px 8px"><table class="stack"><thead><tr><th>Fil</th><th>Typ</th><th>Faktura</th><th class="num">Belopp</th><th>Läge</th></tr></thead>
      <tbody>${d.items.map((x) => h`<tr class="row" data-href="${x.invoice_id ? `#/k/${clientId}/f/${x.invoice_id}` : `#/k/${clientId}/u/${x.id}`}">
        <td data-l="Fil">${x.filename}<div class="small mut">${when(x.received_at)}</div></td><td data-l="Typ">${DOCTYPE[x.doc_type] || '–'}</td>
        <td data-l="Faktura">${x.supplier_name ? h`${x.supplier_name} <span class="mut">${x.invoice_no}</span>` : '–'}</td>
        <td data-l="Belopp" class="num">${x.total_ore == null ? '' : money(x.total_ore)}</td>
        <td data-l="Läge">${x.invoice_status ? chip(STATUS[x.invoice_status] || [x.invoice_status, 'mut']) : chip(EXTRACTION[x.extraction_status] || [x.extraction_status, 'mut'])}</td></tr>`)}</tbody></table></div>`
      : h`<div class="card empty">Inga underlag än.</div>`}</div>`, `#/k/${clientId}/underlag`);
  document.querySelectorAll('tr[data-href]').forEach((tr) => (tr.onclick = () => go(tr.dataset.href)));
  const drop = $('#drop');
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); upload(clientId, [...e.dataTransfer.files]); };
  $('#file').onchange = (e) => upload(clientId, [...e.target.files]);
  S.view = null;
}

const SIZE_LIMIT = 20 * 1024 * 1024;
async function upload(clientId, files) {
  for (const f of files) {
    if (f.size > SIZE_LIMIT) { toast(`${f.name} är större än 20 MB`); continue; }
    toast(`Tolkar ${f.name}…`);
    try {
      const b64 = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = no; r.readAsDataURL(f); });
      const r = await api('POST', `/clients/${clientId}/documents?extract=now`, { filename: f.name, mime: f.type || 'application/pdf', channel: 'upload', contentBase64: b64 });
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
          <div class="acts" style="margin-top:12px"><button class="btn" data-act="reextract">Tolka om</button></div></div>
        ${sources.length ? h`<div class="card"><h2>Det som gick att läsa</h2><div id="flds">${fieldRows(sources.map((s) => ({ ...s, source_text: s.sourceText })), 'SEK')}</div></div>` : ''}
      </div></div></div>`, `#/k/${clientId}/underlag`);
  renderPdf($('#pdf'), `/clients/${clientId}/documents/${id}/file`, sources.filter((s) => s.bbox)).then(() => $('#flds') && linkHighlights($('#flds')));
  $('[data-act=back]').onclick = () => (history.length > 1 ? history.back() : go('#/'));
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
async function viewSuppliers(clientId) {
  const c = client(clientId);
  const s = await api('GET', `/clients/${clientId}/suppliers`);
  const me = S.me.id;
  shell(h`<div class="fadein">
    <div class="top"><div><h1>Leverantörer och regler</h1><div class="sub">${c?.name} · En regel blir automatisk först när en kollega godkänt den</div></div>
      <div class="tools"><button class="btn" data-act="new-sup">Ny leverantör</button></div></div>
    ${s.items.length ? h`<div class="card scroll" style="padding:4px 8px"><table class="stack"><thead><tr><th>Leverantör</th><th>Bankgiro</th><th>Regel</th><th>Läge</th><th class="num">Bokförda</th><th></th></tr></thead>
      <tbody>${s.items.map((x) => {
        const v = x.versions.find((y) => y.mode !== 'auto' || y.approved_at);
        const pending = v && !v.approved_at;
        return h`<tr><td data-l="Leverantör"><b style="font-weight:500">${x.name}</b><div class="small mut">${x.orgnr}</div></td>
          <td data-l="Bankgiro">${x.bankgiro || '–'}${x.bank_details_verified_at ? h`<div class="small mut">kontrollerat</div>` : ''}</td>
          <td data-l="Regel">${v ? h`Konto ${v.account}, moms ${String(v.vat_rate).replace('.', ',')} %${v.limit_ore ? h`<div class="small mut">högst ${money(v.limit_ore)}</div>` : ''}<div class="small mut">v${v.version} av ${v.proposed_by_name}${v.approved_by_name ? `, godkänd av ${v.approved_by_name}` : ''}</div>` : h`<span class="mut">Ingen regel</span>`}</td>
          <td data-l="Läge">${v ? chip([MODE[v.mode], v.mode === 'auto' ? 'ok' : v.mode === 'paused' ? 'mut' : 'review']) : ''}</td>
          <td data-l="Bokförda" class="num">${x.booked}</td>
          <td data-l=""><div class="acts" style="justify-content:flex-end">
            ${pending ? h`<button class="btn" data-act="approve-rule" data-id="${v.id}" ${v.proposed_by === me ? new Raw('disabled title="Du föreslog regeln. En kollega måste godkänna den."') : ''}>Godkänn som automatisk</button>` : ''}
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
  $('[data-act=new-sup]').onclick = async () => {
    const r = await ask({ title: 'Ny leverantör', ok: 'Lägg upp', fields: [{ name: 'name', label: 'Namn', required: true }, { name: 'orgnr', label: 'Org.nr', required: true }, { name: 'bankgiro', label: 'Bankgiro' }] });
    if (!r) return;
    try { await api('POST', `/clients/${clientId}/suppliers`, { name: r.name, orgnr: r.orgnr, ...(r.bankgiro ? { bankgiro: r.bankgiro } : {}) }); route(); } catch (e) { fail(e); }
  };
  S.view = null;
}

/* ---------- Tangentbord ---------- */
document.addEventListener('keydown', (e) => {
  if ($('#dlg').classList.contains('on')) return;
  const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '');
  if (typing && !((e.metaKey || e.ctrlKey) && e.key === 'Enter')) return;
  S.view?.keys?.(e);
});

route();
