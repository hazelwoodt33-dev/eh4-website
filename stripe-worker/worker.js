// Team EH4 payment helper (Cloudflare Worker)
// Creates a Stripe Checkout Session for the card form embedded on teameh4.com.
// Needs ONE secret set in Cloudflare: STRIPE_SECRET_KEY (a restricted live key, rk_live_...).
// No keys are stored in this file.

const PRODUCT = 'prod_VodAILYQ6fRqPL'; // "Back EH4 – Elijah Hazelwood's 2027 season"
const ALLOWED = ['https://teameh4.com', 'https://www.teameh4.com'];
const SITE = 'https://teameh4.com';
const COUNTRIES = ['GB', 'IE', 'NL', 'BE', 'FR', 'DE', 'ES', 'IT', 'US', 'CA', 'AU', 'NZ'];
const LEVELS = [[1000, 'Lead Partner'], [750, 'Podium Finish'], [500, 'Race Weekend'], [250, 'Team Kit'],
  [100, 'On the Grid'], [50, 'Signed Up'], [25, 'Fan Club'], [10, 'Pink Flag']];

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED.includes(origin) ? origin : ALLOWED[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}
function json(data, status, origin) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...cors(origin) } });
}
async function stripe(env, method, path, params) {
  const res = await fetch('https://api.stripe.com/v1/' + path, {
    method,
    headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params ? new URLSearchParams(params).toString() : undefined,
  });
  return { ok: res.ok, data: await res.json() };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors(origin) });
    if (!env.STRIPE_SECRET_KEY) return json({ error: 'Payment helper is not set up yet.' }, 500, origin);

    // Create a session: POST /session  { amount: 10..1000 (whole pounds) }
    if (url.pathname === '/session' && request.method === 'POST') {
      if (origin && !ALLOWED.includes(origin)) return json({ error: 'Not allowed' }, 403, origin);
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const amount = Math.round(Number(body.amount));
      if (!Number.isFinite(amount) || amount < 10 || amount > 1000) {
        return json({ error: 'Please choose an amount from £10 to £1,000.' }, 400, origin);
      }
      const level = LEVELS.find(l => amount >= l[0])[1];
      const p = {
        'mode': 'payment',
        'ui_mode': 'embedded_page',
        'submit_type': 'pay',
        'line_items[0][quantity]': '1',
        'line_items[0][price_data][currency]': 'gbp',
        'line_items[0][price_data][product]': PRODUCT,
        'line_items[0][price_data][unit_amount]': String(amount * 100),
        'custom_fields[0][key]': 'gridname',
        'custom_fields[0][label][type]': 'custom',
        'custom_fields[0][label][custom]': 'Name to show on the EH4 grid (e.g. Sam T.)',
        'custom_fields[0][type]': 'text',
        'custom_fields[0][optional]': 'true',
        'custom_fields[0][text][maximum_length]': '30',
        'custom_fields[1][key]': 'showname',
        'custom_fields[1][label][type]': 'custom',
        'custom_fields[1][label][custom]': 'Show my name on the EH4 grid?',
        'custom_fields[1][type]': 'dropdown',
        'custom_fields[1][dropdown][options][0][label]': 'Yes, show my name',
        'custom_fields[1][dropdown][options][0][value]': 'yes',
        'custom_fields[1][dropdown][options][1][label]': 'No, keep me anonymous',
        'custom_fields[1][dropdown][options][1][value]': 'no',
        'custom_text[submit][message]': "Thank you for backing Elijah's 2027 season! We'll use your address to send any rewards for your level.",
        'return_url': SITE + '/?session_id={CHECKOUT_SESSION_ID}#sponsor',
        'metadata[level]': level,
        'metadata[amount_gbp]': String(amount),
        'metadata[site]': 'teameh4.com',
        'payment_intent_data[description]': 'Back EH4 – ' + level + ' (£' + amount + ')',
      };
      COUNTRIES.forEach((c, i) => { p['shipping_address_collection[allowed_countries][' + i + ']'] = c; });
      const r = await stripe(env, 'POST', 'checkout/sessions', p);
      if (!r.ok) return json({ error: (r.data.error && r.data.error.message) || 'Stripe error' }, 502, origin);
      return json({ clientSecret: r.data.client_secret }, 200, origin);
    }

    // Check a finished session: GET /status?session_id=cs_...
    if (url.pathname === '/status' && request.method === 'GET') {
      const id = url.searchParams.get('session_id') || '';
      if (!/^cs_(live|test)_[A-Za-z0-9]+$/.test(id)) return json({ error: 'Bad session id' }, 400, origin);
      const r = await stripe(env, 'GET', 'checkout/sessions/' + id);
      if (!r.ok) return json({ error: 'Not found' }, 404, origin);
      return json({ status: r.data.status, amount: r.data.amount_total }, 200, origin);
    }

    return json({ ok: true, service: 'Team EH4 payments' }, 200, origin);
  },
};
