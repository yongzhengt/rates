'use strict';

// Must match CURRENCIES in apps-script/Code.gs.
const CURRENCIES = ['JPY', 'MYR', 'USD', 'THB', 'IDR', 'KRW', 'CNY', 'HKD', 'TWD', 'VND', 'PHP', 'INR', 'AUD', 'NZD', 'EUR', 'GBP', 'CHF', 'CAD'];
// YouTrip can't hold these in its wallet, so it charges them at Mastercard's rate.
const MASTERCARD = new Set(['IDR', 'KRW', 'CNY', 'TWD', 'VND', 'PHP', 'INR', 'CAD']);

const $ = id => document.getElementById(id);
const store = { // the money app shares this storage, so every key here starts with "fx."
  get(k, fallback) { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};
const money = (n, currency) => n.toLocaleString('en-SG', { style: 'currency', currency });
const plain = n => n.toLocaleString('en-SG', { maximumSignificantDigits: 7 });
const percent = n => (n * 100).toFixed(2) + '%';

/* ───────────────────────── the rates ───────────────────────── */

const getJson = async url => (await fetch(url, { signal: AbortSignal.timeout(20000) })).json();

async function askSheet(currency, amount) {
  const reply = await getJson(store.get('fx.url', '') + '?' + new URLSearchParams({ currency, amount }));
  return { google: reply.google?.rate ?? null, revolut: reply.revolut?.rate ? revolut(reply.revolut, currency, amount) : null };
}

function revolut({ rate, fee }, currency, amount, when = new Date()) {
  // Its terms charge 1% at weekends, except for ringgit. Add it if the quote left it out.
  if (marketClosed(when) && currency !== 'MYR' && fee < amount * 0.01 - 0.01) fee += amount * 0.01;
  // The fee comes on top of the amount, so shrink the exchange until both fit in it (within 0.003% of exact).
  return { gets: rate * amount * amount / (amount + fee), fee };
}

// Friday 5pm to Sunday 6pm in New York.
function marketClosed(when) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: 'numeric', hourCycle: 'h23' }).formatToParts(when);
  const { weekday, hour } = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return weekday === 'Sat' || (weekday === 'Fri' && hour >= 17) || (weekday === 'Sun' && hour < 18);
}

async function askWise(currency, amount) {
  const { providers } = await getJson('https://api.wise.com/v3/comparisons/?' + new URLSearchParams({ sourceCurrency: 'SGD', targetCurrency: currency, sendAmount: amount }));
  const quote = providers.find(p => p.name === 'Wise')?.quotes[0];
  return { wise: quote ? { gets: quote.receivedAmount, fee: quote.fee } : null, wiseMid: quote?.rate };
}

// YouTrip has no public rate, so its last typed rate is moved by as much as the market has moved since.
function youtrip(currency, amount) {
  const saved = store.get('fx.youtrip', {})[currency];
  if (!saved) return { sub: 'Type its rate below' };
  const source = MARKET.find(k => saved[k] && now[k]); // never compare one source then with the other now
  const rate = (MASTERCARD.has(currency) ? 1e6 / saved.typed : saved.typed) * (source ? now[source] / saved[source] : 1);
  if (now.google && Math.abs(rate / now.google - 1) > 0.05) return { sub: 'The rate you typed is far from Google’s. Check it below.' };
  const age = Date.now() - saved.at;
  const kind = MASTERCARD.has(currency) || (source && age > JUST_TYPED) ? 'Estimate,' : age > 864e5 ? 'Old rate' : 'Rate';
  return { gets: rate * amount, sub: `${kind} typed ${time(saved.at)}` };
}

const MARKET = ['wiseMid', 'google']; // Wise first: it's live, and Google's yuan rate is sometimes off
const JUST_TYPED = 5 * 60e3;

// Keeps the market rate next to a YouTrip rate that was typed just now.
function noteMarket(currency) {
  const all = store.get('fx.youtrip', {}), saved = all[currency];
  if (!saved || Date.now() - saved.at > JUST_TYPED) return;
  for (const k of MARKET) saved[k] ??= now[k];
  store.set('fx.youtrip', all);
}

const time = at => new Date(at).toLocaleString('en-SG', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/* ───────────────────────── the screen ───────────────────────── */

let latest = 0; // answers to anything but the newest question are dropped
let now = {}; // the question on screen and its answers: undefined while loading, null if there's no quote

function refresh() {
  const run = ++latest;
  const amount = $('amount').valueAsNumber, currency = $('currency').value;
  now = { amount, currency };
  render();
  if (!$('amount').validity.valid || !amount) return;
  const show = answers => { if (run === latest) { Object.assign(now, answers); noteMarket(currency); render(); } };
  askSheet(currency, amount).then(show, () => show({ google: null, revolut: null, sheetDown: true }));
  askWise(currency, amount).then(show, () => show({ wise: null }));
}

function render() {
  const { amount, currency, google, wiseMid, sheetDown } = now;
  const valid = $('amount').validity.valid && amount;
  const off = google && wiseMid ? Math.abs(google / wiseMid - 1) : 0;
  const googleOff = off > 0.005; // seen with yuan: compare with the market rate Wise uses instead
  const base = googleOff ? wiseMid : google, baseName = googleOff ? 'market' : 'Google';
  $('ranks').hidden = !valid;
  $('google').textContent = !valid ? 'Enter an amount from S$0.01 to S$1,000,000.'
    : base ? `${googleOff ? 'Market rate from Wise' : 'Google'}: ${money(base * amount, currency)} (S$1 = ${plain(base)} ${currency})`
      : google === null ? 'Google’s rate isn’t available right now.' : 'Checking Google’s rate…';

  const quoted = (name, q) => ({ name, gets: q?.gets, sub: q ? (q.fee ? `After a ${percent(q.fee / amount)} fee` : 'No fee') : q === null ? 'No quote available' : 'Checking…' });
  const rows = [{ name: 'YouTrip', ...youtrip(currency, amount) }, quoted('Revolut', now.revolut), quoted('Wise', now.wise)]
    .sort((a, b) => (b.gets ?? -1) - (a.gets ?? -1));
  const done = now.revolut !== undefined && now.wise !== undefined;
  $('ranks').replaceChildren(...rows.map((row, i) => {
    const li = document.createElement('li');
    const best = done && i === 0 && row.gets;
    li.className = best ? 'best' : '';
    const add = (cls, text) => { const el = li.appendChild(document.createElement('span')); el.className = cls; el.textContent = text; };
    add('name', row.name + (best ? ' · Best' : ''));
    add('gets', row.gets ? money(row.gets, currency) : '–');
    add('sub', row.sub);
    add('gap', row.gets && base ? gap(row.gets / (base * amount) - 1, baseName) : '');
    return li;
  }));

  $('note').textContent = sheetDown ? 'Couldn’t reach your Google Sheet. Check your connection and the sheet link below.'
    : googleOff ? `Google’s rate (S$1 = ${plain(google)} ${currency}) is ${percent(off)} away from the market, so this compares with the market rate Wise uses instead.` : '';
  $('note').hidden = !valid || !$('note').textContent;
}

function gap(diff, baseName) {
  if (Math.abs(diff) < 0.00005) return `Same as ${baseName}`;
  return `${percent(Math.abs(diff))} ${diff < 0 ? 'below' : 'above'} ${baseName}`;
}

function renderYoutrip() {
  const currency = $('currency').value, saved = store.get('fx.youtrip', {})[currency], viaMastercard = MASTERCARD.has(currency);
  $('ytLabel').textContent = viaMastercard ? `1,000,000 ${currency} in S$` : `S$1 in ${currency}`;
  $('yt').value = saved?.typed ?? '';
  $('ytWhen').textContent = saved ? `Last updated ${time(saved.at)}` : 'Not typed in yet';
  $('ytHelp').textContent = viaMastercard
    ? `YouTrip charges ${currency} at Mastercard’s rate. In the calculator, enter 1,000,000 ${currency}, choose SGD as your card currency and set the bank fee to 0. The final rate is set when the payment settles.`
    : 'Copy it from the exchange screen in the YouTrip app.';
  $('ytHelp').textContent += ' After that, the app moves it with the market. Type it again before a big exchange, because YouTrip’s margin can change.';
  $('mastercard').hidden = !viaMastercard;
}

/* ───────────────────────── start ───────────────────────── */

const names = new Intl.DisplayNames('en', { type: 'currency' });
$('currency').append(...CURRENCIES.map(c => new Option(`${c} – ${names.of(c)}`, c)));
$('url').value = store.get('fx.url', '');
$('link').open = !$('url').value;

let typing;
$('amount').addEventListener('input', () => { clearTimeout(typing); typing = setTimeout(refresh, 400); });
$('currency').addEventListener('change', () => { renderYoutrip(); refresh(); });
$('ask').addEventListener('submit', e => { e.preventDefault(); $('amount').blur(); });
$('ytForm').addEventListener('submit', e => {
  e.preventDefault();
  store.set('fx.youtrip', { ...store.get('fx.youtrip', {}), [$('currency').value]: { typed: $('yt').valueAsNumber, at: Date.now() } });
  $('yt').blur();
  renderYoutrip();
  refresh(); // for the market rate at this moment
});
$('linkForm').addEventListener('submit', e => {
  e.preventDefault();
  store.set('fx.url', $('url').value);
  $('link').open = false;
  refresh();
});
// An app on the home screen stays open in the background, so its rates would go stale.
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

renderYoutrip();
refresh();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
