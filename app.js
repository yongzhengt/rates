'use strict';

// Must match CURRENCIES in apps-script/Code.gs. The app opens on the first one.
const CURRENCIES = ['CNY', 'JPY', 'MYR', 'USD', 'THB', 'IDR', 'KRW', 'HKD', 'TWD', 'VND', 'PHP', 'INR', 'AUD', 'NZD', 'EUR', 'GBP', 'CHF', 'CAD'];
// YouTrip can't hold these in its wallet, so it charges them at Mastercard's rate.
const MASTERCARD = new Set(['IDR', 'KRW', 'CNY', 'TWD', 'VND', 'PHP', 'INR', 'CAD']);

const $ = id => document.getElementById(id);
const store = { // the money app shares this storage, so every key here starts with "fx."
  get(k, fallback) { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};
const money = (n, currency) => n.toLocaleString('en-SG', { style: 'currency', currency });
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

function youtrip(currency, amount) {
  const farOff = rate => now.google && Math.abs(rate / now.google - 1) > 0.05;
  if (MASTERCARD.has(currency)) {
    const { mastercard } = now;
    if (!mastercard) return { sub: mastercard === null ? 'No rate available' : 'Checking…' };
    if (farOff(mastercard.rate)) return { sub: 'Mastercard’s rate looks wrong today' };
    const day = new Date(mastercard.date).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    return { gets: mastercard.rate * amount, sub: `Mastercard’s rate of ${day}` };
  }
  // YouTrip doesn't publish its own rates, so the last typed one is moved by as much as the market has moved since.
  const saved = store.get('fx.youtrip', {})[currency];
  if (!saved) return { sub: 'Type its rate below' };
  const source = MARKET.find(k => saved[k] && now[k]); // never compare one source then with the other now
  const rate = saved.typed * (source ? now[source] / saved[source] : 1);
  if (farOff(rate)) return { sub: 'The rate you typed is far from Google’s. Check it below.' };
  const age = Date.now() - saved.at;
  const kind = source && age > JUST_TYPED ? 'Estimate,' : age > 864e5 ? 'Old rate' : 'Rate';
  return { gets: rate * amount, sub: `${kind} typed ${time(saved.at)}` };
}

// Mastercard's own site refuses apps. This public project collects its daily rates; it's unofficial, so it can stop at any time.
async function askMastercard(currency) {
  let kept = store.get('fx.mastercard');
  if (!(Date.now() - kept?.at < 3 * 3600e3)) { // 200 KB, and new only once a day
    const { curDate, exchangeRateJson } = await getJson('https://raw.githubusercontent.com/cary17/daily-exchange-rates/data/latest/mastercard.json');
    const rows = exchangeRateJson.filter(r => r.baseCur === 'SGD' && MASTERCARD.has(r.transCur));
    kept = { at: Date.now(), date: curDate, inSgd: Object.fromEntries(rows.map(r => [r.transCur, r.rateData])) };
    store.set('fx.mastercard', kept);
  }
  const inSgd = kept.inSgd[currency], current = Date.now() - Date.parse(kept.date) < 4 * 864e5;
  return { mastercard: inSgd > 0 && current ? { rate: 1 / inSgd, date: kept.date } : null };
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
  if (MASTERCARD.has(currency)) askMastercard(currency).then(show, () => show({ mastercard: null }));
}

function render() {
  const { amount, currency, google, wiseMid, sheetDown } = now;
  const valid = $('amount').validity.valid && amount;
  $('ranks').hidden = !valid;
  $('google').textContent = !valid ? 'Enter an amount from S$0.01 to S$1,000,000.'
    : google ? `Google: ${money(google * amount, currency)} (S$1 = ${google.toLocaleString('en-SG', { maximumSignificantDigits: 7 })} ${currency})`
      : google === null ? 'Google’s rate isn’t available right now.' : 'Checking Google’s rate…';

  const quoted = (name, q) => ({ name, gets: q?.gets, sub: q ? (q.fee ? `After a ${percent(q.fee / amount)} fee` : 'No fee') : q === null ? 'No quote available' : 'Checking…' });
  const rows = [{ name: 'YouTrip', ...youtrip(currency, amount) }, quoted('Revolut', now.revolut), quoted('Wise', now.wise)]
    .sort((a, b) => (b.gets ?? -1) - (a.gets ?? -1));
  const done = now.revolut !== undefined && now.wise !== undefined && (now.mastercard !== undefined || !MASTERCARD.has(currency));
  $('ranks').replaceChildren(...rows.map((row, i) => {
    const li = document.createElement('li');
    const best = done && i === 0 && row.gets;
    li.className = best ? 'best' : '';
    const add = (cls, text) => { const el = li.appendChild(document.createElement('span')); el.className = cls; el.textContent = text; };
    add('name', row.name + (best ? ' · Best' : ''));
    add('gets', row.gets ? money(row.gets, currency) : '–');
    add('sub', row.sub);
    add('gap', row.gets && google ? gap(row.gets / (google * amount) - 1) : '');
    return li;
  }));

  const off = google && wiseMid ? Math.abs(google / wiseMid - 1) : 0;
  $('note').textContent = sheetDown ? 'Couldn’t reach your Google Sheet. Check your connection and the sheet link below.'
    : off > 0.005 ? `Google’s ${currency} rate is ${percent(off)} away from the market rate Wise uses, so it may be wrong. The order above isn’t affected.` : '';
  $('note').hidden = !valid || !$('note').textContent;
}

function gap(diff) {
  if (Math.abs(diff) < 0.00005) return 'Same as Google';
  return `${percent(Math.abs(diff))} ${diff < 0 ? 'below' : 'above'} Google`;
}

function renderYoutrip() {
  const currency = $('currency').value, saved = store.get('fx.youtrip', {})[currency], viaMastercard = MASTERCARD.has(currency);
  $('ytForm').hidden = $('ytWhen').hidden = viaMastercard;
  $('ytLabel').textContent = `S$1 in ${currency}`;
  $('yt').value = saved?.typed ?? '';
  $('ytWhen').textContent = saved ? `Last updated ${time(saved.at)}` : 'Not typed in yet';
  $('ytHelp').textContent = viaMastercard
    ? `You can’t exchange ${currency} in the YouTrip app. It converts at Mastercard’s rate when you pay, so this uses Mastercard’s newest daily rate. The final rate is set when the payment settles, so it can differ a little.`
    : 'Copy it from the exchange screen in the YouTrip app. After that, the app moves it with the market. Type it again before a big exchange, because YouTrip’s margin can change.';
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
