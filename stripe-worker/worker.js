// Team EH4 payment + grid helper (Cloudflare Worker)
//
// Needs, in Cloudflare (Worker -> Settings / Bindings):
//   STRIPE_SECRET_KEY  secret   restricted live key (rk_live_...)
//   ADMIN_KEY          secret   a long password the family chooses, for admin.html
//   PROFILES           KV namespace binding (stores backer helmets, names, messages)
// Optional, for email alerts:
//   RESEND_API_KEY     secret   API key from resend.com
//   ALERT_TO           text     where alerts go (default elijah@teameh4.com)
//   ALERT_FROM         text     sender (default Team EH4 <onboarding@resend.dev>)
// No keys are stored in this file.

const PRODUCT = 'prod_VodAILYQ6fRqPL';             // "Back EH4 – Elijah Hazelwood's 2027 season"
const PAYMENT_LINK = 'plink_1UmzucRrZhiX8b1OnKQdruEa';
const ALLOWED = ['https://teameh4.com', 'https://www.teameh4.com'];
const SITE = 'https://teameh4.com';
const COUNTRIES = ['GB', 'IE', 'NL', 'BE', 'FR', 'DE', 'ES', 'IT', 'US', 'CA', 'AU', 'NZ'];
const LEVELS = [[1000, 'Champion'], [750, 'Podium'], [500, 'Chequered Flag'], [250, 'Fastest Lap'],
  [100, 'Overtake'], [50, 'Slipstream'], [25, 'Lights Out'], [10, 'Formation Lap']];
const levelFor = a => (LEVELS.find(l => a >= l[0]) || LEVELS[LEVELS.length - 1])[1];

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': ALLOWED.includes(origin) ? origin : ALLOWED[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Key',
    'Vary': 'Origin',
  };
}
function json(data, status, origin, extra) {
  return new Response(JSON.stringify(data), {
    status, headers: { 'Content-Type': 'application/json', ...cors(origin), ...(extra || {}) },
  });
}
async function stripe(env, method, path, params) {
  const res = await fetch('https://api.stripe.com/v1/' + path, {
    method,
    headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params ? new URLSearchParams(params).toString() : undefined,
  });
  return { ok: res.ok, data: await res.json() };
}
async function shortId(s) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(h)].slice(0, 6).map(b => b.toString(16).padStart(2, '0')).join('');
}
function clean(s, max) {
  return String(s || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
const COLOUR = /^#[0-9a-fA-F]{6}$/;
const SID = /^cs_(live|test)_[A-Za-z0-9]+$/;

// Look up a Checkout Session and check it is a paid EH4 payment
async function paidSession(env, sid) {
  if (!SID.test(sid || '')) return { error: 'Bad session id', code: 400 };
  const r = await stripe(env, 'GET', 'checkout/sessions/' + sid);
  if (!r.ok) return { error: 'Payment not found', code: 404 };
  const s = r.data;
  const ours = (s.metadata && s.metadata.site === 'teameh4.com') || s.payment_link === PAYMENT_LINK;
  if (!ours) return { error: 'Payment not found', code: 404 };
  if (s.status !== 'complete' || s.payment_status !== 'paid') return { error: 'Payment not finished', code: 402 };
  const field = k => (s.custom_fields || []).find(f => f.key === k) || {};
  const amount = Math.round((s.amount_total || 0) / 100);
  return {
    amount, level: levelFor(amount),
    gridname: (field('gridname').text || {}).value || '',
    showname: (field('showname').dropdown || {}).value || '',
  };
}
async function getApproved(env) {
  return (await env.PROFILES.get('approved', 'json')) || [];
}
async function alert(env, subject, lines) {
  if (!env.RESEND_API_KEY) return { ok: false, error: 'RESEND_API_KEY is not set' };
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.ALERT_FROM || 'Team EH4 <onboarding@resend.dev>', to: [env.ALERT_TO || 'elijah@teameh4.com'],
        subject, text: lines.join('\n') + '\n\nReview it at https://teameh4.com/admin.html' }),
    });
    const body = await r.text();
    if (!r.ok) console.error('Resend alert failed', r.status, body);
    return { ok: r.ok, status: r.status, detail: r.ok ? '' : body.slice(0, 300) };
  } catch (e) { console.error('Resend alert error', String(e)); return { ok: false, error: String(e) }; }
}
function isAdmin(request, env) {
  const k = request.headers.get('X-Admin-Key') || '';
  return env.ADMIN_KEY && k.length >= 8 && k === env.ADMIN_KEY;
}

export default {
  async fetch(request, env, ctx) {
    const later = p => { if (ctx && ctx.waitUntil) ctx.waitUntil(p); };
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const path = url.pathname;
    if (request.method === 'OPTIONS') return new Response(null, { headers: cors(origin) });
    if (!env.STRIPE_SECRET_KEY) return json({ error: 'Payment helper is not set up yet.' }, 500, origin);

    // ---- Payments: POST /session { amount } -> client secret for the embedded form
    if (path === '/session' && request.method === 'POST') {
      if (origin && !ALLOWED.includes(origin)) return json({ error: 'Not allowed' }, 403, origin);
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const amount = Math.round(Number(body.amount));
      if (!Number.isFinite(amount) || amount < 10 || amount > 1000) {
        return json({ error: 'Please choose an amount from £10 to £1,000.' }, 400, origin);
      }
      const level = levelFor(amount);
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
        'custom_text[submit][message]': "Thank you for backing Elijah's 2027 season! By paying you agree to our [supporter terms](https://teameh4.com/terms.html). Next you can design your helmet for the EH4 grid.",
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

    // ---- Payment status (kept for compatibility): GET /status?session_id=
    if (path === '/status' && request.method === 'GET') {
      const sid = url.searchParams.get('session_id') || '';
      if (!SID.test(sid)) return json({ error: 'Bad session id' }, 400, origin);
      const r = await stripe(env, 'GET', 'checkout/sessions/' + sid);
      if (!r.ok) return json({ error: 'Not found' }, 404, origin);
      return json({ status: r.data.status, amount: r.data.amount_total }, 200, origin);
    }

    if (!env.PROFILES) return json({ error: 'Grid storage is not set up yet.' }, 500, origin);

    // ---- Public grid: GET /profiles -> approved backers
    if (path === '/profiles' && request.method === 'GET') {
      return json({ backers: await getApproved(env) }, 200, origin, { 'Cache-Control': 'public, max-age=60' });
    }

    // ---- Backer's own profile: GET /profile?session_id=
    if (path === '/profile' && request.method === 'GET') {
      const sid = url.searchParams.get('session_id') || '';
      const s = await paidSession(env, sid);
      if (s.error) return json({ error: s.error }, s.code, origin);
      const existing = await env.PROFILES.get('p:' + sid, 'json');
      return json({ paid: true, amount: s.amount, level: s.level, gridname: s.gridname, showname: s.showname,
        profile: existing ? { name: existing.name, message: existing.message, c1: existing.c1, c2: existing.c2, status: existing.status } : null }, 200, origin);
    }

    // ---- Save profile: POST /profile { session_id, name, message, c1, c2 }
    if (path === '/profile' && request.method === 'POST') {
      if (origin && !ALLOWED.includes(origin)) return json({ error: 'Not allowed' }, 403, origin);
      let b = {};
      try { b = await request.json(); } catch (e) {}
      const sid = String(b.session_id || '');
      const s = await paidSession(env, sid);
      if (s.error) return json({ error: s.error }, s.code, origin);
      const name = clean(b.name, 20);
      const message = clean(b.message, 140);
      const c1 = String(b.c1 || ''), c2 = String(b.c2 || '');
      if (name.length < 2) return json({ error: 'Please add a display name (2 to 20 characters).' }, 400, origin);
      if (!COLOUR.test(c1) || !COLOUR.test(c2)) return json({ error: 'Please pick two helmet colours.' }, 400, origin);
      const existing = await env.PROFILES.get('p:' + sid, 'json');
      if (existing && existing.status === 'approved') {
        return json({ error: 'Your helmet is already on the grid. Contact the team to change it.' }, 409, origin);
      }
      const rec = { id: await shortId(sid), sid, name, message, c1: c1.toLowerCase(), c2: c2.toLowerCase(),
        amount: s.amount, level: s.level, ts: Date.now(), status: 'pending' };
      await env.PROFILES.put('p:' + sid, JSON.stringify(rec));
      later(alert(env, 'New helmet to approve: ' + name, ['Name: ' + name, 'Level: ' + s.level + ' (£' + s.amount + ')', 'Colours: ' + rec.c1 + ' / ' + rec.c2, 'Message: ' + (message || '(none)')]));
      return json({ ok: true, status: 'pending' }, 200, origin);
    }

    // ---- £1,000+ enquiries: POST /enquiry
    if (path === '/enquiry' && request.method === 'POST') {
      if (origin && !ALLOWED.includes(origin)) return json({ error: 'Not allowed' }, 403, origin);
      let b = {};
      try { b = await request.json(); } catch (e) {}
      if (b.website) return json({ ok: true }, 200, origin); // bot trap
      const e = { name: clean(b.name, 60), org: clean(b.org, 80), email: clean(b.email, 120), phone: clean(b.phone, 30),
        budget: clean(b.budget, 40), message: clean(b.message, 1000), ts: Date.now(), status: 'new' };
      if (e.name.length < 2) return json({ error: 'Please add your name.' }, 400, origin);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.email)) return json({ error: 'Please add a valid email address.' }, 400, origin);
      await env.PROFILES.put('e:' + e.ts + ':' + Math.random().toString(36).slice(2, 8), JSON.stringify(e));
      later(alert(env, 'New partner package enquiry: ' + e.name + (e.org ? ' (' + e.org + ')' : ''), ['Name: ' + e.name, 'Organisation: ' + (e.org || '-'), 'Email: ' + e.email, 'Phone: ' + (e.phone || '-'), 'Budget: ' + e.budget, '', e.message || '(no message)']));
      return json({ ok: true }, 200, origin);
    }

    // ---- Giveaway free entry (no purchase necessary): POST /giveaway
    if (path === '/giveaway' && request.method === 'POST') {
      if (origin && !ALLOWED.includes(origin)) return json({ error: 'Not allowed' }, 403, origin);
      let b = {};
      try { b = await request.json(); } catch (e) {}
      if (b.website) return json({ ok: true }, 200, origin); // bot trap
      const name = clean(b.name, 60), email = clean(b.email, 120).toLowerCase();
      const want = Math.max(1, Math.min(4, Math.round(Number(b.entries) || 1)));
      if (name.length < 2) return json({ error: 'Please add your name.' }, 400, origin);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: 'Please add a valid email address.' }, 400, origin);
      if (b.agree !== true) return json({ error: 'Please tick to confirm you agree to the giveaway terms.' }, 400, origin);
      const key = 'g:' + await shortId('giveaway:' + email);
      const prev = await env.PROFILES.get(key, 'json');
      const entries = Math.max(want, prev ? prev.entries : 0);
      await env.PROFILES.put(key, JSON.stringify({ name, email, entries, ts: prev ? prev.ts : Date.now(), updated: Date.now() }));
      return json({ ok: true, entries }, 200, origin);
    }

    // ---- Admin (admin.html): list and approve/reject
    if (path.startsWith('/admin/')) {
      if (!isAdmin(request, env)) return json({ error: 'Wrong admin password' }, 401, origin);
      if (path === '/admin/profiles' && request.method === 'GET') {
        const out = [];
        let cursor;
        do {
          const l = await env.PROFILES.list({ prefix: 'p:', cursor });
          for (const k of l.keys) {
            const v = await env.PROFILES.get(k.name, 'json');
            if (v) out.push({ id: v.id, name: v.name, message: v.message, c1: v.c1, c2: v.c2, amount: v.amount, level: v.level, ts: v.ts, status: v.status, key: k.name });
          }
          cursor = l.list_complete ? null : l.cursor;
        } while (cursor);
        out.sort((a, b) => b.ts - a.ts);
        return json({ profiles: out }, 200, origin);
      }
      if (path === '/admin/enquiries' && request.method === 'GET') {
        const out = [];
        let cursor;
        do {
          const l = await env.PROFILES.list({ prefix: 'e:', cursor });
          for (const k of l.keys) { const v = await env.PROFILES.get(k.name, 'json'); if (v) out.push({ ...v, key: k.name }); }
          cursor = l.list_complete ? null : l.cursor;
        } while (cursor);
        out.sort((a, b) => b.ts - a.ts);
        return json({ enquiries: out }, 200, origin);
      }
      if (path === '/admin/enquiry-done' && request.method === 'POST') {
        let b = {};
        try { b = await request.json(); } catch (e) {}
        const key = String(b.key || '');
        if (!key.startsWith('e:')) return json({ error: 'Bad request' }, 400, origin);
        const v = await env.PROFILES.get(key, 'json');
        if (!v) return json({ error: 'Not found' }, 404, origin);
        v.status = b.done ? 'done' : 'new';
        await env.PROFILES.put(key, JSON.stringify(v));
        return json({ ok: true }, 200, origin);
      }
      if (path === '/admin/test-alert' && request.method === 'POST') {
        const res = await alert(env, 'Test alert from teameh4.com', ['This is a test. If you can read this, helmet and enquiry alerts are working.', 'Sent to: ' + (env.ALERT_TO || 'elijah@teameh4.com')]);
        return json({ ...res, to: env.ALERT_TO || 'elijah@teameh4.com' }, 200, origin);
      }
      if (path === '/admin/backers' && request.method === 'GET') {
        const out = [];
        let after = null;
        for (let page = 0; page < 20; page++) {
          const r = await stripe(env, 'GET', 'checkout/sessions?limit=100&status=complete' + (after ? '&starting_after=' + after : ''));
          if (!r.ok) return json({ error: 'Could not read payments from Stripe' }, 502, origin);
          for (const s of r.data.data) {
            const ours = (s.metadata && s.metadata.site === 'teameh4.com') || s.payment_link === PAYMENT_LINK;
            if (!ours || s.payment_status !== 'paid') continue;
            const amount = Math.round((s.amount_total || 0) / 100);
            const cd = s.customer_details || {};
            const ship = (s.collected_information && s.collected_information.shipping_details) || s.shipping_details || {};
            const a = ship.address || cd.address || {};
            const field = k => (s.custom_fields || []).find(f => f.key === k) || {};
            const prof = await env.PROFILES.get('p:' + s.id, 'json');
            out.push({ date: s.created * 1000, name: cd.name || '', email: cd.email || '', phone: cd.phone || '', amount, level: levelFor(amount),
              shipName: ship.name || cd.name || '', address: [a.line1, a.line2, a.city, a.state, a.postal_code, a.country].filter(Boolean).join(', '),
              gridName: (field('gridname').text || {}).value || '', showName: (field('showname').dropdown || {}).value || '',
              helmet: prof ? prof.status : 'not designed', helmetName: prof ? prof.name : '' });
          }
          if (!r.data.has_more || !r.data.data.length) break;
          after = r.data.data[r.data.data.length - 1].id;
        }
        out.sort((a, b) => a.date - b.date);
        return json({ backers: out }, 200, origin);
      }
      if (path === '/admin/giveaway' && request.method === 'GET') {
        const free = [];
        let cursor;
        do {
          const l = await env.PROFILES.list({ prefix: 'g:', cursor });
          for (const k of l.keys) { const v = await env.PROFILES.get(k.name, 'json'); if (v) free.push({ name: v.name, email: v.email, entries: v.entries, ts: v.ts, route: 'free' }); }
          cursor = l.list_complete ? null : l.cursor;
        } while (cursor);
        const paid = [];
        let after = null;
        for (let page = 0; page < 20; page++) {
          const q = 'checkout/sessions?limit=100&status=complete' + (after ? '&starting_after=' + after : '');
          const r = await stripe(env, 'GET', q);
          if (!r.ok) return json({ error: 'Could not read payments from Stripe' }, 502, origin);
          for (const s of r.data.data) {
            const ours = (s.metadata && s.metadata.site === 'teameh4.com') || s.payment_link === PAYMENT_LINK;
            if (!ours || s.payment_status !== 'paid') continue;
            const amount = Math.round((s.amount_total || 0) / 100);
            const entries = amount >= 100 ? 4 : amount >= 50 ? 3 : amount >= 25 ? 2 : amount >= 10 ? 1 : 0;
            const cd = s.customer_details || {};
            if (entries) paid.push({ name: cd.name || '', email: (cd.email || '').toLowerCase(), entries, amount, ts: s.created * 1000, route: 'paid' });
          }
          if (!r.data.has_more || !r.data.data.length) break;
          after = r.data.data[r.data.data.length - 1].id;
        }
        return json({ free, paid }, 200, origin);
      }
      if (path === '/admin/decide' && request.method === 'POST') {
        let b = {};
        try { b = await request.json(); } catch (e) {}
        const key = String(b.key || '');
        const action = String(b.action || '');
        if (!key.startsWith('p:') || !['approve', 'reject', 'remove'].includes(action)) return json({ error: 'Bad request' }, 400, origin);
        const rec = await env.PROFILES.get(key, 'json');
        if (!rec) return json({ error: 'Not found' }, 404, origin);
        let list = (await getApproved(env)).filter(x => x.id !== rec.id);
        if (action === 'approve') {
          rec.status = 'approved';
          list.push({ id: rec.id, name: rec.name, message: rec.message, c1: rec.c1, c2: rec.c2, amount: rec.amount, level: rec.level, ts: rec.ts });
          list.sort((a, b) => a.ts - b.ts); // grid order = order they backed
        } else {
          rec.status = action === 'reject' ? 'rejected' : 'removed';
        }
        await env.PROFILES.put(key, JSON.stringify(rec));
        await env.PROFILES.put('approved', JSON.stringify(list));
        return json({ ok: true, status: rec.status, onGrid: list.length }, 200, origin);
      }
      return json({ error: 'Not found' }, 404, origin);
    }

    return json({ ok: true, service: 'Team EH4 payments' }, 200, origin);
  },
};
