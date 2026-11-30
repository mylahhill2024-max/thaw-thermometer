// THAW Telethon thermometer - secure backend (Vercel serverless function).
// Credentials live ONLY in Vercel environment variables, never in the web page.

const E = process.env;
const CLASSY = 'https://api.classy.org/2.0';
const JOT = E.JOTFORM_REGION === 'eu' ? 'https://eu-api.jotform.com' : 'https://api.jotform.com';
const MARKERS = (E.TEST_MARKERS || '[test]').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

let token = { v: null, exp: 0 };
const lastGood = { classy: null, jotform: null }; // survives temporary outages
let cache = { t: 0, body: null };
// Per warm function instance: avoid refetching all submissions for every screen poll.
const JOTFORM_CACHE_MS = 5 * 60 * 1000;
const JOTFORM_BACKOFF_MS = 15 * 60 * 1000;
let jotformNextFetch = 0;
let jotformPending = null;
let jotformResult = null;

function jotformRateLimit(response) {
  const retry = response.headers.get('retry-after');
  const seconds = retry == null ? NaN : Number(retry);
  const retryAt = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : Date.parse(retry);
  jotformNextFetch = Math.max(Date.now() + JOTFORM_BACKOFF_MS, retryAt || 0);
  return new Error('Jotform rate limited; requests paused until ' + new Date(jotformNextFetch).toISOString());
}

const num = v => {
  const n = parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const isTest = obj => MARKERS.some(m => JSON.stringify(obj).toLowerCase().includes(m));

async function classyToken() {
  if (token.v && Date.now() < token.exp) return token.v;
  const r = await fetch('https://api.classy.org/oauth2/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'client_credentials', client_id: E.CLASSY_CLIENT_ID, client_secret: E.CLASSY_CLIENT_SECRET })
  });
  if (!r.ok) throw new Error('GoFundMe Pro login failed: ' + r.status);
  const j = await r.json();
  token = { v: j.access_token, exp: Date.now() + ((j.expires_in || 3600) - 300) * 1000 };
  return token.v;
}

async function getClassy() {
  const tk = await classyToken();
  const seen = new Map(); // transaction id -> amount (prevents double counting)
  let page = 1, last = 1;
  do {
    const r = await fetch(`${CLASSY}/campaigns/${E.CLASSY_CAMPAIGN_ID}/transactions?per_page=100&page=${page}`, {
      headers: { Authorization: 'Bearer ' + tk }
    });
    if (r.status === 401) token = { v: null, exp: 0 };
    if (!r.ok) throw new Error('GoFundMe Pro error ' + r.status);
    const j = await r.json();
    last = j.last_page || 1;
    for (const t of j.data || []) {
      if (String(t.status).toLowerCase() !== 'success') continue; // skips pending/failed/refunded/canceled
      if (t.is_test || t.test_mode || isTest([t.billing_first_name, t.billing_last_name, t.comment, t.member_name])) continue;
      const gross = num(t.total_gross_amount ?? t.purchase_amount ?? t.raw_final_price);
      const net = Math.max(0, gross - num(t.refunded_amount));
      seen.set(t.id, net);
    }
    page++;
  } while (page <= last && page < 200);
  return { total: [...seen.values()].reduce((a, b) => a + b, 0), count: seen.size };
}

async function getJotform() {
  const seen = new Map(); // submission id -> pledge amount
  const amountField = (E.PLEDGE_FIELD_NAME || 'pledgeAmount').toLowerCase();
  const doneField = (E.FULFILLED_FIELD_NAME || 'fulfilled').toLowerCase();
  for (let offset = 0; offset < 20000; offset += 1000) {
    const r = await fetch(`${JOT}/form/${E.JOTFORM_FORM_ID}/submissions?limit=1000&offset=${offset}`, {
      headers: { APIKEY: E.JOTFORM_API_KEY }
    });
    if (r.status === 429) throw jotformRateLimit(r);
    if (!r.ok) throw new Error('Jotform error ' + r.status);
    const payload = await r.json();
    // Jotform may report API errors in a successful HTTP response.
    if (Number(payload.responseCode) === 429) throw jotformRateLimit(r);
    if (payload.responseCode && Number(payload.responseCode) !== 200) {
      throw new Error('Jotform error ' + payload.responseCode);
    }
    if (!Array.isArray(payload.content)) throw new Error('Jotform returned invalid submissions');
    const rows = payload.content;
    for (const s of rows) {
      if (s.status !== 'ACTIVE') continue; // skips deleted/archived
      const answers = Object.values(s.answers || {});
      if (isTest(answers.map(a => a.answer))) continue;
      const done = answers.find(a => String(a.name).toLowerCase() === doneField);
      const d = String(typeof done?.answer === 'object' ? JSON.stringify(done.answer) : done?.answer ?? '').trim().toLowerCase();
      if (d && !['no', 'false', 'n', '0', '[]'].includes(d)) continue; // pledge already paid -> not counted twice
      const amt = answers.find(a => String(a.name).toLowerCase() === amountField);
      const raw = amt && typeof amt.answer === 'object' ? (amt.answer.price ?? Object.values(amt.answer)[0]) : amt?.answer;
      seen.set(s.id, num(raw));
    }
    if (rows.length < 1000) break;
  }
  return { total: [...seen.values()].reduce((a, b) => a + b, 0), count: seen.size };
}

async function refresh(key, fn) {
  try {
    lastGood[key] = { ...(await fn()), asOf: new Date().toISOString() };
    return { ...lastGood[key], ok: true };
  } catch (e) {
    console.error(key, e.message);
    return lastGood[key] ? { ...lastGood[key], ok: false } : { total: null, count: 0, ok: false };
  }
}

async function refreshJotform() {
  if (jotformPending) return jotformPending;
  if (jotformResult && Date.now() < jotformNextFetch) return jotformResult;
  // Set the next attempt before starting so failures do not cause rapid retries.
  jotformNextFetch = Date.now() + JOTFORM_CACHE_MS;
  jotformPending = refresh('jotform', getJotform).then(result => {
    jotformResult = result;
    return result;
  }).finally(() => { jotformPending = null; });
  return jotformPending;
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 's-maxage=5, stale-while-revalidate=20');
  res.setHeader('Content-Type', 'application/json');
  if (cache.body && Date.now() - cache.t < 7000) return res.status(200).send(cache.body);
  const [donations, pledges] = await Promise.all([refresh('classy', getClassy), refreshJotform()]);
  cache = { t: Date.now(), body: JSON.stringify({ donations, pledges, serverTime: new Date().toISOString() }) };
  res.status(200).send(cache.body);
};
