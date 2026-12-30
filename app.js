'use strict';

// Must match CURRENCIES in apps-script/Code.gs. The app opens on the first one.
const CURRENCIES = ['CNY', 'JPY', 'MYR', 'USD', 'THB', 'IDR', 'KRW', 'HKD', 'TWD', 'VND', 'PHP', 'INR', 'AUD', 'NZD', 'EUR', 'GBP', 'CHF', 'CAD'];
// YouTrip can't hold these in its wallet, so it charges them at Mastercard's rate.
const MASTERCARD = new Set(['IDR', 'KRW', 'CNY', 'TWD', 'VND', 'PHP', 'INR', 'CAD']);
// What Wise takes to convert SGD when you pay by card, in %. It doesn't let web apps ask for this.
// shortcut: Wise's fees of 30 Dec 2026, when they change have Code.gs ask api.wise.com/v3/quotes (payOut BALANCE).
const WISE_CARD = { MYR: 0.25, USD: 0.23, THB: 0.5, IDR: 0.27, JPY: 0.27, KRW: 0.47, CNY: 0.23, HKD: 0.23, VND: 0.45, PHP: 0.4, INR: 0.33, AUD: 0.19, NZD: 0.22, EUR: 0.2, GBP: 0.24, CHF: 0.19, CAD: 0.19 };

const $ = id => document.getElementById(id);
const store = { // the money app shares this storage, so every key here starts with "fx."
  get(k, fallback) { try { return JSON.parse(localStorage.getItem(k)) ?? fallback; } catch { return fallback; } },
  set(k, v) { localStorage.setItem(k, JSON.stringify(v)); },
};
const money = (n, currency) => n.toLocaleString('en-SG', { style: 'currency', currency });
const sgd = n => 'S' + money(n, 'SGD');
const percent = n => (n * 100).toFixed(2) + '%';
const day = date => new Date(date).toLocaleDateString('en-SG', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const DAILY = 3 * 3600e3; // how long to keep rates that are new only once a day

/* ───────────────────────── the rates ───────────────────────── */

const getJson = async url => (await fetch(url, { signal: AbortSignal.timeout(20000) })).json();

async function askSheet(currency, amount) {
  const reply = await getJson(store.get('fx.url', '') + '?' + new URLSearchParams({ currency, amount }));
  return { google: reply.google?.rate ?? null, revolut: reply.revolut?.rate ? { ...reply.revolut, amount } : null, sheetAt: Date.now() };
}

// Like wise() and youtrip(), it answers the question on screen: what you get for S$ amount or, when paying, what a price of amount costs in S$.
function revolut(quote, { amount, currency, paying }, when = new Date()) {
  const base = paying ? amount / quote.rate : amount;
  // The quote's fee is only for the amount it was asked about. For others, use Revolut's terms: 1% above S$5,000.
  let fee = base === quote.amount ? quote.fee : Math.max(0, base - 5000) * 0.01;
  // Its terms charge 1% at weekends, except for ringgit. Add it if the quote left it out.
  if (marketClosed(when) && currency !== 'MYR' && fee < base * 0.01 - 0.01) fee += base * 0.01;
  // The fee comes on top of the amount, so shrink the exchange until both fit in it (within 0.003% of exact).
  return { money: paying ? base + fee : quote.rate * base * base / (base + fee), fee: fee / base };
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
  return { wise: quote ? { gets: quote.receivedAmount, fee: quote.fee, amount } : null, wiseMid: quote?.rate, wiseAt: Date.now() };
}

function wise(quote, { amount, currency, paying, wiseMid }) {
  if (paying) {
    const fee = WISE_CARD[currency] / 100;
    return { money: amount / wiseMid / (1 - fee), fee };
  }
  // A transfer's fee has a fixed part, so a saved quote is no use for another amount.
  return quote.amount === amount ? { money: quote.gets, fee: quote.fee / amount } : { why: 'Needs a connection for this amount' };
}

function youtrip({ amount, currency, paying, google, mastercard, waiting, down }) {
  const at = rate => (paying ? amount / rate : rate * amount);
  const farOff = rate => google && Math.abs(rate / google - 1) > 0.05;
  if (MASTERCARD.has(currency)) {
    if (!mastercard) return { sub: waiting.has('mastercard') ? 'Checking…' : 'No rate available' };
    if (farOff(mastercard.rate)) return { sub: 'Mastercard’s rate looks wrong today' };
    return { money: at(mastercard.rate), sub: `Mastercard’s rate of ${day(mastercard.date)}` };
  }
  // YouTrip doesn't publish its own rates, so the last typed one is moved by as much as the market has moved since.
  const saved = store.get('fx.youtrip', {})[currency];
  if (!saved) return { sub: 'Type its rate below' };
  const sources = MARKET.filter(k => saved[k] && now[k]); // never compare one source then with the other now
  const source = sources.find(k => !down.has(k === 'google' ? 'sheet' : 'wise')) ?? sources[0];
  const rate = saved.typed * (source ? now[source] / saved[source] : 1);
  if (farOff(rate)) return { sub: 'The rate you typed is far from Google’s. Check it below.' };
  const age = Date.now() - saved.at;
  const kind = source && age > JUST_TYPED ? 'Estimate,' : age > 864e5 ? 'Old rate' : 'Rate';
  return { money: at(rate), sub: `${kind} typed ${time(saved.at)}` };
}

// Mastercard's own site refuses apps. This public project collects its daily rates; it's unofficial, so it can stop at any time.
async function askMastercard(currency) {
  let kept = store.get('fx.mastercard');
  if (!(Date.now() - kept?.at < DAILY)) { // 200 KB
    try {
      const { curDate, exchangeRateJson } = await getJson('https://raw.githubusercontent.com/cary17/daily-exchange-rates/data/latest/mastercard.json');
      const rows = exchangeRateJson.filter(r => r.baseCur === 'SGD' && MASTERCARD.has(r.transCur));
      kept = { at: Date.now(), date: curDate, inSgd: Object.fromEntries(rows.map(r => [r.transCur, r.rateData])) };
      store.set('fx.mastercard', kept);
    } catch { /* the kept rates stay good for 4 days */ }
  }
  const inSgd = kept?.inSgd[currency], current = Date.now() - Date.parse(kept?.date) < 4 * 864e5;
  return { mastercard: inSgd > 0 && current ? { rate: 1 / inSgd, date: kept.date } : null };
}

// How the newest daily rate compares with the last 30 days, all from one source (central banks' rates).
async function askTrend(currency) {
  const from = new Date(Date.now() - 30 * 864e5).toISOString().slice(0, 10);
  const days = await getJson('https://api.frankfurter.dev/v2/rates?' + new URLSearchParams({ base: 'SGD', quotes: currency, from }));
  const rates = days.map(d => d.rate), newest = rates.at(-1);
  const diff = newest / (rates.reduce((a, b) => a + b, 0) / rates.length) - 1;
  if (rates.length < 20 || !Number.isFinite(diff)) throw new Error('Not enough days.');
  const record = newest === Math.max(...rates) ? 'best' : newest === Math.min(...rates) ? 'worst' : '';
  return { trend: { date: days.at(-1).date, diff, record }, trendAt: Date.now() };
}

const MARKET = ['wiseMid', 'google']; // Wise first: it's live, and Google's yuan rate is sometimes off
const JUST_TYPED = 5 * 60e3;

// Keeps the market rate next to a YouTrip rate that was typed just now.
function noteMarket(currency, answers) {
  const all = store.get('fx.youtrip', {}), saved = all[currency];
  if (!saved || Date.now() - saved.at > JUST_TYPED) return;
  for (const k of MARKET) saved[k] ??= answers[k];
  store.set('fx.youtrip', all);
}

const time = at => new Date(at).toLocaleString('en-SG', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

/* ───────────────────────── the screen ───────────────────────── */

let latest = 0; // answers to anything but the newest question are dropped
let now = {}; // the question on screen, the newest answers to it, which sources we're waiting for and which are down

function refresh() {
  const run = ++latest;
  const amount = $('amount').valueAsNumber, currency = $('currency').value, paying = $('price').checked;
  // Start from the last answers, so there's something to show without a connection.
  now = { ...store.get('fx.last', {})[currency], amount, currency, paying, waiting: new Set(), down: new Set() };
  if (!$('amount').validity.valid || !amount) return render();
  const ask = async (source, question) => {
    now.waiting.add(source);
    const answers = await question.catch(() => null);
    if (run !== latest) return;
    now.waiting.delete(source);
    if (answers) {
      Object.assign(now, answers);
      const all = store.get('fx.last', {});
      store.set('fx.last', { ...all, [currency]: { ...all[currency], ...answers } });
      noteMarket(currency, answers);
    } else now.down.add(source);
    render();
  };
  const asked = paying ? 1000 : amount; // for a price only the rates matter
  ask('sheet', askSheet(currency, asked));
  ask('wise', askWise(currency, asked));
  if (MASTERCARD.has(currency)) ask('mastercard', askMastercard(currency));
  if (!(Date.now() - now.trendAt < DAILY)) ask('trend', askTrend(currency));
  render();
}

function render() {
  const { amount, currency, paying, google, trend, waiting } = now;
  const valid = $('amount').validity.valid && amount;
  const show = n => (paying ? sgd(n) : money(n, currency));
  const googles = paying ? amount / google : google * amount;
  $('ranks').hidden = !valid;
  $('google').textContent = !valid ? (paying ? 'Type the price.' : 'Enter an amount from S$0.01 to S$1,000,000.')
    : google ? `Google: ${show(googles)} (S$1 = ${google.toLocaleString('en-SG', { maximumSignificantDigits: 7 })} ${currency})`
      : waiting.has('sheet') ? 'Checking Google’s rate…' : 'Google’s rate isn’t available right now.';

  const quoted = (name, source, answer) => ({ name, money: answer?.money, sub: waiting.has(source) ? 'Checking…'
    : !answer?.money ? answer?.why ?? 'No quote available'
      : answer.fee ? `${paying ? 'Includes' : 'After'} a ${percent(answer.fee)} fee` : 'No fee' });
  const score = row => (!row.money ? -Number.MAX_VALUE : paying ? -row.money : row.money);
  const rows = [{ name: 'YouTrip', ...youtrip(now) }, quoted('Revolut', 'sheet', now.revolut && revolut(now.revolut, now)), quoted('Wise', 'wise', now.wise && wise(now.wise, now))]
    .sort((a, b) => score(b) - score(a));
  // The market moves more in a day than the apps differ, so rates of different times can't be compared.
  const mixed = Math.abs(now.sheetAt - now.wiseAt) > 3600e3;
  const done = !['sheet', 'wise', 'mastercard'].some(s => waiting.has(s));
  $('ranks').replaceChildren(...rows.map((row, i) => {
    const li = document.createElement('li');
    const best = done && !mixed && i === 0 && row.money;
    li.className = best ? 'best' : '';
    const add = (cls, text) => { const el = li.appendChild(document.createElement('span')); el.className = cls; el.textContent = text; };
    add('name', row.name + (best ? ' · Best' : ''));
    add('gets', row.money ? show(row.money) : '–');
    add('sub', row.sub);
    add('gap', row.money && google && done && !mixed ? gap(row.money / googles - 1, paying) : '');
    return li;
  }));

  $('trend').hidden = !valid || !trend;
  if (trend) $('trend').textContent = `Rate on ${day(trend.date)}: ${Math.abs(trend.diff) < 0.0005 ? 'about the same as' : `${percent(Math.abs(trend.diff))} ${trend.diff > 0 ? 'better' : 'worse'} than`} the 30-day average${trend.record && `, and the ${trend.record} in 30 days`}.`;
  $('note').textContent = done ? warning(now, mixed) : '';
  $('note').hidden = !valid || !$('note').textContent;
}

function warning({ currency, google, wiseMid, sheetAt, wiseAt, down }, mixed) {
  const noBest = mixed ? ' No app is marked best, because the rates are from different times.' : '';
  if (down.has('sheet') && down.has('wise')) {
    if (!sheetAt && !wiseAt) return `No connection, and no saved rates for ${currency} yet.`;
    return `No connection. These rates are from ${time(Math.min(sheetAt ?? Infinity, wiseAt ?? Infinity))}.${noBest}`;
  }
  if (down.has('sheet')) return 'Couldn’t reach your Google Sheet. ' + (sheetAt ? `Google’s and Revolut’s rates are from ${time(sheetAt)}.${noBest}` : 'Check your connection and the sheet link below.');
  if (down.has('wise') && wiseAt) return `Couldn’t reach Wise. Its rate is from ${time(wiseAt)}.${noBest}`;
  const off = google && wiseMid ? Math.abs(google / wiseMid - 1) : 0;
  return off > 0.005 ? `Google’s ${currency} rate is ${percent(off)} away from the market rate Wise uses, so it may be wrong. The order above isn’t affected.` : '';
}

function gap(diff, paying) {
  if (Math.abs(diff) < 0.00005) return 'Same as Google';
  const [less, more] = paying ? ['less than', 'more than'] : ['below', 'above'];
  return `${percent(Math.abs(diff))} ${diff < 0 ? less : more} Google`;
}

function renderMode() {
  const currency = $('currency').value, paying = $('price').checked;
  $('amountLabel').textContent = paying ? 'It costs' : 'I have';
  $('symbol').textContent = paying ? new Intl.NumberFormat('en-SG', { style: 'currency', currency }).formatToParts(0).find(p => p.type === 'currency').value : 'S$';
  $('amount').setAttribute('aria-label', paying ? `Price in ${names.of(currency)}` : 'Amount in Singapore dollars');
  $('amount').max = paying ? '' : 1e6;
  $('currencyLabel').textContent = paying ? 'In' : 'I want';
  $('title').textContent = paying ? 'What you pay' : 'What you get';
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
$('currency').addEventListener('change', () => { renderMode(); renderYoutrip(); refresh(); });
let other = ''; // what's typed in the mode that isn't on screen
$('mode').addEventListener('change', () => {
  [$('amount').value, other] = [other, $('amount').value];
  renderMode();
  refresh();
  if (!$('amount').value) $('amount').focus();
});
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

renderMode();
renderYoutrip();
refresh();
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');
