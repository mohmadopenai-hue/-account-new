'use strict';
const $ = id => document.getElementById(id);
const load = (k, d) => { try { return JSON.parse(localStorage.getItem('shop.' + k)) ?? d; } catch { return d; } };
const keep = (k, v) => localStorage.setItem('shop.' + k, JSON.stringify(v));
let token = load('token', ''), role = load('role', ''), me = load('me', '');
const CACHED = ['items', 'parties?kind=customer', 'settings', 'currencies', 'wallets', 'warehouses'];  // ما يلزم للبيع دون اتصال
const native = window.AndroidShop;  // موجود داخل تطبيق الأندرويد فقط
const onPhone = () => !!native && native.isLocal();  // التطبيق يعمل وحده دون خادم
const printPage = () => (native ? native.print() : window.print());
function timeout(ms) { const c = new AbortController(); setTimeout(() => c.abort(), ms); return c.signal; }
async function prefetch() { try { for (const path of CACHED) await api(path); } catch { /* تبقى النسخة المحفوظة */ } }

// ---------- أدوات ----------
function el(tag, props, ...kids) {
  const n = Object.assign(document.createElement(tag), props || {});
  n.append(...kids.flat(Infinity).filter(k => k !== null && k !== undefined && k !== false));
  return n;
}
const money = v => (v < 0 ? '\u200E' : '') + (v / 100).toLocaleString('en', {maximumFractionDigits: 2});
const count = v => (v / 1000).toLocaleString('en', {maximumFractionDigits: 3});
const minor = v => Math.round(Number(v || 0) * 100);
const milli = v => Math.round(Number(v || 0) * 1000);
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random());
const TYPES = {sale: 'بيع', sale_return: 'مرتجع مبيعات', purchase: 'شراء', purchase_return: 'مرتجع مشتريات', receipt: 'سند قبض',
  payment: 'سند صرف', void: 'إلغاء فاتورة', exchange: 'مصارفة', expense: 'مصروف', drawing: 'مسحوبات', opening: 'قيد افتتاحي', stock_add: 'رصيد صنف جديد', transfer: 'تحويل مخزني', manual: 'قيد يدوي', stocktake: 'جرد', cash_count: 'عدّ الصندوق'};

function note(text, ok) { $('msg').textContent = text; $('msg').className = ok ? 'ok' : ''; }

const offlineError = () => Object.assign(new Error('لا يوجد اتصال بالخادم. هذه العملية تحتاج اتصالاً.'), {offline: true});
function setSession(t, r, name) { token = t; role = r; me = name; keep('token', t); keep('role', r); keep('me', name); }
async function api(path, body) {
  let res;
  try {
    res = await fetch('/api/' + path, {method: body ? 'POST' : 'GET',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
      body: body ? JSON.stringify(body) : undefined, signal: timeout(8000)});
  } catch { res = null; }
  if (!res || res.status >= 500) {
    if (!body && CACHED.includes(path) && load(path)) return load(path);
    throw offlineError();
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && token && path !== 'login') { setSession('', '', ''); location.hash = ''; render(); }
  if (!res.ok) throw Object.assign(new Error(typeof data.detail === 'string' ? data.detail : 'تحقق من المدخلات'), {status: res.status});
  if (!body && CACHED.includes(path)) keep(path, data);
  return data;
}

// ---------- طابور المزامنة ----------
let syncing = false;
const queue = () => load('queue', []);
function showPending() {
  const n = queue().length;
  $('pending').textContent = n ? `بانتظار المزامنة: ${n}` : '';
}
async function flush() {
  if (syncing || !token) return;
  syncing = true;
  try {
    for (const q of queue().filter(x => x.user === me)) {
      try {
        const r = await api('sync', q.sale);
        keep('queue', queue().filter(x => x.sale.client_ref !== q.sale.client_ref));
        if (r.status === 'held') note('فاتورة معلّقة تحتاج المدير: ' + r.reason);
      } catch (x) {
        if (x.offline || x.status === 401) break;
        note('تعذرت مزامنة فاتورة: ' + x.message);
      }
    }
  } finally { syncing = false; showPending(); }
}
function sellOffline(sale, total) {
  keep('queue', [...queue(), {user: me, total, sale}]);
  const items = load('items', []);  // تقدير المتوفر محلياً حتى المزامنة
  for (const r of sale.rows) {
    const it = items.find(i => i.id === r.item_id);
    if (it && it.kind === 'stock') it.qty -= r.qty * (r.pack ? it.pack_size : 1);
    if (it && it.kind === 'composite') {
      for (const p of it.components) {
        const x = items.find(i => i.id === p.component_id);
        if (x) x.qty -= (r.components?.[p.component_id] ?? p.qty) * r.qty / 1000;
      }
      it.available -= r.qty / 1000;
    }
  }
  keep('items', items); showPending();
}

function input(label, type = 'text', value = '') {
  const i = el('input', {type, value});
  if (type === 'number') { i.step = 'any'; i.min = 0; i.inputMode = 'decimal'; }
  return [el('label', null, label, i), i];
}
function select(label, options) {
  const s = el('select', null, options.map(([v, t]) => el('option', {value: v}, t)));
  return [el('label', null, label, s), s];
}
const card = (...k) => el('div', {className: 'card'}, k);
const cols = (...k) => el('div', {className: 'cols'}, k);
const row = (a, b) => el('div', {className: 'row'}, el('span', null, a), el('strong', null, b));
const table = (head, rows) => card(el('div', {className: 'scroll'}, el('table', null,
  el('tr', null, head.map(h => el('th', null, h))), rows.map(r => el('tr', null, r.map(c => el('td', null, c)))))));
const link = (text, href) => el('a', {className: 'plain', href}, text);
function button(text, fn, ghost) {
  const b = el('button', {type: 'button', className: ghost ? 'ghost' : ''}, text);
  b.onclick = async () => {
    note(''); b.disabled = true;
    try { await fn(); } catch (x) { note(x.message); }
    b.disabled = false;
  };
  return b;
}
const need = (cond, text) => { if (!cond) throw new Error(text); };
// توحيد الحروف العربية حتى يجد البحث «احمر» و«أحمر»
const fold = t => String(t || '').toLowerCase().replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/[\u064B-\u0652]/g, '').trim();
function scanButton(onCode) {
  if (!native || !native.scan) return false;
  return button('مسح الباركود بالكاميرا', () => { window.onScan = onCode; native.scan(); }, true);
}
// بحث فوري: تظهر النتائج من أول حرف بالاسم أو المجموعة أو الباركود
function picker(items, label, onPick) {
  const [a, find] = input(label);
  find.autocomplete = 'off';
  const box = el('div', {className: 'results'});
  const exact = code => items.find(i => i.barcode === code || i.pack_barcode === code);
  const choose = (i, pack) => { find.value = ''; box.replaceChildren(); note(''); onPick(i, pack); };
  function show() {
    const q = fold(find.value);
    const found = !q ? [] : items.filter(i => fold(i.name).includes(q) || fold(i.category).includes(q) || (i.barcode || '').startsWith(q))
      .sort((x, y) => fold(y.name).startsWith(q) - fold(x.name).startsWith(q)).slice(0, 8);
    box.replaceChildren(...found.map(i => {
      const b = el('button', {type: 'button', className: 'result'}, el('span', null, i.name),
        el('small', null, `${money(i.price)} · ${i.kind === 'composite' ? 'خلطة' : count(i.qty) + ' ' + i.unit}`));
      b.onclick = () => choose(i, false); return b;
    }), ...(q && !found.length ? [el('small', null, 'لا يوجد صنف بهذا الاسم')] : []));
  }
  function byCode(code) {
    const it = exact(code);
    if (it) choose(it, it.pack_barcode === code); else { find.value = code; show(); note('باركود غير معروف: ' + code); }
  }
  find.oninput = show;
  find.onkeydown = ev => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    const code = find.value.trim();
    if (exact(code)) byCode(code); else box.querySelector('button')?.click();
  };
  return el('div', null, a, box, scanButton(byCode));
}
// طريقة الدفع: نقداً أو آجل أو إحدى المحافظ
async function payment(label, credit = true) {
  const wallets = await api('wallets');
  const [a, method] = select(label, [['cash', 'نقداً'], ...(credit ? [['credit', 'آجل']] : []), ...wallets.map(w => [String(w.id), `محفظة ${w.name}`])]);
  return {node: a, method, get wallet() { return Number(method.value) || null; }, get credit() { return method.value === 'credit'; }};
}
const boxes = async () => [['', 'الصندوق النقدي'], ...(await api('wallets')).map(w => [String(w.id), `محفظة ${w.name}`])];
const places = async () => (await api('warehouses')).map(w => [String(w.id), w.name]);
function share(phone, text, channel) {
  if (native && native.share) return native.share(channel, phone, text);
  const url = channel === 'sms' ? `sms:${phone}?body=${encodeURIComponent(text)}` : `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
  window.open(url, '_blank');
}
const itemOptions = (items, keep) => items.filter(keep || (() => true)).map(i => [i.id, i.name]);
const partyOptions = list => list.map(p => [p.id, p.name]);

// ---------- العملات (تُحسب الدفاتر بالريال اليمني) ----------
const BASE = 'ريال يمني';
const NAMES = {SAR: 'ريال سعودي', USD: 'دولار'};
const curName = code => (code ? NAMES[code] || code : BASE);
const currencies = () => api('currencies').then(list => { list.forEach(c => { NAMES[c.code] = c.name; }); return list; });
const active = list => [['', BASE], ...list.filter(c => c.rate > 0).map(c => [c.code, c.name])];
const toFx = (amount, rate) => Math.round(amount * 100 / rate);
const toBase = (amount, rate) => Math.round(amount * rate / 100);
const balances = p => [money(p.balance), ...Object.entries(p.foreign || {}).map(([c, v]) => `${money(v)} ${curName(c)}`)].join(' | ');

// ---------- الشاشات ----------
const screens = {};
const screen = (name, title, fn, managerOnly) => { screens[name] = {title, fn, managerOnly}; };

async function setupScreen(v) {
  const [a, name] = input('اسم المدير'), [b, pin] = input('الرمز السري (6 خانات أو أكثر)', 'password'), [c, again] = input('أعد كتابة الرمز', 'password');
  const demo = el('input', {type: 'checkbox'});
  v.append(card('أول تشغيل: أنشئ حساب المدير. احفظ الرمز، فلا يمكن استرجاعه.', a, b, c,
    el('label', null, demo, ' إضافة بيانات تجريبية (للتجربة فقط)'),
    button('إنشاء الحساب', async () => {
      need(pin.value === again.value, 'الرمزان غير متطابقين');
      await api('setup', {name: name.value.trim(), pin: pin.value, demo: demo.checked});
      const r = await api('login', {name: name.value.trim(), pin: pin.value});
      setSession(r.token, r.role, name.value.trim()); location.hash = 'home'; await render(); prefetch();
    })), button('لدي نسخة احتياطية', () => native.restore(), true));
}
async function loginScreen(v) {
  if (onPhone() && (await api('setup')).needed) return setupScreen(v);
  const [a, name] = input('اسم المستخدم'), [b, pin] = input('الرمز السري', 'password');
  const go = button('دخول', async () => {
    const r = await api('login', {name: name.value, pin: pin.value});
    setSession(r.token, r.role, name.value); location.hash = 'home'; render(); flush().then(prefetch);
  });
  pin.onkeydown = e => { if (e.key === 'Enter') go.click(); };
  v.append(card(a, b, go), native && button(onPhone() ? 'الربط بخادم المحل' : 'عنوان الخادم', () => native.settings(), true));
}

screen('home', 'الرئيسية', async v => {
  const d = await api('dashboard').catch(x => { if (!x.offline) throw x; return null; });
  v.append(d ? card(row('مبيعات اليوم', money(d.sales)), d.cash !== undefined && row('الصندوق', money(d.cash)),
    d.profit !== undefined && row('صافي ربح اليوم', money(d.profit))) : card('تعمل الآن دون اتصال. البيع متاح.'));
  if (d && d.foreign_cash) {
    await currencies();
    for (const [c, value] of Object.entries(d.foreign_cash)) v.append(card(row(`صندوق ${curName(c)}`, money(value))));
    if (d.wallets?.length) v.append(card(d.wallets.map(w => row(`محفظة ${w.name}${w.currency ? ' — ' + curName(w.currency) : ''}`, money(w.amount)))));
  }
  const low = (await api('items').catch(() => [])).filter(isLow);
  if (low.length) v.append(el('a', {className: 'card alert', href: '#items'}, `أصناف قاربت على النفاد: ${low.length} — ${low.slice(0, 3).map(i => i.name).join('، ')}`));
  const soon = await api('expiring').catch(() => []);
  if (soon.length) v.append(el('a', {className: 'card alert', href: '#expiry'}, `أصناف تنتهي خلال شهر أو انتهت: ${soon.length}`));
  const groups = [
    ['المبيعات', [['sale', 'فاتورة مبيعات'], ['invoices', 'الفواتير ومرتجع المبيعات'], ['customers', 'العملاء']]],
    ['المشتريات', [['purchase', 'فاتورة مشتريات'], ['purchases', 'المشتريات ومرتجعها'], ['suppliers', 'الموردون']]],
    ['الأصناف والمخازن', [['newitem', 'إضافة صنف'], ['items', 'الأصناف'], ['composite', 'صنف مركّب'], ['warehouses', 'المخازن والتحويل'], ['stocktake', 'الجرد'], ['expiry', 'تواريخ الانتهاء']]],
    ['الصندوق والمحافظ', [['vouchers', 'السندات'], ['wallets', 'المحافظ'], ['exchange', 'مصارفة وتحويل'], ['cash', 'عدّ الصندوق'], ['currencies', 'العملات']]],
    ['المحاسبة والتقارير', [['opening', 'الأرصدة الافتتاحية'], ['journal', 'سند قيد'], ['ledger', 'دفتر الأستاذ'], ['trial', 'ميزان المراجعة'], ['income', 'قائمة الدخل والمركز المالي']]],
    ['الإعدادات', [['shop', 'هوية المحل'], ['users', 'المستخدمون'], ['backup', 'النسخ الاحتياطي'], ['sync', 'المزامنة']]]];
  for (const [title, list] of groups) {
    const seen = list.filter(([k]) => role === 'manager' || !screens[k].managerOnly);
    if (seen.length) v.append(el('h3', null, title), el('div', {className: 'grid'}, seen.map(([k, t]) => el('a', {className: 'tile', href: '#' + k}, t))));
  }
  v.append(button('خروج', () => {
      if (queue().length && !confirm('توجد فواتير لم تُزامن. ستبقى محفوظة على هذا الجهاز حتى تدخل بنفس الاسم. خروج؟')) return;
      setSession('', '', ''); location.hash = ''; render(); }, true),
    native && button(onPhone() ? 'الربط بخادم المحل' : 'عنوان الخادم', () => native.settings(), true));
});

async function shopHeader() {
  const s = await api('settings').catch(() => ({}));
  return {name: s.name || '', top: el('div', {className: 'receipt-head'}, s.name && el('h2', null, s.name), s.phone && el('div', null, s.phone), s.address && el('div', null, s.address)),
    bottom: el('div', {className: 'receipt-head'}, s.footer || '')};
}
screen('sale', 'فاتورة بيع', async v => {
  const items = await api('items');
  const customers = await api('parties?kind=customer');
  const shop = await shopHeader();
  const rates = await currencies();
  const [m, currency] = select('عملة الدفع', active(rates));
  const rateNow = () => rates.find(c => c.code === currency.value)?.rate || 0;
  const cart = [];
  let ref = uuid(), chosen = null;
  const pay = await payment('طريقة الدفع');
  const [w, place] = select('البيع من', await places());
  w.hidden = place.options.length < 2;
  const [u, unit] = select('البيع بـ', []);
  const [b, qty] = input('العدد / الكمية', 'number', 1);
  const [c, customer] = select('العميل', [['', 'زبون نقدي'], ...partyOptions(customers)]);
  const [d, paid] = input('المدفوع (فارغ = كامل المبلغ)', 'number');
  const [e, discount] = input('الخصم', 'number');
  const parts = el('div'), list = el('div'), held = el('div'), panel = el('div');
  const find = picker(items, 'ابحث عن صنف أو امسح الباركود', (it, pack) => {
    if (pack) return put(it, 1000, true);  // باركود الكرتون يضيفه مباشرة
    chosen = it; qty.value = 1; showParts(); qty.select();
  });
  let fields = [];
  const current = () => chosen;
  function showParts() {
    const it = current(); fields = []; parts.replaceChildren(); panel.hidden = !it;
    u.hidden = !it || !it.pack_size;
    if (!it) return;
    unit.replaceChildren(el('option', {value: ''}, `${it.unit} — ${money(it.price)}`),
      ...(it.pack_size ? [el('option', {value: '1'}, `كرتون (${it.pack_size}) — ${money(it.pack_price)}`)] : []));
    parts.append(el('h3', null, it.name), it.kind === 'composite' ? row('يمكن تركيب', (it.available_in?.[place.value] ?? it.available) + ' علبة')
      : row('المتوفر', `${count(it.stocks?.[place.value] ?? it.qty)} ${it.unit}`));
    if (it.kind !== 'composite') return;
    for (const p of it.components) {
      const [l, i] = input(`${p.name} (${p.unit}) للعلبة`, 'number', p.qty / 1000);
      i.disabled = !it.allow_edit; fields.push([p, i]); parts.append(l);
    }
  }
  const price = l => l.pack ? l.item.pack_price : l.item.price + Math.round(Object.entries(l.custom).reduce((t, [id, q]) => {
    const p = l.item.components.find(x => x.component_id == id); return t + (q - p.qty) * p.extra_price / 1000; }, 0));
  const lineTotal = l => Math.round(price(l) * l.qty / 1000);
  const label = l => `${l.item.name}${l.pack ? ' (كرتون)' : ''} × ${count(l.qty)}`;
  const cartTotal = () => cart.reduce((t, l) => t + lineTotal(l), 0);
  function showCart() {
    list.replaceChildren(...cart.map((l, n) => card(row(label(l), money(lineTotal(l))),
      button('حذف السطر', () => { cart.splice(n, 1); showCart(); }, true))),
      el('div', {className: 'card tint'}, row('المجموع قبل الخصم', money(cartTotal())),
        currency.value && row(`بـ${curName(currency.value)}`, money(toFx(cartTotal(), rateNow())))));
  }
  function put(it, amount, pack, custom = {}) {
    const same = !Object.keys(custom).length && cart.find(l => l.item.id === it.id && l.pack === pack && !Object.keys(l.custom).length);
    if (same) same.qty += amount; else cart.push({item: it, qty: amount, pack, custom});
    showCart();
  }
  // الفواتير المعلّقة تُحفظ على هذا الجهاز فقط، ولا تخصم شيئاً من المخزون
  function showHeld() {
    const saved = load('parked', []);
    held.replaceChildren(...saved.map(h => card(row(`فاتورة معلّقة — ${h.time}`, h.lines.length + ' سطر'),
      button('استرجاع', () => {
        need(!cart.length, 'احفظ الفاتورة الحالية أو علّقها أولاً');
        for (const x of h.lines) { const it = items.find(i => i.id === x.id); if (it) cart.push({item: it, qty: x.qty, pack: x.pack, custom: x.custom}); }
        customer.value = h.customer;
        keep('parked', load('parked', []).filter(y => y.key !== h.key)); showCart(); showHeld();
      }, true))));
  }
  const park = button('تعليق الفاتورة', () => {
    need(cart.length, 'الفاتورة فارغة');
    keep('parked', [...load('parked', []), {key: uuid(), time: new Date().toLocaleTimeString('ar'), customer: customer.value,
      lines: cart.map(l => ({id: l.item.id, qty: l.qty, pack: l.pack, custom: l.custom}))}]);
    cart.length = 0; showCart(); showHeld();
  }, true);
  place.onchange = showParts;
  currency.onchange = () => { paid.value = discount.value = ''; showCart(); };
  const add = button('إضافة إلى الفاتورة', () => {
    const it = current(); need(it, 'ابحث عن الصنف أولاً'); need(milli(qty.value) > 0, 'أدخل الكمية');
    const custom = {};
    for (const [p, i] of fields) if (milli(i.value) !== p.qty) custom[p.component_id] = milli(i.value);
    put(it, milli(qty.value), !!unit.value, custom);
    chosen = null; showParts();
  }, true);
  const save = button('حفظ الفاتورة', async () => {
    need(cart.length, 'أضف صنفاً إلى الفاتورة أولاً');
    need(!pay.credit || customer.value, 'البيع الآجل يتطلب اختيار العميل');
    const sale = {client_ref: ref, customer_id: customer.value ? Number(customer.value) : null, wallet_id: pay.wallet, warehouse_id: Number(place.value),
      paid: paid.value === '' ? (pay.credit ? 0 : null) : minor(paid.value), discount: minor(discount.value), currency: currency.value || null,
      rows: cart.map(l => ({item_id: l.item.id, qty: l.qty, pack: l.pack, components: Object.keys(l.custom).length ? l.custom : null}))};
    try {
      location.hash = 'doc/' + (await api('sales', sale)).id;
    } catch (x) {
      if (!x.offline) throw x;
      const rate = sale.currency ? rateNow() : 0;
      const baseTotal = cartTotal() - (rate ? toBase(sale.discount, rate) : sale.discount);
      const total = rate ? toFx(baseTotal, rate) : baseTotal;
      if (rate) sale.rate = rate;
      need(total > 0 && (sale.paid ?? total) <= total, 'راجع الخصم والمدفوع');
      need((sale.paid ?? total) === total || sale.customer_id, 'البيع الآجل يتطلب اختيار العميل');
      sale.at = new Date().toISOString();
      sale.rows.forEach((r, n) => { r.charged = price(cart[n]); });
      sellOffline(sale, baseTotal);
      v.replaceChildren(shop.top, card(el('h3', null, 'حُفظت الفاتورة على الجهاز'), row('رقم مؤقت', ref.slice(0, 8)),
        cart.map(l => row(label(l), money(lineTotal(l)))), row(`الإجمالي (${curName(sale.currency)})`, money(total)),
        row('المدفوع', money(sale.paid ?? total)), el('small', {className: 'noprint'}, 'تُرسل تلقائياً عند عودة الاتصال.')), shop.bottom,
        button('طباعة', printPage), button('فاتورة جديدة', () => render(), true));
    }
  });
  panel.append(parts, u, b, add); panel.className = 'card';
  v.append(held, card(w, find), panel, list, card(c, pay.node, m, d, role === 'manager' && e, save, park));
  showParts(); showCart(); showHeld();
});

screen('doc', 'تفاصيل الفاتورة', async (v, id) => {
  const d = await api('docs/' + Number(id));
  const shop = await shopHeader();
  await currencies();
  v.append(shop.top, card(d.voided_by && row('الحالة', 'ملغاة'), row('النوع', TYPES[d.type]), row('الرقم', d.id), row('التاريخ', d.created), d.party && row('الطرف', d.party), d.wallet && row('المحفظة', d.wallet), d.warehouse && row('المخزن', d.warehouse), d.memo && row('تنبيه', d.memo),
    d.currency ? [row(`الإجمالي (${curName(d.currency)})`, money(d.fx_total)), row(`المدفوع (${curName(d.currency)})`, money(d.fx_paid)),
      row(`المعادل بال${BASE}`, money(d.total))] : [row('الإجمالي', money(d.total)), row('المدفوع', money(d.paid))]));
  if (d.type === 'sale') {
    const amount = d.currency ? `${money(d.fx_total)} ${curName(d.currency)}` : `${money(d.total)} ${BASE}`;
    const rest = d.currency ? d.fx_total - d.fx_paid : d.total - d.paid;
    const text = [shop.name, `فاتورة رقم ${d.id} — ${d.created.slice(0, 10)}`, ...d.lines.map(l => `• ${l.name} × ${count(l.qty)} = ${money(l.amount)}`),
      `الإجمالي: ${amount}`, rest > 0 ? `المتبقي عليكم: ${money(rest)}` : ''].filter(Boolean).join('\n');
    let phone = (d.phone || '').replace(/\D/g, '').replace(/^00/, '');
    if (/^7\d{8}$/.test(phone)) phone = '967' + phone;  // رقم يمني دون مفتاح الدولة
    v.append(el('div', {className: 'noprint card tint'}, button('طباعة', printPage),
      cols(button('واتساب', () => share(phone, text, 'whatsapp'), true), button('رسالة نصية', () => share(phone, text, 'sms'), true)),
      button('فاتورة جديدة', () => { location.hash = 'sale'; }, true)));
  }
  const canReturn = role === 'manager' && !d.voided_by && (d.type === 'sale' || d.type === 'purchase');
  for (const l of d.lines) {
    const parts = l.details && l.details.startsWith('[') ? JSON.parse(l.details).map(p => `${p.name} ${count(p.qty)}`).join(' · ') : l.details;
    const box = card(row(`${l.name} × ${count(l.qty)}`, money(l.amount)), parts && el('small', null, parts),
      l.ret_qty > 0 && row('المرتجع', count(l.ret_qty)));
    if (canReturn && l.ret_qty < l.qty) {
      const [a, qty] = input('كمية المرتجع', 'number', count(l.qty - l.ret_qty).replace(/,/g, ''));
      const [b, refund] = select('رد القيمة', d.type === 'sale' ? [['cash', 'نقداً'], ['account', 'خصم من الحساب']] : [['account', 'خصم من الحساب'], ['cash', 'نقداً']]);
      const [c, state] = select('حالة المرتجع', [['1', 'صالح للبيع'], ['', 'تالف']]);
      const [e, price] = input('سعر بيعه من جديد (فارغ = نفس السعر)', 'number');
      const isSale = d.type === 'sale';
      box.append(el('div', {className: 'noprint'}, cols(a, b), isSale && c, isSale && l.kind === 'composite' && e,
        button('تسجيل المرتجع', async () => {
          const body = {line_id: l.id, qty: milli(qty.value), refund: refund.value};
          if (isSale) Object.assign(body, {resellable: !!state.value, new_price: price.value === '' ? null : minor(price.value)});
          await api(isSale ? 'returns' : 'purchase-returns', body);
          await render(); note('تم تسجيل المرتجع', true);
        }, true)));
    }
    v.append(box);
  }
  v.append(shop.bottom, button('طباعة', printPage));
  if (role === 'manager' && d.type === 'sale' && !d.voided_by && !d.lines.some(l => l.ret_qty)) {
    const [a, reason] = input('سبب الإلغاء');
    v.append(el('div', {className: 'card noprint'}, a, button('إلغاء الفاتورة', async () => {
      need(reason.value.trim(), 'اكتب سبب الإلغاء');
      if (!confirm('إلغاء الفاتورة وإرجاع أصنافها للمخزن؟')) return;
      await api(`sales/${d.id}/void`, {reason: reason.value.trim()}); await render(); note('أُلغيت الفاتورة', true);
    }, true)));
  }
});

async function docList(v, type) {
  const docs = await api('docs?type=' + type);
  await currencies();
  v.append(docs.length ? table(['رقم', 'النوع', 'الطرف', 'المبلغ', 'التاريخ'], docs.map(d => [
    type === 'voucher' ? d.id : link(String(d.id), '#doc/' + d.id), TYPES[d.type] + (d.voided_by ? ' (ملغاة)' : ''), d.party || d.memo || '—', d.currency ? `${money(d.fx_total)} ${curName(d.currency)}` : money(d.total), d.created.slice(0, 10)]))
    : card('لا توجد عمليات بعد.'));
}
screen('invoices', 'الفواتير والمرتجعات', v => docList(v, 'sale'));
screen('purchases', 'المشتريات', v => docList(v, 'purchase'), true);

const isLow = i => i.kind === 'stock' && i.min_qty > 0 && i.qty <= i.min_qty;
screen('items', 'الأصناف', async v => {
  const items = await api('items');
  const [a, find] = input('بحث بالاسم أو الباركود');
  const box = el('div');
  const show = () => box.replaceChildren(...items.filter(i => fold(i.name).includes(fold(find.value)) || fold(i.category).includes(fold(find.value)) || i.barcode === find.value || i.pack_barcode === find.value).map(i => card(
    row(i.name, money(i.price)),
    i.category && el('small', null, i.category), i.barcode && el('small', null, ' باركود: ' + i.barcode),
    i.kind === 'composite' ? row('يمكن تركيب', i.available + ' علبة') : row('المتوفر', `${count(i.qty)} ${i.unit}`),
    i.pack_size > 0 && row(`كرتون (${i.pack_size})`, money(i.pack_price)),
    isLow(i) && el('strong', {className: 'warn'}, 'قارب على النفاد'),
    i.note && el('small', null, i.note), role === 'manager' && link('تعديل الصنف', '#edititem/' + i.id))));
  find.oninput = show; show();
  v.append(card(a), box);
});

const UNITS = ['حبة', 'جرام', 'مل', 'كيلو', 'لتر', 'علبة'];
// حقول الصنف مشتركة بين الإضافة والتعديل
function itemForm(items, it) {
  const [g, category] = input('المجموعة', 'text', it?.category || '');
  const names = el('datalist', {id: 'groups'}, [...new Set(items.map(i => i.category).filter(Boolean))].map(x => el('option', {value: x})));
  category.setAttribute('list', 'groups');
  const stock = !it || it.kind === 'stock';
  const [k, buy] = input('سعر الشراء', 'number', it ? it.buy_price / 100 : ''), [a, price] = input('سعر البيع', 'number', it ? it.price / 100 : ''),
    [b, code] = input('الباركود', 'text', it?.barcode || ''),
    [c, size] = input('عدد الوحدات في الكرتون (صفر = لا يوجد)', 'number', it?.pack_size || 0),
    [d, packPrice] = input('سعر بيع الكرتون', 'number', it ? it.pack_price / 100 : ''), [e, packCode] = input('باركود الكرتون', 'text', it?.pack_barcode || ''),
    [f, min] = input('نبّهني عندما تصل الكمية إلى', 'number', (it?.min_qty || 0) / 1000);
  return {
    nodes: [g, names, stock && k, a, b, scanButton(x => { code.value = x; }), stock && [c, d, e, f]],
    values: () => ({category: category.value.trim(), price: minor(price.value), buy_price: stock ? minor(buy.value) : 0, barcode: code.value.trim() || null,
      pack_size: stock ? Math.round(Number(size.value || 0)) : 0, pack_price: stock ? minor(packPrice.value) : 0,
      pack_barcode: stock ? packCode.value.trim() || null : null, min_qty: stock ? milli(min.value) : 0}),
  };
}

screen('edititem', 'تعديل صنف', async (v, id) => {
  const items = await api('items'), it = items.find(i => i.id === Number(id));
  need(it, 'الصنف غير موجود');
  const form = itemForm(items, it);
  v.append(card(el('h3', null, it.name), form.nodes, button('حفظ', async () => {
    await api('items/' + it.id, form.values()); location.hash = 'items'; note('تم الحفظ', true);
  })));
}, true);

screen('shop', 'هوية المحل', async v => {
  const s = await api('settings');
  const [a, name] = input('اسم المحل', 'text', s.name), [b, phone] = input('الهاتف', 'tel', s.phone),
    [c, address] = input('العنوان', 'text', s.address), [d, footer] = input('رسالة أسفل الفاتورة', 'text', s.footer);
  v.append(card(a, b, c, d, button('حفظ', async () => {
    await api('settings', {name: name.value, phone: phone.value, address: address.value, footer: footer.value});
    await api('settings'); note('تم الحفظ', true);
  })));
}, true);

screen('newitem', 'إضافة صنف', async v => {
  const items = await api('items');
  const [a, name] = input('اسم الصنف'), [b, unit] = select('الوحدة', UNITS.map(x => [x, x]));
  const form = itemForm(items);
  const [c, qty] = input('الكمية الموجودة الآن (اختياري)', 'number'), [d, expiry] = input('تاريخ الانتهاء (اختياري)', 'date'),
    [w, place] = select('المخزن', await places());
  v.append(card(a, b, form.nodes), card(el('h3', null, 'الرصيد الحالي'), c, d, w,
    el('small', null, 'تُحسب قيمة الكمية بسعر الشراء وتضاف إلى رأس المال. اتركها فارغة إن كنت ستشتريها بفاتورة مشتريات.')),
    button('حفظ الصنف', async () => {
      need(name.value.trim(), 'أدخل اسم الصنف');
      need(!expiry.value || milli(qty.value) > 0, 'تاريخ الانتهاء يحتاج كمية؛ أو أدخله في فاتورة المشتريات');
      await api('items', {name: name.value.trim(), unit: unit.value, ...form.values(), qty: milli(qty.value), expiry: expiry.value || null, warehouse_id: Number(place.value)});
      await render(); note('تم حفظ الصنف', true);
    }));
}, true);

screen('composite', 'صنف مركّب', async v => {
  const items = (await api('items')).filter(i => i.kind === 'stock');
  if (!items.length) return v.append(card('أضف المكوّنات أولاً من «صنف جديد».'));
  const [a, name] = input('اسم الصنف'), [b, price] = input('سعر البيع', 'number');
  const allow = el('input', {type: 'checkbox', checked: true});
  const box = el('div'), summary = el('div', {className: 'card tint'}), rows = [];
  function total() {
    const cost = rows.reduce((s, r) => {
      const it = items.find(i => i.id == r.pick.value); return s + (it.qty ? it.stock_value / it.qty * milli(r.qty.value) : 0); }, 0);
    summary.replaceChildren(row('تكلفة العلبة', money(cost)), row('الربح المتوقع', money(minor(price.value) - cost)));
  }
  function addRow() {
    const [p, pick] = select('المكوّن', itemOptions(items)), [q, qty] = input('المقدار', 'number'), [x, extra] = input('سعر الوحدة الزائدة', 'number');
    const r = {pick, qty, extra};
    const node = card(p, cols(q, x), button('حذف المكوّن', () => { rows.splice(rows.indexOf(r), 1); node.remove(); total(); }, true));
    pick.onchange = qty.oninput = total; rows.push(r); box.append(node); total();
  }
  price.oninput = total;
  v.append(card(a, b), box, button('+ إضافة مكوّن', addRow, true), summary, card(el('label', null, allow, 'السماح بتعديل المقادير عند البيع'),
    button('حفظ الصنف', async () => {
      need(name.value.trim() && minor(price.value) > 0, 'أدخل الاسم والسعر');
      need(rows.length && rows.every(r => milli(r.qty.value) > 0), 'أدخل مقدار كل مكوّن');
      await api('composites', {name: name.value.trim(), price: minor(price.value), allow_edit: allow.checked,
        components: rows.map(r => ({item_id: Number(r.pick.value), qty: milli(r.qty.value), extra_price: minor(r.extra.value)}))});
      location.hash = 'items';
    })));
  addRow();
}, true);

screen('purchase', 'فاتورة مشتريات', async v => {
  const items = (await api('items')).filter(i => i.kind === 'stock'), suppliers = await api('parties?kind=supplier');
  if (!items.length || !suppliers.length) return v.append(card('أضف مورداً وصنفاً أولاً.'), link('إضافة صنف', '#newitem'), ' — ', link('إضافة مورد', '#suppliers'));
  const rates = await currencies();
  const [m, currency] = select('عملة الفاتورة (الأسعار والنقل والمدفوع بها)', active(rates));
  const [a, supplier] = select('المورد', partyOptions(suppliers)), [b, freight] = input('مصاريف النقل', 'number'), [c, paid] = input('المدفوع (فارغ = حسب طريقة الدفع)', 'number');
  const [w, place] = select('إلى مخزن', await places());
  const pay = await payment('طريقة الدفع');
  const rows = [], box = el('div'), summary = el('div', {className: 'card tint'});
  const lineValue = x => Math.round(minor(x.cost.value) * milli(x.qty.value) / 1000);
  const total = () => rows.reduce((t, x) => t + lineValue(x), 0) + minor(freight.value);
  const refresh = () => summary.replaceChildren(row('إجمالي الفاتورة', money(total())));
  function addRow(it, pack) {
    const old = rows.find(r => r.item.id === it.id);
    if (old) { old.qty.value = Number(old.qty.value || 0) + 1; return refresh(); }
    const [q, qty] = input('الكمية', 'number', 1), [u, cost] = input('سعر شراء الوحدة أو الكرتون', 'number', it.buy_price ? it.buy_price / 100 : '');
    const [s, unit] = select('الوحدة', [['1', it.unit], ...(it.pack_size ? [[String(it.pack_size), `كرتون (${it.pack_size})`]] : [])]);
    const [e, expiry] = input('تاريخ الانتهاء (اختياري)', 'date');
    s.hidden = !it.pack_size;
    const r = {item: it, qty, cost, unit, expiry};
    unit.onchange = () => { cost.value = it.buy_price ? it.buy_price * Number(unit.value) / 100 : ''; refresh(); };
    if (pack) { unit.value = String(it.pack_size); unit.onchange(); }
    qty.oninput = cost.oninput = refresh;
    const node = card(el('h3', null, it.name), s, cols(q, u), e, button('حذف السطر', () => { rows.splice(rows.indexOf(r), 1); node.remove(); refresh(); }, true));
    rows.push(r); box.append(node); refresh();
  }
  freight.oninput = refresh; refresh();
  v.append(card(a, m, w, picker(items, 'ابحث عن صنف أو امسح الباركود', addRow), link('صنف غير موجود؟ أضفه', '#newitem')), box, summary,
    card(pay.node, cols(b, c), button('حفظ الفاتورة', async () => {
      need(rows.length && rows.every(r => milli(r.qty.value) > 0 && minor(r.cost.value) > 0), 'أضف الأصناف وأكمل الكمية والسعر');
      const r = await api('purchases', {currency: currency.value || null, supplier_id: Number(supplier.value), freight: minor(freight.value),
        paid: paid.value === '' ? (pay.credit ? 0 : total()) : minor(paid.value), wallet_id: pay.wallet, warehouse_id: Number(place.value),
        expiry: rows.map(x => x.expiry.value || null),
        rows: rows.map(x => ({item_id: x.item.id, qty: milli(x.qty.value) * Number(x.unit.value), value: lineValue(x)}))});
      location.hash = 'doc/' + r.id; note('تم حفظ فاتورة المشتريات', true);
    })));
}, true);

screen('warehouses', 'المخازن والتحويل', async v => {
  const list = await api('warehouses'), items = (await api('items')).filter(i => i.kind === 'stock');
  const [a, name] = input('اسم المخزن الجديد');
  v.append(card(a, button('إضافة مخزن', async () => {
    need(name.value.trim(), 'أدخل الاسم'); await api('warehouses', {name: name.value.trim()}); await render();
  })));
  for (const w of list) {
    const inside = items.filter(i => i.stocks[w.id] > 0);
    v.append(card(el('h3', null, w.name), inside.length ? inside.map(i => row(i.name, `${count(i.stocks[w.id])} ${i.unit}`)) : 'فارغ'));
  }
  if (list.length < 2) return;
  const options = list.map(w => [String(w.id), w.name]);
  const [b, source] = select('من مخزن', options), [c, target] = select('إلى مخزن', options), [d, qty] = input('الكمية', 'number');
  target.value = options[1][0];
  let chosen = null;
  const picked = el('strong', null, 'لم يُختر صنف');
  v.append(card(el('h3', null, 'تحويل بين المخازن'), b, c, picker(items, 'الصنف المراد تحويله', i => { chosen = i; picked.textContent = i.name; }), picked, d,
    button('تحويل', async () => {
      need(chosen && milli(qty.value) > 0, 'اختر الصنف والكمية');
      await api('transfer', {item_id: chosen.id, source: Number(source.value), target: Number(target.value), qty: milli(qty.value)});
      await render(); note('تم التحويل', true);
    })));
}, true);

screen('wallets', 'المحافظ', async v => {
  const list = await api('wallets'), d = await api('dashboard');
  await currencies();
  const [a, name] = input('اسم محفظة جديدة');
  v.append(list.map(w => {
    const amounts = d.wallets.filter(x => x.id === w.id);
    return card(el('h3', null, w.name), amounts.length ? amounts.map(x => row(curName(x.currency), money(x.amount))) : row('الرصيد', '0'));
  }), card(a, button('إضافة محفظة', async () => {
    need(name.value.trim(), 'أدخل الاسم'); await api('wallets', {name: name.value.trim()}); await render();
  })));
}, true);

screen('expiry', 'تواريخ الانتهاء', async v => {
  const [a, days] = select('اعرض ما ينتهي خلال', [['30', 'شهر'], ['90', 'ثلاثة أشهر'], ['180', 'ستة أشهر'], ['3650', 'كل التواريخ']]);
  const box = el('div');
  const today = new Date().toISOString().slice(0, 10);
  const show = async () => {
    const list = await api('expiring?days=' + days.value);
    box.replaceChildren(list.length ? table(['الصنف', 'الكمية', 'ينتهي في'], list.map(x => [x.name, `${count(x.qty)} ${x.unit}`,
      x.expiry < today ? el('strong', {className: 'warn'}, x.expiry + ' (منتهٍ)') : x.expiry])) : card('لا توجد أصناف.'));
  };
  days.onchange = show;
  v.append(card(a), box); await show();
});

async function partyScreen(v, kind) {
  await currencies();
  const list = await api('parties?kind=' + kind);
  const customer = kind === 'customer';
  const [a, name] = input(customer ? 'اسم العميل' : 'اسم المورد'), [b, phone] = input('الهاتف', 'tel'), [c, limit] = input('سقف الدين بالريال اليمني (فارغ = بلا سقف)', 'number');
  let editing = null;
  const save = button('إضافة', async () => {
    need(name.value.trim(), 'أدخل الاسم');
    const body = {name: name.value.trim(), phone: phone.value || null, credit_limit: customer ? minor(limit.value) : 0};
    await api(editing ? 'parties/' + editing : 'parties', editing ? body : {kind, ...body}); await render(); note('تم الحفظ', true);
  });
  const edit = p => button('تعديل', () => {
    editing = p.id; name.value = p.name; phone.value = p.phone || ''; limit.value = p.credit_limit ? p.credit_limit / 100 : '';
    save.textContent = 'حفظ التعديل'; name.focus();
  }, true);
  v.append(card(a, b, customer && c, save), list.map(p => card(
    row(p.name, balances(p)), p.phone && el('small', null, p.phone),
    customer && p.credit_limit > 0 && row('سقف الدين', money(p.credit_limit)),
    role === 'manager' && [link('كشف الحساب', `#statement/${kind}/${p.id}`), edit(p)])));
}
screen('customers', 'العملاء', v => partyScreen(v, 'customer'));
screen('suppliers', 'الموردون', v => partyScreen(v, 'supplier'), true);

function ledgerTable(rows) {
  return rows.length ? table(['التاريخ', 'البيان', 'مدين', 'دائن', 'الرصيد'], rows.map(r => [r.created.slice(0, 10), `${TYPES[r.type]} ${r.id}`,
    r.debit ? money(r.debit) : '', r.credit ? money(r.credit) : '', money(r.balance)])) : card('لا توجد حركات.');
}
screen('statement', 'كشف حساب', async (v, kind, id) => {
  const [a, currency] = select('العملة', [['base', BASE], ...(await currencies()).map(c => [c.code, c.name])]);
  const box = el('div');
  const show = async () => box.replaceChildren(ledgerTable(await api(
    `ledger?account=${kind === 'customer' ? '12' : '21'}&party_id=${Number(id)}&currency=${currency.value}`)));
  currency.onchange = show;
  v.append(card(a), box, el('small', null, 'الرصيد = مدين − دائن (السالب يعني أنه مستحق للطرف).'), button('طباعة', printPage));
  await show();
}, true);

screen('ledger', 'دفتر الأستاذ', async v => {
  const accounts = await api('reports/trial-balance');
  const [a, pick] = select('الحساب', accounts.map(x => [x.code, x.name]));
  const box = el('div');
  const show = async () => box.replaceChildren(ledgerTable(await api('ledger?account=' + pick.value)));
  pick.onchange = show; v.append(card(a), box); await show();
}, true);

screen('vouchers', 'السندات', async v => {
  const customers = await api('parties?kind=customer'), suppliers = role === 'manager' ? await api('parties?kind=supplier') : [];
  const [m, currency] = select('العملة', active(await currencies()));
  const [a, type] = select('نوع السند', role === 'manager' ? [['receipt', 'قبض من عميل'], ['payment', 'صرف لمورد'], ['expense', 'مصروف'], ['drawing', 'مسحوبات المالك']] : [['receipt', 'قبض من عميل']]);
  const [b, who] = select('الطرف', []), [c, amount] = input('المبلغ', 'number'), [d, memo] = input('البيان');
  const [x, box] = select('الصندوق أو المحفظة', await boxes());
  const show = () => {
    const list = type.value === 'receipt' ? customers : type.value === 'payment' ? suppliers : null;
    b.hidden = !list; who.replaceChildren(...(list || []).map(p => el('option', {value: p.id}, `${p.name} (${balances(p)})`)));
  };
  type.onchange = show; show();
  v.append(card(a, b, x, m, c, d, button('حفظ السند', async () => {
    need(minor(amount.value) > 0, 'أدخل المبلغ'); need(b.hidden || who.value, 'أضف الطرف أولاً');
    await api('vouchers', {wallet_id: Number(box.value) || null, currency: currency.value || null, type: type.value, amount: minor(amount.value), party_id: b.hidden ? null : Number(who.value), memo: memo.value || null});
    await render(); note('تم حفظ السند', true);
  })));
  if (role === 'manager') await docList(v, 'voucher');
});

screen('opening', 'الأرصدة الافتتاحية', async v => {
  const items = (await api('items')).filter(i => i.kind === 'stock'), customers = await api('parties?kind=customer'), suppliers = await api('parties?kind=supplier');
  const [a, cash] = input('النقد في الصندوق', 'number');
  const stock = items.map(i => { const [q, qty] = input('الكمية', 'number'), [c, value] = input('قيمتها الإجمالية', 'number');
    return {id: i.id, qty, value, node: card(el('strong', null, i.name), cols(q, c))}; });
  const options = active(await currencies());
  const owed = list => list.map(p => { const [l, i] = input(p.name, 'number'), [s, currency] = select('العملة', options);
    return {id: p.id, i, currency, node: cols(l, s)}; });
  const foreign = options.slice(1).map(([code, name]) => { const [l, i] = input(`النقد بـ${name}`, 'number'); return {code, i, node: l}; });
  const cu = owed(customers), su = owed(suppliers);
  v.append(card('تُعتمد مرة واحدة فقط: أضف كل الأصناف والعملاء والموردين قبلها. اترك الفارغ دون تعبئة.'), card(a, foreign.map(f => f.node)), stock.map(s => s.node),
    card(el('h3', null, 'ديون على العملاء'), cu.map(x => x.node)), card(el('h3', null, 'مستحقات للموردين'), su.map(x => x.node)),
    button('اعتماد', async () => {
      if (!confirm('اعتماد الأرصدة الافتتاحية؟')) return;
      const pick = list => list.filter(x => minor(x.i.value) > 0).map(x => ({party_id: x.id, amount: minor(x.i.value), currency: x.currency.value || null}));
      await api('opening', {foreign_cash: foreign.filter(f => minor(f.i.value) > 0).map(f => ({currency: f.code, amount: minor(f.i.value)})), cash: minor(cash.value), customers: pick(cu), suppliers: pick(su),
        items: stock.filter(s => milli(s.qty.value) > 0).map(s => ({item_id: s.id, qty: milli(s.qty.value), value: minor(s.value.value)}))});
      location.hash = 'home';
    }));
}, true);

screen('stocktake', 'الجرد', async (v, at = '1') => {
  const items = (await api('items')).filter(i => i.kind === 'stock');
  const [w, place] = select('المخزن', await places());
  place.value = at; place.onchange = () => { location.hash = 'stocktake/' + place.value; };
  const rows = items.map(i => { const [l, actual] = input(`${i.name} — رصيد النظام ${count(i.stocks[at] || 0)} ${i.unit}`, 'number'); return {id: i.id, actual, node: l}; });
  v.append(card(w, 'اكتب الكمية الفعلية للأصناف التي عددتها فقط.'), card(rows.map(r => r.node)), button('اعتماد الجرد', async () => {
    const counts = rows.filter(r => r.actual.value !== '').map(r => ({item_id: r.id, qty: milli(r.actual.value)}));
    need(counts.length, 'أدخل كمية واحدة على الأقل');
    await api('stocktake', {counts, warehouse_id: Number(at)}); await render(); note('تم اعتماد الجرد', true);
  }));
}, true);

screen('cash', 'عدّ الصندوق', async v => {
  const rates = await currencies(), d = await api('dashboard');
  const [m, currency] = select('العملة', active(rates)), [a, counted] = input('المبلغ المعدود فعلياً', 'number');
  const [x, box] = select('الصندوق أو المحفظة', await boxes());
  const expected = el('div');
  const balance = () => box.value ? d.wallets.find(w => w.id == box.value && (w.currency || '') === currency.value)?.amount || 0
    : currency.value ? d.foreign_cash[currency.value] || 0 : d.cash;
  const show = () => expected.replaceChildren(row('الرصيد المفترض', money(balance())));
  currency.onchange = box.onchange = show; show();
  v.append(card(x, m, expected, a, button('تسجيل العدّ', async () => {
    need(counted.value !== '', 'أدخل المبلغ');
    if (!confirm('الفرق يُسجَّل عجزاً أو إيراداً. متابعة؟')) return;
    await api('cash-count', {wallet_id: Number(box.value) || null, counted: minor(counted.value), currency: currency.value || null}); await render(); note('تم التسجيل', true);
  })));
}, true);

screen('currencies', 'العملات وأسعار الصرف', async v => {
  const list = await currencies();
  v.append(card(row('العملة الأساسية', BASE), el('small', null, 'السعر = كم ريالاً يمنياً تساوي الوحدة الواحدة. صفر = العملة غير مفعلة.')),
    list.map(c => { const [a, rate] = input(`سعر ${c.name}`, 'number', c.rate / 100);
      return card(a, button('حفظ', async () => {
        await api('currencies', {code: c.code, name: c.name, rate: minor(rate.value)}); await currencies(); note(`تم حفظ سعر ${c.name}`, true);
      })); }));
}, true);

screen('exchange', 'مصارفة العملات', async v => {
  const options = active(await currencies()), d = await api('dashboard');
  const [a, source] = select('من صندوق', options), [b, amount] = input('المبلغ المدفوع', 'number'),
    [c, target] = select('إلى صندوق', options), [e, received] = input('المبلغ المستلم فعلاً', 'number'), [f, memo] = input('اسم الصرّاف');
  const [x, from] = select('المصدر', await boxes()), [y, to] = select('الوجهة', await boxes());
  if (options.length > 1) target.value = options[1][0];
  v.append(card(row(BASE, money(d.cash)), Object.entries(d.foreign_cash).map(([k, x]) => row(curName(k), money(x))),
    d.wallets.map(w => row(`محفظة ${w.name} — ${curName(w.currency)}`, money(w.amount)))),
    card(x, a, b, y, c, e, f, button('حفظ المصارفة', async () => {
      need(source.value !== target.value || from.value !== to.value, 'اختر صندوقين أو عملتين مختلفتين'); need(minor(amount.value) > 0 && minor(received.value) > 0, 'أدخل المبلغين');
      await api('exchange', {source_wallet: Number(from.value) || null, target_wallet: Number(to.value) || null, source: source.value || null, amount: minor(amount.value), target: target.value || null,
        received: minor(received.value), memo: memo.value || null});
      await render(); note('تمت المصارفة', true);
    })));
}, true);

screen('journal', 'سند قيد يدوي', async v => {
  const accounts = (await api('reports/trial-balance')).filter(a => !['12', '13', '21'].includes(a.code));
  const options = accounts.map(x => [x.code, x.name]);
  const [a, debit] = select('من حساب (مدين)', options), [b, credit] = select('إلى حساب (دائن)', options),
    [c, amount] = input('المبلغ', 'number'), [d, memo] = input('البيان');
  v.append(card(a, b, c, d, button('حفظ القيد', async () => {
    need(debit.value !== credit.value, 'اختر حسابين مختلفين'); need(minor(amount.value) > 0 && memo.value.trim(), 'أدخل المبلغ والبيان');
    await api('journal', {memo: memo.value.trim(), rows: [{account: debit.value, debit: minor(amount.value)}, {account: credit.value, credit: minor(amount.value)}]});
    await render(); note('تم حفظ القيد', true);
  })));
}, true);

function periodReport(v, draw) {
  const [a, start] = input('من تاريخ', 'date'), [b, end] = input('إلى تاريخ', 'date');
  const box = el('div');
  const show = async () => {
    const q = new URLSearchParams();
    if (start.value) q.set('start', start.value);
    if (end.value) q.set('end', end.value);
    box.replaceChildren(...await draw(q.toString()));
  };
  v.append(card(cols(a, b), button('عرض', show, true)), box, button('طباعة', printPage));
  return show();
}
screen('trial', 'ميزان المراجعة', v => periodReport(v, async q => {
  const rows = (await api('reports/trial-balance?' + q)).filter(r => r.debit || r.credit);
  const sum = k => rows.reduce((s, r) => s + r[k], 0);
  return [table(['الحساب', 'مدين', 'دائن'], [...rows.map(r => [r.name, r.debit ? money(r.debit) : '', r.credit ? money(r.credit) : '']),
    ['المجموع', money(sum('debit')), money(sum('credit'))]])];
}), true);
screen('income', 'قائمة الدخل والمركز المالي', v => periodReport(v, async q => {
  const s = await api('reports/statements?' + q);
  return [card(el('h3', null, 'قائمة الدخل للفترة'), row('الإيرادات', money(s.revenue)), row('التكاليف والمصروفات', money(s.expenses)), row('صافي الربح', money(s.net_profit))),
    card(el('h3', null, 'المركز المالي حتى نهاية الفترة'), row('الأصول', money(s.assets)), row('الخصوم', money(s.liabilities)), row('حقوق الملكية', money(s.equity)))];
}), true);

screen('users', 'المستخدمون', async v => {
  const users = await api('users');
  const [a, name] = input('اسم المستخدم'), [b, pin] = input('الرمز السري', 'password'), [c, r] = select('الدور', [['cashier', 'كاشير'], ['manager', 'مدير']]);
  v.append(table(['الاسم', 'الدور'], users.map(u => [u.name, u.role === 'manager' ? 'مدير' : 'كاشير'])),
    card(a, b, c, button('إضافة', async () => {
      need(name.value.trim() && pin.value.length >= (r.value === 'manager' ? 6 : 4), 'الرمز: 4 خانات للكاشير و6 للمدير');
      await api('users', {name: name.value.trim(), pin: pin.value, role: r.value}); await render();
    })));
}, true);

screen('backup', 'النسخ الاحتياطي', v => {
  if (onPhone()) return v.append(card('بياناتك محفوظة في هذا الهاتف فقط. احفظ نسخة كل يوم خارجه (Google Drive مثلاً)، ولا تشاركها.',
    button('حفظ نسخة احتياطية', () => native.backup()), button('استرجاع نسخة', () => native.restore(), true)));
  if (native) return v.append(card('نزّل النسخة الاحتياطية من حاسوب المحل عبر المتصفح.'));
  v.append(card('احفظ الملف خارج هذا الجهاز. يحتوي كل بيانات المحل، فلا تشاركه.', button('تنزيل نسخة الآن', async () => {
    const res = await fetch('/api/backup', {headers: {Authorization: 'Bearer ' + token}});
    need(res.ok, 'تعذر إنشاء النسخة');
    const url = URL.createObjectURL(await res.blob());
    el('a', {href: url, download: `shop-backup-${new Date().toISOString().slice(0, 10)}.db`}).click();
    URL.revokeObjectURL(url); note('تم تنزيل النسخة', true);
  })));
}, true);

screen('sync', 'المزامنة', async v => {
  v.append(card(row('بانتظار الإرسال من هذا الجهاز', queue().length),
    queue().map(q => row(`${q.sale.at.slice(0, 10)} — ${q.user}`, money(q.total)))),
    button('مزامنة الآن', async () => { await flush(); await render(); }));
  if (role !== 'manager') return;
  const held = await api('held');
  const names = Object.fromEntries((await api('items')).map(i => [i.id, i.name]));
  v.append(el('h3', null, 'فواتير معلّقة على الخادم'), held.length ? held.map(h => card(row(h.user, h.reason),
    h.payload.rows.map(r => row(`${names[r.item_id]} × ${count(r.qty)}`, money(r.charged * r.qty / 1000))),
    button('إعادة الترحيل', async () => {
      const r = await api(`held/${h.id}/retry`, {});
      await render(); note(r.status === 'saved' ? 'تم الترحيل' : r.reason, r.status === 'saved');
    }, true))) : card('لا توجد.'));
});

// ---------- التنقل ----------
let turn = 0;
async function render() {
  const mine = ++turn, [name, ...args] = location.hash.slice(1).split('/');
  const s = token ? screens[name] || screens.home : null;
  const view = el('div');
  // append في المتصفح تطبع المصفوفات و false و undefined كنص؛ هنا تُفرد المصفوفات وتُهمل القيم الفارغة
  view.append = (...kids) => Element.prototype.append.apply(view, kids.flat(Infinity).filter(k => k !== null && k !== undefined && k !== false));
  view.replaceChildren = (...kids) => { Element.prototype.replaceChildren.call(view); view.append(...kids); };
  note('');
  $('view').replaceChildren(view);
  $('title').textContent = s ? s.title : 'تسجيل الدخول';
  $('back').hidden = !s || s === screens.home;
  if (!s) return loginScreen(view).catch(x => note(x.message));
  if (s.managerOnly && role !== 'manager') return note('تحتاج صلاحية المدير');
  try { await s.fn(view, ...args); } catch (x) { if (mine === turn) note(x.message); }
}
window.onhashchange = render;
window.addEventListener('online', () => flush().then(prefetch));
setInterval(flush, 30000);
if (!native && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
render().then(flush).then(() => { if (token) return prefetch(); });
showPending();
