const http = require('http'), crypto = require('crypto');
const SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const WH = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const users = new Map(), orders = new Map(), offers = new Map(), idem = new Map(), events = new Set(), subs = new Map(), grid = new Map(), queue = new Set();
const id = p => p + '_' + crypto.randomUUID().slice(0, 8);
const fail = (status, code, message) => { throw { status, code, message }; };
const need = (ok, msg) => ok || fail(400, 'VALIDATION', msg);
const point = p => need(p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180, 'valid lat and lng required');

// ---- auth (JWT HS256)
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const mac = (key, s, enc) => crypto.createHmac('sha256', key).update(s).digest(enc);
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sign = u => { const d = b64({ alg: 'HS256' }) + '.' + b64({ sub: u.id, exp: Date.now() / 1000 + 86400 }); return d + '.' + mac(SECRET, d, 'base64url'); };
function auth(token, ...roles) {
  const [h, p, s] = (token || '').split('.');
  if (!s || !same(s, mac(SECRET, h + '.' + p, 'base64url'))) fail(401, 'UNAUTHORIZED', 'bad token');
  const c = JSON.parse(Buffer.from(p, 'base64url')), u = users.get(c.sub);
  if (!u || c.exp < Date.now() / 1000) fail(401, 'UNAUTHORIZED', 'expired or unknown user');
  if (roles.length && !roles.includes(u.role)) fail(403, 'FORBIDDEN', 'role not allowed');
  return u;
}
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
function newUser(role, extra = {}, password) {
  const u = { id: id(role), role, active: new Set(), ...extra };
  if (password) { u.salt = id('s'); u.pw = hash(password, u.salt); }
  users.set(u.id, u); return u;
}

// ---- location grid (about 1 km cells)
const cell = (a, b) => a + ':' + b;
function move(r, lat, lng) {
  if (r.cell) grid.get(r.cell).delete(r.id);
  Object.assign(r, { lat, lng, seen: Date.now(), cell: cell(Math.floor(lat * 100), Math.floor(lng * 100)) });
  if (!grid.has(r.cell)) grid.set(r.cell, new Set());
  grid.get(r.cell).add(r.id);
}
const online = r => r.seen && Date.now() - r.seen < 60000;
function km(a, b) {
  const rad = x => x * Math.PI / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
function nearby(p, radius = 5) {
  const out = [], n = Math.ceil(radius) + 1, x = Math.floor(p.lat * 100), y = Math.floor(p.lng * 100);
  for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++)
    for (const rid of grid.get(cell(x + i, y + j)) || []) { const r = users.get(rid); if (online(r) && km(r, p) <= radius) out.push(r); }
  return out.sort((a, b) => km(a, p) - km(b, p));
}

// ---- tracking
function view(o) {
  const r = users.get(o.rider_id), rest = users.get(o.restaurant_id);
  let eta = null;
  if (r && r.seen && !['DELIVERED', 'CANCELLED'].includes(o.status)) {
    const d = o.status === 'PICKED_UP' ? km(r, o.drop) : km(r, rest) + km(rest, o.drop);
    eta = Math.ceil(d / 20 * 60); // assumes 20 km/h
  }
  return { id: o.id, status: o.status, total: o.total, paid: o.paid, rider_id: o.rider_id, rider_location: r && r.seen ? { lat: r.lat, lng: r.lng } : null, eta_minutes: eta };
}
function publish(o) { for (const res of subs.get(o.id) || []) res.write(`data: ${JSON.stringify(view(o))}\n\n`); }

// ---- dispatch worker (runs outside HTTP requests)
const pending = f => [...offers.values()].filter(x => x.state === 'PENDING' && f(x));
function dispatch() {
  for (const x of pending(x => x.expires <= Date.now())) { x.state = 'EXPIRED'; queue.add(x.order_id); }
  for (const oid of queue) {
    const o = orders.get(oid);
    if (o.status !== 'READY' || o.rider_id) { queue.delete(oid); continue; }
    if (pending(x => x.order_id === oid).length) continue;
    const free = nearby(users.get(o.restaurant_id)).filter(r => r.active.size + pending(x => x.rider_id === r.id).length < r.capacity);
    const r = free.find(r => !o.tried.has(r.id));
    if (!r) { if (free.length) o.tried.clear(); continue; }
    o.tried.add(r.id);
    const offer = { offer_id: id('offer'), order_id: oid, rider_id: r.id, state: 'PENDING', expires: Date.now() + 30000 };
    offers.set(offer.offer_id, offer);
  }
}
setInterval(dispatch, 300);

// ---- order state machine
const NEXT = { PLACED: ['ACCEPTED', 'CANCELLED'], ACCEPTED: ['READY', 'CANCELLED'], READY: ['PICKED_UP', 'CANCELLED'], PICKED_UP: ['DELIVERED'] };
const WHO = { ACCEPTED: ['restaurant'], READY: ['restaurant'], PICKED_UP: ['rider'], DELIVERED: ['rider'], CANCELLED: ['customer', 'restaurant'] };
const owns = (u, o) => u.role === 'admin' || [o.customer_id, o.restaurant_id, o.rider_id].includes(u.id);
function getOrder(oid, u) {
  const o = orders.get(oid) || fail(404, 'NOT_FOUND', 'order not found');
  if (!owns(u, o)) fail(403, 'FORBIDDEN', 'not your order');
  return o;
}
function transition(o, to, u) {
  if (!(NEXT[o.status] || []).includes(to)) fail(409, 'ILLEGAL_TRANSITION', `${o.status} -> ${to}`);
  if (u.role !== 'admin' && (!WHO[to].includes(u.role) || (to === 'CANCELLED' && o.status === 'READY'))) fail(403, 'FORBIDDEN', 'role cannot do this');
  if (to === 'ACCEPTED' && !o.paid) fail(409, 'UNPAID', 'payment not received');
  if (to === 'PICKED_UP' && !o.rider_id) fail(409, 'NO_RIDER', 'no rider assigned');
  o.status = to; o.updated = Date.now();
  if (to === 'READY') queue.add(o.id);
  if (to === 'DELIVERED' || to === 'CANCELLED') {
    users.get(o.rider_id)?.active.delete(o.id);
    pending(x => x.order_id === o.id).forEach(x => x.state = 'CANCELLED');
  }
  publish(o);
}

// ---- support: answers only from tool results
function support(oid, u) {
  const o = getOrder(oid, u), status = view(o), mins = Math.round((Date.now() - o.updated) / 60000);
  const reason = o.status === 'CANCELLED' ? 'cancelled' : o.status === 'DELIVERED' ? 'completed'
    : !o.paid ? 'payment_pending' : o.status !== 'READY' && o.status !== 'PICKED_UP' ? 'restaurant_preparing'
    : !o.rider_id ? 'waiting_for_rider' : 'rider_on_the_way';
  return { answer: `Order ${o.id} is ${o.status} (${mins} min in this state). Reason: ${reason.replaceAll('_', ' ')}.` + (status.eta_minutes ? ` ETA about ${status.eta_minutes} min.` : ''),
    delay_reason: reason, tool_calls: [{ name: 'get_order', result: status }] };
}

const ROUTES = ['POST /api/auth/register', 'POST /api/auth/login', 'POST /api/orders', 'GET /api/orders/{id}', 'POST /api/orders/{id}/status', 'GET /api/orders/{id}/track', 'POST /api/riders/{id}/location', 'GET /api/riders/{id}/offers', 'POST /api/riders/{id}/offers/{offerId}/accept', 'POST /api/payments/webhook', 'POST /api/support/ask', 'POST /api/eval/actors'];
const docs = { openapi: '3.0.0', info: { title: 'Tomato Live', version: '1.0' }, paths: {} };
for (const r of ROUTES) { const [m, p] = r.split(' '); (docs.paths[p] ||= {})[m.toLowerCase()] = { summary: r, parameters: [...p.matchAll(/{(\w+)}/g)].map(x => ({ name: x[1], in: 'path', required: true, schema: { type: 'string' } })), responses: { 200: { description: 'OK' } } }; }

async function handle(req, res, url, raw) {
  const [, a, b, c, d, e, f] = url.pathname.split('/'), m = req.method;
  const token = req.headers.authorization?.replace('Bearer ', '') || url.searchParams.get('token');
  const send = (s, body) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (a === 'docs') return send(200, docs);
  if (a !== 'api') return send(200, { name: 'Tomato Live', docs: '/docs' });
  if (b === 'payments' && c === 'webhook' && m === 'POST') {
    const s = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(req.headers['x-signature'] || '');
    if (!s || !same(s[2], mac(WH, s[1] + '.' + raw, 'hex')) || Math.abs(Date.now() / 1000 - s[1]) > 300) fail(401, 'BAD_SIGNATURE', 'invalid or stale signature');
  }
  let body = {};
  try { body = raw ? JSON.parse(raw) : {}; } catch { fail(400, 'VALIDATION', 'invalid JSON'); }
  need(body && typeof body === 'object', 'JSON object required');

  if (b === 'payments' && c === 'webhook') {
    if (events.has(body.id)) fail(409, 'REPLAY', 'event already processed');
    need(body.id && body.type === 'payment.succeeded', 'bad event');
    const o = orders.get(body.data?.order_id) || fail(404, 'NOT_FOUND', 'order not found');
    need(body.data.amount === o.total, 'amount mismatch');
    if (o.status === 'CANCELLED') fail(409, 'CANCELLED', 'order cancelled');
    events.add(body.id); o.paid = true; publish(o); return send(200, { ok: true });
  }
  if (b === 'eval' && c === 'actors' && m === 'POST') {
    if (process.env.ENABLE_EVAL !== 'true') fail(404, 'NOT_FOUND', 'disabled');
    point(body.near);
    const make = (role, n, extra) => Array.from({ length: Math.min(+n || 0, 500) }, () => { const u = newUser(role, extra()); return { id: u.id, token: sign(u), ...(role === 'rider' && { capacity: u.capacity }) }; });
    return send(200, { riders: make('rider', body.riders, () => ({ capacity: body.rider_capacity || 2 })), restaurants: make('restaurant', body.restaurants, () => ({ ...body.near })), customers: make('customer', body.customers, () => ({})) });
  }
  if (b === 'auth' && m === 'POST') {
    const { email, password, role } = body;
    need(typeof email === 'string' && typeof password === 'string' && password.length >= 6, 'email and password (6+) required');
    let u = [...users.values()].find(x => x.email === email);
    if (c === 'register') {
      need(['customer', 'restaurant', 'rider'].includes(role), 'bad role');
      if (u) fail(409, 'EXISTS', 'email taken');
      if (role === 'restaurant') point(body);
      u = newUser(role, { email, capacity: 2, lat: body.lat, lng: body.lng }, password);
    } else if (c !== 'login' || !u || !same(u.pw, hash(password, u.salt))) fail(401, 'UNAUTHORIZED', 'wrong login');
    return send(200, { id: u.id, role: u.role, token: sign(u) });
  }
  if (b === 'orders') {
    if (!c && m === 'POST') {
      const u = auth(token, 'customer'), key = req.headers['idempotency-key'];
      need(key, 'Idempotency-Key header required');
      const k = u.id + ':' + key, old = idem.get(k);
      if (old) { if (old.raw !== raw) fail(409, 'KEY_REUSED', 'same key, different body'); return send(200, view(orders.get(old.id))); }
      need(users.get(body.restaurant_id)?.role === 'restaurant', 'valid restaurant_id required');
      const total = body.total ?? body.items?.reduce((s, i) => s + i.price * (i.qty || 1), 0);
      need(Number.isFinite(total) && total > 0, 'items or total required');
      const drop = body.drop || body.location || users.get(body.restaurant_id);
      point(drop);
      const o = { id: id('order'), customer_id: u.id, restaurant_id: body.restaurant_id, drop: { lat: drop.lat, lng: drop.lng }, total, status: 'PLACED', paid: false, rider_id: null, tried: new Set(), updated: Date.now() };
      orders.set(o.id, o); idem.set(k, { id: o.id, raw });
      return send(201, view(o));
    }
    const u = auth(token), o = getOrder(c, u);
    if (!d && m === 'GET') return send(200, view(o));
    if (d === 'status' && m === 'POST') { transition(o, body.status, u); return send(200, view(o)); }
    if (d === 'track' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      if (!subs.has(o.id)) subs.set(o.id, new Set());
      subs.get(o.id).add(res);
      const beat = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => { clearInterval(beat); subs.get(o.id).delete(res); });
      return res.write(`data: ${JSON.stringify(view(o))}\n\n`);
    }
  }
  if (b === 'riders') {
    const u = auth(token, 'rider');
    if (u.id !== c) fail(403, 'FORBIDDEN', 'not you');
    if (d === 'location' && m === 'POST') { point(body); move(u, body.lat, body.lng); u.active.forEach(o => publish(orders.get(o))); return send(200, { ok: true }); }
    if (d === 'offers' && !e && m === 'GET') return send(200, { offers: pending(x => x.rider_id === u.id && x.expires > Date.now()).map(({ offer_id, order_id }) => ({ offer_id, order_id })) });
    if (d === 'offers' && f === 'accept' && m === 'POST') {
      // no await below: Node runs this block without interruption
      const x = offers.get(e);
      if (!x || x.rider_id !== u.id) fail(404, 'NOT_FOUND', 'offer not found');
      const o = orders.get(x.order_id);
      if (x.state === 'ACCEPTED') return send(200, view(o));
      if (x.state !== 'PENDING' || x.expires <= Date.now() || o.rider_id || o.status !== 'READY') fail(409, 'OFFER_EXPIRED', 'offer no longer valid');
      if (u.active.size >= u.capacity) fail(409, 'CAPACITY', 'rider is full');
      x.state = 'ACCEPTED'; o.rider_id = u.id; u.active.add(o.id); publish(o);
      return send(200, view(o));
    }
  }
  if (b === 'support' && c === 'ask' && m === 'POST') return send(200, support(body.order_id, auth(token, 'customer', 'admin')));
  fail(404, 'NOT_FOUND', 'no such route');
}

if (process.env.ADMIN_PASSWORD) newUser('admin', { email: 'admin@test.com' }, process.env.ADMIN_PASSWORD);
http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; if (raw.length > 1e5) req.destroy(); });
  req.on('end', () => handle(req, res, new URL(req.url, 'http://x'), raw).catch(e => {
    res.writeHead(e.status || 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: e.code || 'INTERNAL', message: e.status ? e.message : 'server error' } }));
  }));
}).listen(process.env.PORT || 3000);
