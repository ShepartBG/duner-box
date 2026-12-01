// Тестове на сървърната логика за поръчки (без браузър, с фалшив Resend)
const { test, expect } = require('@playwright/test');
const { handleOrder } = require('../api/order.js');
const D = require('../menu-data.js');


const OPEN = new Date('2026-10-12T09:15:00+03:00');   // понеделник 9:15
const CLOSED = new Date('2026-10-12T10:30:00+03:00'); // понеделник 10:30 — вече затворено
const SAT = new Date('2026-10-17T09:30:00+03:00');    // събота 9:30

const good = (over = {}) => ({
  name: 'Мария Иванова', phone: '+359 888 123 456', email: 'maria@example.com', address: 'Портал ЕП-1', notes: 'Без лук', consent: true, aec: true,
  items: [
    { id: 'sand-tarikatski', size: 1, qty: 2, opts: { ingredients: ['зеле', 'домат'], sauces: ['чеснов'], extras: ['extra-kofte'] } },
    { id: 'side-fries', size: 0, qty: 1, opts: { sauces: ['кетчуп'] } },
    { id: 'extra-egg', size: 0, qty: 1 },
    { id: 'drink-hell', size: 0, flavor: 'черна череша', qty: 2 },
  ],
  ...over,
});

function fakeResend(fail = []) {
  const sent = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    sent.push({ url, auth: opts.headers.Authorization, body });
    const i = sent.length - 1;
    if (fail.includes(i)) return { ok: false, status: 500, text: async () => 'boom' };
    return { ok: true, json: async () => ({ id: `email_${i}` }) };
  };
  return { sent, fetchImpl };
}
const ENV = { RESEND_API_KEY: 're_test', RESEND_FROM: 'Duner Box <poruchki@dunerbox.bg>', ORDER_SECRET: 'test-secret' };

test('имейл получава само клиентът (номер на поръчката) — собственикът не', async () => {
  const { sent, fetchImpl } = fakeResend();
  const r = await handleOrder(good(), { now: OPEN, env: ENV, fetchImpl, ip: '1.1.1.1' });
  expect(r.status).toBe(200);
  expect(r.json.ok).toBe(true);
  expect(r.json.total).toBe(22.5); // 2 × (6 + 2 кюфте) + 2,50 + 1 яйце + 2 × 1,50
  expect(sent).toHaveLength(1);
  expect(sent[0].url).toBe('https://api.resend.com/emails');
  expect(sent[0].auth).toBe('Bearer re_test');

  const cust = sent[0].body;
  expect(cust.to).toEqual(['maria@example.com']);
  expect(cust.from).toBe('Duner Box <poruchki@dunerbox.bg>');
  // „Отговор“ винаги към нашия домейн — Reply-To към безплатна поща сваля точки при спам филтрите
  expect(cust.reply_to).toBe('poruchki@dunerbox.bg');
  expect(cust.headers['List-Unsubscribe']).toBe('<mailto:poruchki@dunerbox.bg?subject=unsubscribe>');
  expect(cust.subject).toBe(`Duner Box: получихме поръчка ${r.json.orderId}`);
  expect(cust.subject).not.toMatch(/\p{Extended_Pictographic}/u); // без емоджи в заглавието
  expect(cust.html).toContain(r.json.orderId);
  expect(cust.html).toContain('Очаквай потвърждение');
  expect(cust.html).toContain('2 × Тарикатски');
  expect(cust.html).toContain('с зеле, домат · сосове: чеснов · + телешко кюфте');
  expect(cust.html).toContain('черна череша');
  expect(cust.html).toContain('Доставка до: <b>Портал ЕП-1</b>');
  expect(cust.html).toContain('22,50&nbsp;€'); // сумата и „€“ не се разделят на два реда
  expect(cust.html).toContain('white-space:nowrap" nowrap>22,50&nbsp;€</td>');
  expect(cust.html).toContain('АЕЦ Козлодуй');
  expect(cust.html).toContain('30 минути');
  expect(cust.html).toContain('само в брой');
  expect(cust.html).not.toContain('Приемам');
});

test('цените се смятат на сървъра — подправени цени от клиента се игнорират', async () => {
  const { sent, fetchImpl } = fakeResend();
  const r = await handleOrder(good({ items: [{ id: 'duner-royal', size: 0, qty: 1, price: 0.01 }], total: 0.01 }),
    { now: OPEN, env: ENV, fetchImpl, ip: '1.1.1.2' });
  expect(r.json.total).toBe(8);
  expect(sent[0].body.html).toContain('8,00&nbsp;€');
});

test('отказва поръчки извън 8:00–10:30 и в събота', async () => {
  for (const now of [CLOSED, SAT, new Date('2026-10-12T07:59:59+03:00')]) {
    const { sent, fetchImpl } = fakeResend();
    const r = await handleOrder(good(), { now, env: ENV, fetchImpl, ip: '1.1.1.3' });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe('closed');
    expect(sent).toHaveLength(0);
  }
});

test('приема поръчки от 8:00', async () => {
  const { fetchImpl } = fakeResend();
  const r = await handleOrder(good(), { now: new Date('2026-10-12T08:00:00+03:00'), env: ENV, fetchImpl, ip: '1.1.1.9' });
  expect(r.status).toBe(200);
});

test('валидира задължителните полета', async () => {
  const { sent, fetchImpl } = fakeResend();
  const r = await handleOrder(good({ name: '', phone: 'abc', email: 'x@', consent: false }), { now: OPEN, env: ENV, fetchImpl, ip: '1.1.1.4' });
  expect(r.status).toBe(422);
  expect(Object.keys(r.json.fields).sort()).toEqual(['consent', 'email', 'name', 'phone']);
  expect(sent).toHaveLength(0);
});

test('мобилен номер с липсваща цифра се отказва, верните формати минават', async () => {
  const { fetchImpl } = fakeResend();
  const check = async (phone) => (await handleOrder(good({ phone }), { now: OPEN, env: ENV, fetchImpl, ip: `2.2.${phone.length}.${phone.charCodeAt(phone.length - 1)}` })).json.fields?.phone;
  for (const bad of ['087965151', '+359 87 965 151', '08796515123']) expect(await check(bad), bad).toBe('Въведи валиден телефон.');
  for (const okp of ['0879 651 512', '+359 879 651 512', '359879651512', '0973 8 12 34', '0988 123 456', '+44 20 7946 0958']) expect(await check(okp), okp).toBeUndefined();
});

test('отказва празна количка, непознати позиции и невалидни количества', async () => {
  const cases = [
    [],
    [{ id: 'nope', size: 0, qty: 1 }],
    [{ id: 'duner-small', size: 3, qty: 1 }],
    [{ id: 'duner-small', size: 0, qty: 0 }],
    [{ id: 'duner-small', size: 0, qty: 99 }],
    [{ id: 'drink-hell', size: 0, qty: 1 }],
    [{ id: 'drink-hell', size: 0, flavor: 'бира', qty: 1 }],
    [{ id: 'duner-small', size: 0, qty: 1, opts: { ingredients: ['пица'] } }],
    [{ id: 'duner-small', size: 0, qty: 1, opts: { sauces: ['люто', 'люто'] } }],
    [{ id: 'duner-small', size: 0, qty: 1, opts: { extras: ['drink-cola'] } }],
    [{ id: 'side-fries', size: 0, qty: 1, opts: { ingredients: ['зеле'] } }],
    [{ id: 'drink-cola', size: 0, qty: 1, opts: { sauces: ['люто'] } }],
    [{ id: 'duner-small', size: 0, qty: 1, opts: { ingredients: 'зеле' } }],
  ];
  for (const [i, items] of cases.entries()) {
    const { fetchImpl } = fakeResend();
    const r = await handleOrder(good({ items }), { now: OPEN, env: ENV, fetchImpl, ip: `2.2.2.${i}` });
    expect(r.status, JSON.stringify(items)).toBe(422);
    expect(r.json.fields.items).toBeTruthy();
  }
});

test('екранира HTML в данните на клиента', async () => {
  const { sent, fetchImpl } = fakeResend();
  await handleOrder(good({ name: '<script>x</script> Иван', notes: '<img src=x onerror=alert(1)>' }), { now: OPEN, env: ENV, fetchImpl, ip: '1.1.1.5' });
  expect(sent[0].body.html).not.toContain('<script>');
  expect(sent[0].body.html).not.toContain('<img src=x');
  expect(sent[0].body.html).toContain('&lt;script&gt;');
});

test('ако имейлът до клиента не мине, поръчката пак е записана и приета', async () => {
  const { fetchImpl } = fakeResend([0]);
  const { memoryStore } = require('../api/store.js');
  const store = memoryStore();
  const r = await handleOrder(good(), { now: OPEN, env: ENV, fetchImpl, store, ip: '1.1.1.7' });
  expect(r.status).toBe(200);
  expect(r.json.customerEmailSent).toBe(false);
  expect((await store.get(r.json.orderId)).status).toBe('pending'); // вижда се в панела
});

test('без RESEND_API_KEY работи в тестов режим и не праща нищо', async () => {
  const { sent, fetchImpl } = fakeResend();
  const r = await handleOrder(good(), { now: OPEN, env: {}, fetchImpl, ip: '1.1.1.8' });
  expect(r.status).toBe(200);
  expect(r.json.dryRun).toBe(true);
  expect(r.emails).toHaveLength(1);
  expect(r.emails[0].to).toEqual(['maria@example.com']);
  expect(sent).toHaveLength(0);
});

test('капанът за ботове връща фалшив успех без имейли', async () => {
  const { sent, fetchImpl } = fakeResend();
  const r = await handleOrder(good({ website: 'http://spam' }), { now: OPEN, env: ENV, fetchImpl, ip: '1.1.1.9' });
  expect(r.status).toBe(200);
  expect(sent).toHaveLength(0);
});

test('ограничава прекалено много поръчки от един адрес', async () => {
  const { fetchImpl } = fakeResend();
  const statuses = [];
  for (let i = 0; i < 8; i++) statuses.push((await handleOrder(good(), { now: OPEN, env: ENV, fetchImpl, ip: '9.9.9.9' })).status);
  expect(statuses.slice(0, 6).every((s) => s === 200)).toBe(true);
  expect(statuses[7]).toBe(429);
});

test('тестовият сървър никога не праща истински имейли', async ({ request }) => {
  // playwright.config.js задава празен RESEND_API_KEY за сървъра на тестовете
  const r = await request.post('/api/order', {
    headers: { 'x-test-now': '2026-10-12T09:30:00+03:00' },
    data: good({ email: 'nobody@example.com' }),
  });
  expect((await r.json()).dryRun).toBe(true);
});

test('.env и скриптовете не се сервират', async ({ request }) => {
  for (const p of ['/.env', '/.env.example', '/scripts/test-email.js']) {
    expect((await request.get(p)).status(), p).toBe(403);
  }
});

test('имейлите съдържат данните на фирмата', async () => {
  const sent = [];
  const fetchImpl = async (u, o) => { sent.push(JSON.parse(o.body)); return { ok: true, json: async () => ({}) }; };
  await handleOrder(good(), { now: OPEN, env: ENV, fetchImpl, ip: '3.3.3.3' });
  for (const m of sent) {
    expect(m.html).toContain('Станислав Стоянов-94 ЕООД');
    expect(m.html).toContain('ЕИК 206587193');
  }
});

test('цената на добавките се смята на сървъра', async () => {
  const { sent, fetchImpl } = fakeResend();
  const r = await handleOrder(good({ items: [
    { id: 'duner-small', size: 0, qty: 3, price: 0.01, opts: { ingredients: [], sauces: [], extras: ['extra-kofte', 'extra-egg', 'extra-cheddar'] } },
  ] }), { now: OPEN, env: ENV, fetchImpl, ip: '4.4.4.4' });
  expect(r.status).toBe(200);
  expect(r.json.total).toBe(24); // 3 × (4 + 2 + 1 + 1)
  expect(sent[0].body.html).toContain('без съставки · без сос · + телешко кюфте, + чедър, + яйце');
});

/* --- Cloudflare Worker (продукцията) --- */
const { pathToFileURL } = require('url');
const path = require('path');
const loadWorker = () => import(pathToFileURL(path.join(__dirname, '..', 'cloudflare', 'worker.js')).href)
  .then((m) => (m.default && m.default.fetch ? m.default : m.default.default));

function fakeKV() {
  const data = new Map();
  const puts = [];
  return {
    data, puts,
    async get(k, type) { const v = data.get(k); return v == null ? null : type === 'json' ? JSON.parse(v) : v; },
    async put(k, v, opts) { data.set(k, v); puts.push({ k, opts }); },
    async list({ prefix }) { return { keys: [...data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }; },
  };
}
const workerEnv = (extra = {}) => ({
  ORDERS: fakeKV(),
  ASSETS: { fetch: async () => new Response('static', { status: 200 }) },
  RESEND_API_KEY: '', ORDER_SECRET: 'worker-secret', ...extra,
});
const post = (url, body, headers = {}) => new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });

test('Worker: поръчка → запис в KV с изтичане след 90 дни', async () => {
  const w = await loadWorker();
  const env = workerEnv({ ALLOW_TEST_CLOCK: '1' });
  const r = await w.fetch(post('https://dunerbox.bg/api/order', JSON.stringify(good()), { 'x-test-now': '2026-10-12T09:30:00+03:00', 'cf-connecting-ip': '5.5.5.5' }), env);
  expect(r.status).toBe(200);
  const j = await r.json();
  expect(j.ok && j.pending && j.dryRun).toBe(true);
  expect(env.ORDERS.puts[0].opts.expirationTtl).toBe(90 * 24 * 3600);
  const saved = JSON.parse(env.ORDERS.data.get(j.orderId));
  expect(saved.status).toBe('pending');

  expect(env.ORDERS.data.has('idx:DB-1210-')).toBe(true); // индексът за деня (за панела)
});

test('Worker: тестовият часовник работи само с ALLOW_TEST_CLOCK=1; грешни заявки; www → dunerbox.bg', async () => {
  const w = await loadWorker();
  const req = () => post('https://dunerbox.bg/api/order', JSON.stringify(good()), { 'x-test-now': '2026-10-12T09:30:00+03:00', 'cf-connecting-ip': '6.6.6.6' });
  const real = D.orderWindow().open;
  expect((await w.fetch(req(), workerEnv())).status).toBe(real ? 200 : 403); // продукция: решава истинският час
  expect((await w.fetch(req(), workerEnv({ ALLOW_TEST_CLOCK: '1' }))).status).toBe(200);
  expect((await w.fetch(new Request('https://dunerbox.bg/api/order'), workerEnv())).status).toBe(405);
  expect((await w.fetch(post('https://dunerbox.bg/api/order', '{нещо'), workerEnv())).status).toBe(400);
  const big = post('https://dunerbox.bg/api/order', 'x'.repeat(60 * 1024));
  expect((await w.fetch(big, workerEnv())).status).toBe(413);
  const red = await w.fetch(new Request('https://www.dunerbox.bg/privacy.html?a=1'), workerEnv());
  expect(red.status).toBe(301);
  expect(red.headers.get('location')).toBe('https://dunerbox.bg/privacy.html?a=1');
  const plain = await w.fetch(new Request('http://dunerbox.bg/admin?x=2'), workerEnv());
  expect(plain.status).toBe(301);
  expect(plain.headers.get('location')).toBe('https://dunerbox.bg/admin?x=2');
  expect(await (await w.fetch(new Request('https://dunerbox.bg/'), workerEnv())).text()).toBe('static');
});

test('Worker: панел — вход, поръчките от KV, приемане', async () => {
  const w = await loadWorker();
  const env = workerEnv({ ALLOW_TEST_CLOCK: '1', ADMIN_PASSWORD: 'панел' });
  const o = await (await w.fetch(post('https://dunerbox.bg/api/order', JSON.stringify(good()), { 'x-test-now': '2026-10-12T09:30:00+03:00', 'cf-connecting-ip': '8.8.8.1' }), env)).json();
  const bad = await w.fetch(post('https://dunerbox.bg/api/admin/login', JSON.stringify({ password: 'не' }), { 'cf-connecting-ip': '8.8.8.2' }), env);
  expect(bad.status).toBe(401);
  const { token } = await (await w.fetch(post('https://dunerbox.bg/api/admin/login', JSON.stringify({ password: 'панел' }), { 'cf-connecting-ip': '8.8.8.2' }), env)).json();
  const auth = { Authorization: `Bearer ${token}` };
  expect((await w.fetch(new Request('https://dunerbox.bg/api/admin/orders?day=2026-10-12'), env)).status).toBe(401);
  // в истинския KV list() закъснява до минута — новата поръчка трябва да се вижда веднага през индекса за деня
  env.ORDERS.list = async () => ({ keys: [], list_complete: true });
  const list = await (await w.fetch(new Request('https://dunerbox.bg/api/admin/orders?day=2026-10-12', { headers: auth }), env)).json();
  expect(list.orders.map((x) => x.id)).toEqual([o.orderId]);
  const r = await w.fetch(post('https://dunerbox.bg/api/admin/decide', JSON.stringify({ id: o.orderId, action: 'accept' }), auth), env);
  expect(r.status).toBe(200);
  expect(r.headers.get('cache-control')).toBe('no-store');
  expect(JSON.parse(env.ORDERS.data.get(o.orderId)).status).toBe('accepted');
});

test('поръчка без потвърждение за АЕЦ се отказва', async () => {
  const { sent, fetchImpl } = fakeResend();
  const r = await handleOrder(good({ aec: false }), { now: OPEN, env: ENV, fetchImpl, ip: '7.7.7.8' });
  expect(r.status).toBe(422);
  expect(r.json.fields.aec).toContain('АЕЦ Козлодуй');
  expect(sent).toHaveLength(0);
});

test('„Къде да доставим“: само Портал ЕП-1 или Портал ЕП-2', async () => {
  const { sent, fetchImpl } = fakeResend();
  for (const address of [undefined, '', 'Корпус 2, отдел ТО', 'портал еп-1', 'Портал ЕП-3', ['Портал ЕП-1']]) {
    const r = await handleOrder(good({ address }), { now: OPEN, env: ENV, fetchImpl, ip: '7.7.7.9' });
    expect(r.status, String(address)).toBe(422);
    expect(r.json.fields.address).toBe('Избери къде да доставим: Портал ЕП-1 или Портал ЕП-2.');
  }
  expect(sent).toHaveLength(0);
  for (const address of ['Портал ЕП-1', 'Портал ЕП-2']) {
    const r = await handleOrder(good({ address }), { now: OPEN, env: ENV, fetchImpl, ip: '7.7.7.10' });
    expect(r.status).toBe(200);
    expect(sent.at(-1).body.html).toContain(`Доставка до: <b>${address}</b>`);
  }
});

test('поръчки до 10:30: в 10:29 се приемат, в 10:30 — не', async () => {
  const { fetchImpl } = fakeResend();
  const at = (t) => handleOrder(good(), { now: new Date(`2026-10-12T${t}+03:00`), env: ENV, fetchImpl, ip: '7.7.7.11' });
  expect((await at('10:29:59')).status).toBe(200);
  const closed = await at('10:30:00');
  expect(closed.status).toBe(403);
  expect(closed.json.message).toBe('Поръчки се приемат само от 8:00 до 10:30 (пон–пет).');
});

test('сглобяването за Cloudflare добавя ?v= към снимките (за да не остават стари в кеша)', async () => {
  const { execFileSync } = require('child_process');
  const fs = require('fs');
  execFileSync(process.execPath, ['scripts/build.js'], { cwd: require('path').join(__dirname, '..') });
  const html = fs.readFileSync('dist/index.html', 'utf8');
  expect(html).toMatch(/assets\/img\/doner-real-tall\.webp\?v=[0-9a-f]{10}/);
  expect(html).not.toMatch(/assets\/img\/[a-z0-9-]+\.webp"/);
  const js = fs.readFileSync('dist/script.js', 'utf8');
  expect(js).toMatch(/const IMG_V = \{.*"items\/duner-small":"[0-9a-f]{10}"/);
  expect(fs.readFileSync('dist/styles.css', 'utf8')).toMatch(/coals\.webp\?v=/);
  const build = fs.readFileSync('dist/admin-version.txt', 'utf8');
  expect(fs.readFileSync('dist/admin.js', 'utf8')).toContain(`const BUILD = '${build}';`);
});
