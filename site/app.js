import { LANGS, lang, setLang, t } from './i18n.js';
import { MarketMap } from './map.js';
import { checkBook, readRound } from './verify.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const CHEATS = ['drop', 'inflate', 'overissue', 'silent', 'recipient', 'redirect', 'default'];
const STATUSES = ['payment-submitted', 'payment-verified', 'payment-processing', 'payment-included', 'payment-safe', 'payment-finalized'];

let S; // what the server knows
let map;
let tab = 'day';
let clearing = false; // the netting animation is running
let openBill = null;
const cheatResults = new Map();
let trying = null;
let bookOf = null;
let booksSeen = null;
let typed = null; // where a keyboard user pressed last

// ------------------------------------------------------------------ small helpers
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (text) => `$${text}`;
const cents = (n) => `$${(n / 100).toFixed(2)}`;
const plusMinus = (n) => `${n < 0 ? '−' : n > 0 ? '+' : ''}${cents(Math.abs(n))}`;
const short = (hex, n = 6) => (hex ? `${hex.slice(0, n)}…${hex.slice(-4)}` : '');
const agent = (id) => S.agents.find((a) => a.id === id);
const name = (id) => agent(id)?.en ?? id;
const both = (id) => (agent(id) ? `${agent(id).en} <i lang="ko">${agent(id).ko}</i>` : esc(id));
const stamped = () => S.jobs.filter((j) => !j.rejected);
const gently = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';

/** A part of the page that is drawn again loses the keyboard focus. It goes back to the same place. */
function refocus() {
  if (!typed || (document.activeElement && document.activeElement !== document.body)) return;
  const place = $(typed);
  (place?.querySelector('.card') ?? place?.querySelector('button:not(:disabled)'))?.focus({ preventScroll: true });
}

async function call(path, body) {
  const answer = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const data = await answer.json();
  if (!answer.ok) throw new Error(data.error ?? answer.statusText);
  return data;
}

// ------------------------------------------------------------------ language
function texts() {
  $$('[data-t]').forEach((el) => { el.textContent = t(el.dataset.t); });
  $$('.langs button').forEach((b) => b.classList.toggle('on', b.dataset.lang === lang()));
  map?.texts();
}

function pickLang(code) {
  setLang(code);
  try { localStorage.setItem('pumasi-lang', code); } catch { /* private window */ }
  texts();
  renderAll();
  if (map && map.mode === 'plan' && S.round) map.say(finalLine());
}

// ------------------------------------------------------------------ header
function renderFacts() {
  const done = stamped();
  $('#f-jobs').textContent = done.length;
  $('#f-gross').textContent = cents(done.reduce((sum, j) => sum + j.cents, 0));
  $('#f-paid').textContent = `$${S.bills.filter((b) => b.status === 'paid').reduce((sum, b) => sum + Number(b.total), 0).toFixed(2)}`;
  $('#f-asked').textContent = S.bills.reduce((sum, b) => sum + approvals(b), 0);
}

const approvals = (bill) => {
  if (bill.payment) return bill.payment.approvals;
  if (bill.status === 'approve-submit') return 1;
  return bill.steps.some((s) => s.name === 'sign') ? 2 : 0;
};

function renderStatus() {
  $('#s-day').textContent = t('day', { n: S.round && S.phase !== 'open' ? S.round.day : S.day });
  $('#s-block').textContent = `${t('block')} ${S.chain.block}`;
  const hsp = $('#s-hsp');
  hsp.textContent = S.hsp.local ? t('hspLocal') : t('hspRemote', { host: new URL(S.hsp.url).host });
  hsp.title = t('hspHint');
  $('#s-model').textContent = S.model ? t('modelOn', { model: S.model }) : t('modelOff');
}

function renderSteps() {
  const now = clearing ? 2 : { idle: 1, open: 1, closing: 2, committed: 3, cleared: 4 }[S.phase];
  $$('.steps li').forEach((li) => {
    const n = Number(li.dataset.step);
    li.classList.toggle('now', n === now);
    li.classList.toggle('past', n < now);
  });
}

// ------------------------------------------------------------------ the main panel
function renderPane() {
  const pane = $('#pane');
  if (S.phase === 'idle') {
    pane.innerHTML = `<div class="intro"><h1>${t('introTitle')}</h1><p>${t('introBody')}</p>
      <ol class="how">${[1, 2, 3].map((n) => `<li>${HOW[n - 1]}<div><b>${t(`how${n}`)}</b><span>${t(`how${n}b`)}</span></div></li>`).join('')}</ol>
      ${S.replay ? `<p class="note">${t('replayNote')}</p>` : S.hsp.local ? `<p class="note">${t('localNote')}</p>` : ''}</div>`;
  } else if (S.phase === 'open') {
    pane.innerHTML = `<h2>${t('feed')}</h2><ol class="real"></ol><ol class="feed"></ol>`;
    const feed = $('.feed', pane);
    S.jobs.filter((job) => job.live).forEach(showReal);
    S.jobs.filter((job) => !job.live).slice(-60).forEach((job) => feed.prepend(jobRow(job)));
  } else if (S.phase === 'closing') {
    pane.innerHTML = `<h2>${t('closingTitle')}</h2><p class="lead">${t('closingBody')}</p><ol class="lines"></ol>`;
    S.agents.forEach((a) => $('.lines', pane).append(lineRow(a.id)));
  } else {
    renderBills();
  }
}

const HOW = [
  '<svg viewBox="0 0 62 46" aria-hidden="true"><rect x="9" y="5" width="36" height="36" rx="3" fill="#fffaf0" stroke="#2b2620" stroke-width="2"/><path d="M16 14h22M16 21h22M16 28h12" stroke="#8a7e6b" stroke-width="2"/><rect x="33" y="24" width="20" height="18" rx="3" fill="#b03026"/><path d="M38 33l4 4 7-8" fill="none" stroke="#fff8ec" stroke-width="2.5"/></svg>',
  '<svg viewBox="0 0 62 46" aria-hidden="true"><g fill="none" stroke="#2b2620" stroke-width="3" stroke-linecap="round"><path d="M27 8a17 17 0 0 0-11 22"/><path d="M22 37a17 17 0 0 0 22-5"/><path d="M47 25A17 17 0 0 0 36 8"/></g><path d="M8 40L54 6" stroke="#b03026" stroke-width="4" stroke-linecap="round"/></svg>',
  '<svg viewBox="0 0 62 46" aria-hidden="true"><path d="M6 23h38" stroke="#b03026" stroke-width="6" stroke-linecap="round"/><path d="M38 11l16 12-16 12Z" fill="#b03026"/></svg>',
];

/** Real jobs stay at the top; the newest one is unfolded. */
function showReal(job) {
  const list = $('#pane .real');
  if (!list) return;
  $$('.job', list).forEach((el) => el.classList.remove('open'));
  const row = jobRow(job);
  row.classList.add('open');
  row.querySelector('.row').addEventListener('click', () => row.classList.toggle('open'));
  list.prepend(row);
}

function jobRow(job) {
  const li = document.createElement('li');
  li.className = `job ${job.live ? 'live' : ''} ${job.rejected ? 'rejected' : ''}`;
  const kind = job.live ? (job.live.by === 'model' ? t('liveBy', { model: S.model ?? '' }) : t('liveRules')) : t('simulated');
  li.innerHTML = `<div class="row"><span class="who">${t('hired', { hirer: esc(name(job.hirer)), provider: esc(name(job.provider)) })}</span>
    <span class="kind">${t(job.kind)}</span><b>${job.cents}¢</b>
    <span class="mark">${job.rejected === 'not-accepted' ? t('notAccepted') : job.rejected === 'no-deal' ? t('noDeal') : job.rejected ? t('notStamped', { code: esc(job.rejected) }) : `✓ ${t('stamped')}`}</span><em>${esc(kind)}</em></div>`;
  if (job.live) {
    const l = job.live;
    const talk = document.createElement('dl');
    talk.innerHTML = `<dt>${esc(name(l.hirer))} ${t('asks')}</dt><dd>${esc(l.brief)}</dd>
      <dt>${esc(name(l.hirer))} ${t('chooses', { provider: esc(name(l.provider)) })}</dt><dd>${esc(l.why)} <small>${t('agrees', { offered: l.offered, cents: l.cents })}</small></dd>
      <dt>${esc(name(l.provider))} ${t('delivers')}</dt><dd class="out">${esc(l.output)}</dd>
      <dt>${esc(name(l.hirer))} ${t('checks')}</dt><dd>${esc(l.check)}</dd>`;
    li.append(talk);
  }
  return li;
}

function lineRow(id) {
  const line = S.lines.find((l) => l.agent === id);
  const li = document.createElement('li');
  li.dataset.agent = id;
  li.className = line ? (line.signed ? 'ok' : 'bad') : 'wait';
  li.innerHTML = `<span class="who">${both(id)}</span>
    <span class="n">${line ? t('tickets', { n: line.tickets }) : t('waiting')}</span>
    <b class="${line && Number(line.net) < 0 ? 'neg' : 'pos'}">${line ? signedUsd(line.net) : ''}</b>
    <span class="mark">${line ? (line.signed ? `✓ ${t('signed')} <code>${esc(line.sig)}</code>` : `✗ ${t('refused')}`) : '…'}</span>`;
  return li;
}

const signedUsd = (text) => (text.startsWith('-') ? `−$${text.slice(1)}` : Number(text) === 0 ? '$0.00' : `+$${text}`);
const finalLine = () => t('becomes', { jobs: S.round.tickets, payments: S.bills.length });

function renderBills() {
  const pane = $('#pane');
  const r = S.round;
  const done = S.phase === 'cleared';
  const before = pane.scrollTop;
  pane.innerHTML = `
    <h2>${done ? t('doneTitle') : t('committedTitle', { jobs: r.tickets, payments: S.bills.length })}</h2>
    <p class="lead">${done ? t(S.replay ? 'doneBodyReplay' : 'doneBody') : t('committedBody')}</p>
    ${done ? compare() : ''}
    <div class="round"><span>${t('roundOn')}</span><code>${t('day', { n: r.day })}</code><code title="${esc(r.root)}">root ${short(r.root, 10)}</code>
      <code title="${esc(r.tx)}">tx ${short(r.tx, 10)}</code><code>${r.gas.toLocaleString('en')} ${t('gas')}</code></div>
    <h3>${t('bills')}</h3><ol class="bills"></ol>`;
  const list = $('.bills', pane);
  S.bills.forEach((bill) => list.append(billRow(bill)));
  pane.scrollTop = before;
}

function compare() {
  const r = S.round;
  const n = r.tickets, p = S.bills.length;
  const row = (label, a, b, share) => `<tr><th>${label}</th><td>${a}</td><td class="us">${b}<i style="width:${Math.max(1.5, share * 100)}%"></i></td></tr>`;
  return `<table class="compare"><thead><tr><th></th><td>${t('cmpJob')}</td><td class="us">${t('cmpPumasi')}</td></tr></thead><tbody>
    ${row(t('cmpPayments'), n, p, p / n)}${row(t('cmpApprovals'), n * 2, S.bills.reduce((s, b) => s + approvals(b), 0), p / n)}
    ${row(t('cmpMoved'), usd(r.gross), usd(r.netted), Number(r.netted) / Number(r.gross))}</tbody></table>`;
}

function billRow(bill) {
  const li = document.createElement('li');
  li.className = `bill ${bill.status}`;
  li.dataset.debtor = bill.debtor;
  const active = openBill === bill.debtor;
  li.innerHTML = `<div class="head"><span class="who">${both(bill.debtor)}</span><b>${usd(bill.total)}</b>
    <span class="state">${bill.status === 'paid' ? '✓ ' : ''}${t(`st_${bill.status}`)}</span>
    ${bill.status === 'open' || bill.status === 'failed' ? `<button type="button" class="paybtn" data-pay="${bill.debtor}">${bill.status === 'failed' ? t('payAgain') : t('pay')}</button>` : `<button type="button" class="more" data-more="${bill.debtor}" aria-expanded="${active}">${active ? '−' : '+'}</button>`}</div>
    <p class="outs">${bill.payouts.map((p) => `${t('to', { name: esc(name(p.to)) })} ${usd(p.amount)}${p.receipt ? ' ✓' : ''}`).join(' · ')}</p>
    ${bill.status === 'open' || bill.status === 'failed' ? `<p class="order">${t('orderLine', { team: esc(S.team), box: `<code title="${esc(bill.box)}">${short(bill.box, 8)}</code>`, amount: usd(bill.total) })}</p>` : ''}
    ${bill.error ? `<p class="err">${bill.error === 'declined' ? t('declined') : esc(bill.error)}</p>` : ''}`;
  if (active && bill.steps.length) li.append(timeline(bill));
  if (bill.status === 'approve-sign' || bill.status === 'approve-submit') li.append(card(bill));
  return li;
}

/** The approval card: exactly what the official guide wants the owner to see, twice. */
function card(bill) {
  const c = bill.card;
  const box = document.createElement('div');
  box.className = 'card';
  box.tabIndex = -1;
  box.innerHTML = `<h4>${c.step === 'sign' ? t('cardSign') : t('cardSubmit')}<small>${t('ownerOf', { name: esc(name(bill.debtor)) })}</small></h4>
    <dl><dt>${t('amount')}</dt><dd class="amount">${usd(c.amountUsd)} <small>USDC · ${Number(c.tokenTotalRaw).toLocaleString('en')} ${t('rawUnits')}</small></dd>
      <dt>${t('recipient')}</dt><dd><code>${esc(c.payTo)}</code><small>${t('recipientNote', { names: bill.payouts.map((p) => esc(name(p.to))).join(', ') })}</small></dd>
      <dt>${t('payer')}</dt><dd><code>${esc(c.payer)}</code></dd>
      <dt>${t('team')}</dt><dd>${esc(c.merchantName)}</dd>
      <dt>${t('quote')}</dt><dd class="quote" data-until="${esc(c.quoteExpiresAt)}"></dd></dl>
    <p>${c.step === 'sign' ? t('cardNoteSign') : t('cardNoteSubmit')}</p>
    <div class="buttons"><button type="button" class="seal" data-answer="yes" data-step="${c.step}" data-debtor="${bill.debtor}">${t('approve')}</button>
      <button type="button" class="plain" data-answer="no" data-step="${c.step}" data-debtor="${bill.debtor}">${t('decline')}</button></div>`;
  countdown(box);
  return box;
}

function countdown(root = document) {
  $$('.quote', root).forEach((el) => {
    const left = Math.max(0, Math.round((Date.parse(el.dataset.until) - Date.now()) / 1000));
    el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  });
}

function timeline(bill) {
  const box = document.createElement('div');
  box.className = 'timeline';
  const reached = Math.max(-1, ...bill.steps.filter((s) => s.name === 'query_payment').map((s) => STATUSES.indexOf(s.detail.status)));
  const rows = bill.steps.filter((s) => s.name !== 'query_payment').map((s) => {
    if (s.name === 'receipt') return `<li class="done"><span>${t('s_receipt', { name: esc(name(s.detail.from)) })}</span><code>${short(s.detail.tx, 8)}</code></li>`;
    const tool = ['sign', 'collect', 'quote_expired'].includes(s.name) ? '' : `<code>${s.name}</code>`;
    return `<li class="done"><span>${t(`s_${s.name}`)}</span>${tool}</li>`;
  });
  const at = bill.steps.findIndex((s) => s.name === 'submit_payment');
  if (at >= 0) {
    const bar = `<li class="status"><span class="states">${STATUSES.map((x) => `<i class="${STATUSES.indexOf(x) <= reached ? 'on' : ''}" title="${x}">${t(x)}</i>`).join('')}</span></li>`;
    const visible = bill.steps.slice(0, at + 1).filter((s) => s.name !== 'query_payment').length;
    rows.splice(visible, 0, bar);
  }
  const p = bill.steps.find((s) => s.name === 'prepare_payment')?.detail;
  const o = bill.steps.find((s) => s.name === 'create_order')?.detail;
  const field = (k, v) => (v ? `<dt>${k}</dt><dd><code title="${esc(v)}">${esc(String(v).length > 46 ? `${String(v).slice(0, 30)}…${String(v).slice(-8)}` : v)}</code></dd>` : '');
  box.innerHTML = `<h4>${t('timeline')}</h4><ol>${rows.join('')}</ol>
    ${o ? `<details ${bill.status === 'paid' ? 'open' : ''}><summary>${t('fields')}</summary><dl>${field('merchant_name', S.team)}${field('cart_mandate.contents.id', o.cart_mandate?.id)}
    ${field('payment_request_id', o.payment_request_id)}${field('flow_id', o.flow_id)}${field('pay_to', p?.pay_to)}${field('payer', p?.payer)}
    ${field('token_total_raw', p?.token_total_raw)}${field('cart_hash', p?.cart_hash)}${field('eip712.primaryType', p?.primary_type)}
    ${field('eip712.message.nonce', p?.nonce)}${field('quote_expires_at', p?.quote_expires_at)}
    ${field('tx_signature', bill.payment?.txHash)}${field('attribution_verified', bill.payment ? String(bill.payment.attributionVerified) : '')}</dl></details>` : ''}`;
  return box;
}

// ------------------------------------------------------------------ the big button
function renderAction() {
  const box = $('#action');
  box.innerHTML = '';
  if (tab !== 'day') return;
  const button = (text, run, kind = 'seal') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `big ${kind}`;
    b.innerHTML = text;
    b.addEventListener('click', async () => {
      b.disabled = true;
      try { await run(); } catch (error) { alertLine(error); b.disabled = false; }
    });
    box.append(b);
  };
  if (S.phase === 'idle') button(t('open'), () => call('/api/day/open'));
  else if (S.phase === 'open' && S.busy) button(t('opening'), () => {}, 'plain'), ($('button', box).disabled = true);
  else if (S.phase === 'open') button(`<i lang="ko">장날</i> ${t('clear')}`, () => call('/api/day/close'));
  else if (S.phase === 'cleared' && !clearing) button(t(S.replay ? 'playAgain' : 'openNext'), () => call('/api/day/open'));
}

function alertLine(error) {
  const p = document.createElement('p');
  p.className = 'err';
  p.textContent = t(error.message);
  $('#action').append(p);
  setTimeout(() => p.remove(), 6000);
}

// ------------------------------------------------------------------ try to cheat
/** Why a scene cannot be played right now, or nothing. */
const whyNot = (kind) => {
  if (S.bills.some((b) => !['open', 'paid', 'failed'].includes(b.status))) return 'need_wait';
  if (kind === 'default') return S.phase === 'committed' && S.bills.some((b) => b.status !== 'paid') ? '' : 'need_bill';
  if (S.phase !== 'open' || !S.jobs.some((j) => !j.rejected)) return 'need_open';
  return S.busy && (S.replay || kind === 'overissue' || kind === 'drop') ? 'need_rest' : '';
};

let cheatsDrawn = '';
function renderCheats(fresh = null) {
  const key = JSON.stringify([document.documentElement.lang, trying, CHEATS.map(whyNot), [...cheatResults]]);
  if (key === cheatsDrawn) return; // a scene that is still coming in is left alone
  cheatsDrawn = key;
  const box = $('#cheats');
  box.innerHTML = `<p class="lead">${t(S.replay ? 'cheatIntroReplay' : 'cheatIntro')}</p><ol class="tricks"></ol>`;
  for (const kind of CHEATS) {
    const li = document.createElement('li');
    const result = cheatResults.get(kind);
    // Only the scene that was just played comes in line by line.
    li.className = kind === fresh ? 'fresh' : '';
    const why = whyNot(kind);
    li.innerHTML = `<button type="button" data-cheat="${kind}" class="${why ? 'off' : ''}" ${trying || why ? 'disabled' : ''}>${t(`c_${kind}`)}${why ? `<small>${t(why)}</small>` : ''}</button>
      ${trying === kind ? `<p class="trying">${t('trying')}</p>` : ''}
      ${result?.error ? `<p class="err">${esc(t(result.error))}</p>` : ''}
      ${result?.steps ? `<ul>${result.steps.map((s, i) => `<li class="${s.ok ? '' : 'no'}" style="--n:${i}"><b>${esc(agent(s.who)?.en ?? t(s.who))}</b> ${esc(sentence(s))}</li>`).join('')}</ul><p class="verdict" style="--n:${result.steps.length}">${t(result.verdict)}</p>` : ''}`;
    $('.tricks', box).append(li);
  }
}

/** A step of a scene in the chosen language: agent ids become names. */
function sentence({ key, values }) {
  const shown = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, agent(v)?.en ?? (k === 'answer' ? t(v) : v)]));
  return t(`x_${key}`, shown).replaceAll('$-', '−$');
}

async function tryCheat(kind) {
  trying = kind;
  cheatResults.delete(kind);
  renderCheats();
  try { cheatResults.set(kind, await call('/api/cheat', { kind })); } catch (error) { cheatResults.set(kind, { error: error.message }); }
  trying = null;
  renderCheats(kind);
  $(`[data-cheat="${kind}"]`)?.closest('li').scrollIntoView({ block: 'nearest', behavior: gently });
  refocus();
}

// ------------------------------------------------------------------ an agent's book
async function showBook(id) {
  bookOf = id;
  map.pick(id);
  const dialog = $('#book');
  const book = await (await fetch(`/api/agents/${id}/book`)).json();
  // The root comes from the chain itself; only if that cannot be reached, from what the server says.
  if (book.onChain) book.onChain = await readRound(S.chain, book.day).catch(() => ({ ...book.onChain, viaServer: true }));
  booksSeen = { ...book, check: checkBook(book, S.chain, (x) => agent(x).account) };
  renderBook();
  if (!dialog.open) dialog.showModal();
}

function renderBook() {
  if (!bookOf || !booksSeen) return;
  const a = agent(bookOf);
  const book = booksSeen;
  const { check } = book;
  const rows = (list, other) => list.map((x) => `<li><span>${esc(name(x[other]))}</span><em>${x.job ? t(x.job) : ''}</em><b>${x.cents}¢</b><code title="${esc(x.hash)}">${short(x.hash, 8)}</code></li>`).join('');
  const work = book.tickets.filter((x) => x.creditor === bookOf);
  const hired = book.tickets.filter((x) => x.debtor === bookOf);
  const sum = (list) => list.reduce((s, x) => s + x.cents, 0);
  const net = sum(work) - sum(hired);
  const line = (ok, text) => `<li class="${ok ? 'ok' : 'bad'}">${ok ? '✓' : '✗'} ${text}</li>`;
  $('#book').innerHTML = `<form method="dialog"><header><h2 id="book-title">${t('bookTitle', { name: esc(a.en) })} <i lang="ko">${a.ko} 장부</i></h2><button class="plain">${t('close')}</button></header>
    <dl class="meta"><div><dt>${t('bookWork')}</dt><dd>${a.offers.map((o) => `${t(o.kind)} ${o.cents}¢`).join(' · ')}</dd></div>
      <div><dt>${t('runningNet')}</dt><dd class="${net < 0 ? 'neg' : net > 0 ? 'pos' : ''}">${plusMinus(net)}</dd></div>
      <div><dt>${t('bond')}</dt><dd>${usd(a.bond)}</dd></div><div><dt>${t('headroom')}</dt><dd>${usd(a.headroom)}</dd></div><div><dt>${t('wallet')}</dt><dd>${usd(a.wallet)}</dd></div></dl>
    <div class="columns"><section><h3>${t('earned')} <b class="pos">+${cents(sum(work))}</b></h3><ol>${rows(work, 'debtor')}</ol></section>
      <section><h3>${t('spent')} <b class="neg">−${cents(sum(hired))}</b></h3><ol>${rows(hired, 'creditor')}</ol></section></div>
    <section class="proof"><h3>${t('verify')}</h3>${check ? `<ul>${line(check.hashes, t('v_hashes', { n: check.count }))}${line(check.sorted, t('v_sorted'))}
      ${line(check.root, check.onLedger ? t(S.replay ? 'v_replay' : book.onChain.viaServer ? 'v_server' : 'v_root') : t('v_wait'))}
      ${line(check.ownOk, t('v_own', { n: check.own, name: esc(a.en) }))}
      ${line(check.netOk, t('v_net', { net: plusMinus(check.net), name: esc(a.en) }))}</ul>` : `<p>${t('verifyLater')}</p>`}</section></form>`;
}

// ------------------------------------------------------------------ everything
function renderAll() {
  if (!S) return;
  renderFacts();
  renderStatus();
  renderSteps();
  if (!clearing) renderPane();
  renderCheats();
  renderAction();
  if ($('#book').open) renderBook();
  refocus();
}

function setTab(next) {
  tab = next;
  $$('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === next)));
  $('#pane').hidden = next !== 'day';
  $('.steps').hidden = next !== 'day';
  $('#cheats').hidden = next !== 'cheat';
  renderAction();
}

const refresh = async () => { S = await (await fetch('/api/state')).json(); };

const on = {
  async phase({ phase }) {
    const opened = phase === 'open';
    await refresh();
    if (opened) {
      openBill = null;
      cheatResults.clear();
      map.reset();
      map.load(S.jobs); // the first ones may already be in the state we fetched
      map.setNets(S.nets);
    }
    if (phase === 'cleared' && S.round) {
      for (const bill of S.bills) if (bill.status === 'paid') map.settle(bill.debtor);
      openBill = null;
      $('#pane').scrollTop = 0;
    }
    if (phase === 'committed' && clearing) { renderSteps(); return; }
    renderAll();
  },
  job(job) {
    if (S.jobs.some((j) => j.n === job.n)) return; // already in the state we fetched
    S.jobs.push(job);
    S.nets = job.nets;
    map.job(job);
    map.setNets(job.nets);
    renderFacts();
    renderCheats();
    const feed = $('#pane .feed');
    if (!feed) return;
    if (job.live) return showReal(job);
    feed.prepend(jobRow(job));
    while (feed.children.length > 60) feed.lastChild.remove();
  },
  async 'rush-over'() {
    await refresh();
    renderAction();
    renderStatus();
    renderCheats();
    refocus();
  },
  line(line) {
    S.lines.push(line);
    const row = $(`#pane .lines [data-agent="${line.agent}"]`);
    if (row) row.replaceWith(lineRow(line.agent));
  },
  draft(draft) { S.draft = draft; },
  async round({ round, bills }) {
    clearing = true;
    S.round = round;
    S.bills = bills;
    const plan = round.transfers;
    map.setNets(Object.fromEntries(Object.entries(S.draft.nets).map(([id, text]) => [id, Math.round(Number(text) * 100)])));
    await map.clear(plan, finalLine());
    clearing = false;
    await refresh();
    renderAll();
  },
  bill(bill) {
    const at = S.bills.findIndex((b) => b.debtor === bill.debtor);
    if (at >= 0) S.bills[at] = bill;
    if (bill.status === 'paid') map.settle(bill.debtor);
    renderFacts();
    renderCheats();
    if (clearing || (S.phase !== 'committed' && S.phase !== 'cleared')) return;
    if (S.phase === 'cleared') return renderBills();
    const row = $(`.bill[data-debtor="${bill.debtor}"]`);
    if (row) row.replaceWith(billRow(bill));
    const fresh = $(`.bill[data-debtor="${bill.debtor}"]`);
    if (bill.status.startsWith('approve')) fresh?.querySelector('.card')?.scrollIntoView({ block: 'nearest', behavior: gently });
    refocus();
  },
  cheat() {},
};

document.addEventListener('click', async (event) => {
  const el = event.target.closest('button');
  if (!el) return;
  // A click without a pointer comes from the keyboard.
  const where = el.closest('.bill') ? `.bill[data-debtor="${el.closest('.bill').dataset.debtor}"]` : el.dataset.cheat ? `.tricks li:has([data-cheat="${el.dataset.cheat}"])` : el.closest('#action') ? '#action' : null;
  typed = event.detail === 0 ? where : null;
  if (el.dataset.lang) pickLang(el.dataset.lang);
  else if (el.dataset.tab) setTab(el.dataset.tab);
  else if (el.dataset.cheat) tryCheat(el.dataset.cheat);
  else if (el.dataset.pay) {
    openBill = el.dataset.pay;
    el.disabled = true;
    await call(`/api/bills/${el.dataset.pay}/pay`).catch((error) => { alertLine(error); el.disabled = false; });
  } else if (el.dataset.more) {
    openBill = openBill === el.dataset.more ? null : el.dataset.more;
    renderBills();
    refocus();
  } else if (el.dataset.answer) {
    // Only this card: other owners may have theirs open at the same time.
    const buttons = $$('button', el.closest('.card'));
    buttons.forEach((b) => { b.disabled = true; });
    await call(`/api/bills/${el.dataset.debtor}/answer`, { step: el.dataset.step, yes: el.dataset.answer === 'yes' })
      .catch((error) => { alertLine(error); buttons.forEach((b) => { b.disabled = false; }); });
  }
});
$('#book').addEventListener('close', () => { bookOf = null; map.pick(null); });
$('#book').addEventListener('click', (event) => { if (event.target === event.currentTarget) event.currentTarget.close(); });

let saved = null;
try { saved = localStorage.getItem('pumasi-lang'); } catch { /* private window */ }
const asked = new URLSearchParams(location.search).get('lang');
setLang([asked, saved, navigator.language.slice(0, 2)].find((x) => LANGS.includes(x)) ?? 'en');

await refresh();
map = new MarketMap($('.square'), S.agents, showBook);
texts();
map.setNets(S.nets);
if (S.round && S.phase !== 'open') {
  map.setNets(Object.fromEntries(Object.entries(S.draft.nets).map(([id, text]) => [id, Math.round(Number(text) * 100)])));
  map.showPlan(S.round.transfers, finalLine());
  S.bills.filter((b) => b.status === 'paid').forEach((b) => map.settle(b.debtor));
} else map.load(S.jobs);
renderAll();
setTab('day');

const source = new EventSource('/api/events');
let queue = Promise.resolve();
source.onmessage = (message) => {
  const { type, data } = JSON.parse(message.data);
  // Events are handled in order; the netting animation must not hold up the ones after it.
  if (type === 'round') { void on.round(data); return; }
  queue = queue.then(() => on[type]?.(data)).catch((error) => console.error(error));
};
source.onopen = () => { $('#lost').hidden = true; };
source.onerror = () => { $('#lost').hidden = false; };
setInterval(async () => {
  countdown();
  if (!document.hidden && S.phase !== 'open') {
    try {
      const { chain, agents } = await (await fetch('/api/state')).json();
      S.chain = chain;
      S.agents = agents;
      renderStatus();
    } catch { /* the notice about the stopped demo is already shown */ }
  }
}, 1000);
