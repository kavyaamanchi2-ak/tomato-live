// run server with ENABLE_EVAL=true, then: node test.js
const assert = require('assert'), U = process.env.URL || 'http://localhost:3000';
const call = async (path, token, body, h = {}) => { const r = await fetch(U + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, ...h }, body: body && JSON.stringify(body) }); return { s: r.status, ...await r.json() }; };
(async () => {
  const near = { lat: 17.4, lng: 78.55 }, crypto = require('crypto');
  const a = await call('/api/eval/actors', '', { riders: 1, restaurants: 1, customers: 1, near, rider_capacity: 1 });
  const [r] = a.riders, [s] = a.restaurants, [c] = a.customers;
  await call(`/api/riders/${r.id}/location`, r.token, near);
  for (let i = 0; i < 3; i++) {
    const o = await call('/api/orders', c.token, { restaurant_id: s.id, total: 100 }, { 'Idempotency-Key': 'k' + i });
    const ev = JSON.stringify({ id: 'evt' + o.id, type: 'payment.succeeded', data: { order_id: o.id, amount: 100 } }), t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', 'whsec_aiopen_r2_test').update(t + '.' + ev).digest('hex');
    await fetch(U + '/api/payments/webhook', { method: 'POST', headers: { 'X-Signature': `t=${t},v1=${sig}` }, body: ev });
    for (const status of ['ACCEPTED', 'READY']) assert.equal((await call(`/api/orders/${o.id}/status`, s.token, { status })).s, 200);
  }
  await new Promise(z => setTimeout(z, 1000));
  const { offers } = await call(`/api/riders/${r.id}/offers`, r.token);
  assert.equal(offers.length, 1, 'capacity 1 means one offer');
  const res = await Promise.all([1, 2].map(() => call(`/api/riders/${r.id}/offers/${offers[0].offer_id}/accept`, r.token, {})));
  assert(res.every(x => x.rider_id === r.id));
  console.log('PASS: payment, state machine, capacity, repeated accept');
})();
