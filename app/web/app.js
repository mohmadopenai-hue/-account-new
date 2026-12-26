'use strict';
const $ = id => document.getElementById(id);
const load = (k, d) => { try { return JSON.parse(localStorage.getItem('shop.' + k)) ?? d; } catch { return d; } };
const keep = (k, v) => localStorage.setItem('shop.' + k, JSON.stringify(v));
let token = load('token', ''), role = load('role', ''), me = load('me', '');
const CACHED = ['items', 'parties?kind=customer', 'settings', 'currencies'];  // ما يلزم للبيع دون اتصال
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
  payment: 'سند صرف', void: 'إلغاء فاتورة', exchange: 'مصارفة', expense: 'مصروف', drawing: 'مسحوبات', opening: 'قيد افتتاحي', manual: 'قيد يدوي', stocktake: 'جرد', cash_count: 'عدّ الصندوق'};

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
  }
  const low = (await api('items').catch(() => [])).filter(isLow);
  if (low.length) v.append(el('a', {className: 'card alert', href: '#items'}, `أصناف قاربت على النفاد: ${low.length} — ${low.slice(0, 3).map(i => i.name).join('، ')}`));
  const all = [['sale', 'بيع جديد'], ['invoices', 'الفواتير والمرتجعات'], ['items', 'الأصناف'], ['customers', 'العملاء'], ['vouchers', 'السندات'],
    ['composite', 'صنف مركّب'], ['newitem', 'صنف جديد'], ['purchase', 'فاتورة شراء'], ['purchases', 'المشتريات ومرتجعها'], ['suppliers', 'الموردون'],
    ['opening', 'الأرصدة الافتتاحية'], ['stocktake', 'الجرد'], ['cash', 'عدّ الصندوق'], ['journal', 'سند قيد'], ['ledger', 'دفتر الأستاذ'],
    ['trial', 'ميزان المراجعة'], ['income', 'قائمة الدخل والمركز المالي'], ['users', 'المستخدمون'], ['backup', 'النسخ الاحتياطي'], ['sync', 'المزامنة'], ['shop', 'هوية المحل'], ['currencies', 'العملات'], ['exchange', 'مصارفة']];
  v.append(el('div', {className: 'grid'}, all.filter(([k]) => role === 'manager' || !screens[k].managerOnly)
    .map(([k, t]) => el('a', {className: 'tile', href: '#' + k}, t))),
    button('خروج', () => {
      if (queue().length && !confirm('توجد فواتير لم تُزامن. ستبقى محفوظة على هذا الجهاز حتى تدخل بنفس الاسم. خروج؟')) return;
      setSession('', '', ''); location.hash = ''; render(); }, true),
    native && button(onPhone() ? 'الربط بخادم المحل' : 'عنوان الخادم', () => native.settings(), true));
});

async function shopHeader() {
  const s = await api('settings').catch(() => ({}));
  return {top: el('div', {className: 'receipt-head'}, s.name && el('h2', null, s.name), s.phone && el('div', null, s.phone), s.address && el('div', null, s.address)),
    bottom: el('div', {className: 'receipt-head'}, s.footer || '')};
}
screen('sale', 'فاتورة بيع', async v => {
  const items = (await api('items')).sort((a, b) => (b.kind === 'composite') - (a.kind === 'composite'));
  const customers = await api('parties?kind=customer');
  const shop = await shopHeader();
  const rates = await currencies();
  const [m, currency] = select('عملة الدفع', active(rates));
  const rateNow = () => rates.find(c => c.code === currency.value)?.rate || 0;
  const cart = [];
  let ref = uuid();
  const [s, scan] = input('امسح الباركود أو اكتبه ثم Enter');
  const [a, pick] = select('الصنف', items.map(i => [i.id, `${i.name} — ${money(i.price)}`]));
  const [u, unit] = select('البيع بـ', []);
  const [b, qty] = input('العدد / الكمية', 'number', 1);
  const [c, customer] = select('العميل', [['', 'زبون نقدي'], ...partyOptions(customers)]);
  const [d, paid] = input('المدفوع (فارغ = كامل المبلغ)', 'number');
  const [e, discount] = input('الخصم', 'number');
  const parts = el('div'), list = el('div'), held = el('div');
  let fields = [];
  const current = () => items.find(i => i.id == pick.value);
  function showParts() {
    const it = current(); fields = []; parts.replaceChildren();
    u.hidden = !it || !it.pack_size;
    unit.replaceChildren(el('option', {value: ''}, it ? it.unit : ''),
      ...(it && it.pack_size ? [el('option', {value: '1'}, `كرتون (${it.pack_size}) — ${money(it.pack_price)}`)] : []));
    if (!it || it.kind !== 'composite') return;
    parts.append(row('يمكن تركيب', it.available + ' علبة'));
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
  scan.onkeydown = ev => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    const code = scan.value.trim(), it = items.find(i => i.barcode === code || i.pack_barcode === code);
    note(it || !code ? '' : 'باركود غير معروف: ' + code);
    if (it && code) put(it, 1000, it.pack_barcode === code);
    scan.value = ''; scan.focus();
  };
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
  pick.onchange = showParts;
  currency.onchange = () => { paid.value = discount.value = ''; showCart(); };
  const add = button('إضافة إلى الفاتورة', () => {
    const it = current(); need(it, 'لا توجد أصناف'); need(milli(qty.value) > 0, 'أدخل الكمية');
    const custom = {};
    for (const [p, i] of fields) if (milli(i.value) !== p.qty) custom[p.component_id] = milli(i.value);
    put(it, milli(qty.value), !!unit.value, custom);
  }, true);
  const save = button('حفظ الفاتورة', async () => {
    need(cart.length, 'أضف صنفاً إلى الفاتورة أولاً');
    const sale = {client_ref: ref, customer_id: customer.value ? Number(customer.value) : null,
      paid: paid.value === '' ? null : minor(paid.value), discount: minor(discount.value), currency: currency.value || null,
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
  v.append(held, card(s, a, u, b, parts, add), list, card(c, m, d, role === 'manager' && e, save, park));
  showParts(); showCart(); showHeld(); scan.focus();
});

screen('doc', 'تفاصيل الفاتورة', async (v, id) => {
  const d = await api('docs/' + Number(id));
  const shop = await shopHeader();
  await currencies();
  v.append(shop.top, card(d.voided_by && row('الحالة', 'ملغاة'), row('النوع', TYPES[d.type]), row('الرقم', d.id), row('التاريخ', d.created), d.party && row('الطرف', d.party), d.memo && row('تنبيه', d.memo),
    d.currency ? [row(`الإجمالي (${curName(d.currency)})`, money(d.fx_total)), row(`المدفوع (${curName(d.currency)})`, money(d.fx_paid)),
      row(`المعادل بال${BASE}`, money(d.total))] : [row('الإجمالي', money(d.total)), row('المدفوع', money(d.paid))]));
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
  const show = () => box.replaceChildren(...items.filter(i => i.name.includes(find.value) || i.barcode === find.value || i.pack_barcode === find.value).map(i => card(
    row(i.name, money(i.price)),
    i.kind === 'composite' ? row('يمكن تركيب', i.available + ' علبة') : row('المتوفر', `${count(i.qty)} ${i.unit}`),
    i.pack_size > 0 && row(`كرتون (${i.pack_size})`, money(i.pack_price)),
    isLow(i) && el('strong', {className: 'warn'}, 'قارب على النفاد'),
    i.note && el('small', null, i.note), role === 'manager' && link('تعديل السعر والباركود والكرتون', '#edititem/' + i.id))));
  find.oninput = show; show();
  v.append(card(a), box);
});

screen('edititem', 'تعديل صنف', async (v, id) => {
  const it = (await api('items')).find(i => i.id === Number(id));
  need(it, 'الصنف غير موجود');
  const stock = it.kind === 'stock';
  const [a, price] = input(`سعر بيع ${it.unit}`, 'number', it.price / 100), [b, code] = input('الباركود', 'text', it.barcode || '');
  const [c, size] = input(`عدد (${it.unit}) في الكرتون — صفر = لا يوجد`, 'number', it.pack_size),
    [d, packPrice] = input('سعر الكرتون', 'number', it.pack_price / 100), [e, packCode] = input('باركود الكرتون', 'text', it.pack_barcode || ''),
    [f, min] = input('نبّهني عندما تصل الكمية إلى', 'number', it.min_qty / 1000);
  v.append(card(el('h3', null, it.name), a, b, stock && [c, d, e, f], button('حفظ', async () => {
    await api('items/' + it.id, {price: minor(price.value), barcode: code.value.trim() || null, pack_size: stock ? Math.round(Number(size.value || 0)) : 0,
      pack_price: stock ? minor(packPrice.value) : 0, pack_barcode: stock ? packCode.value.trim() || null : null, min_qty: stock ? milli(min.value) : 0});
    location.hash = 'items';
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

screen('newitem', 'صنف جديد', v => {
  const [a, name] = input('اسم الصنف'), [b, unit] = select('الوحدة', ['حبة', 'جرام', 'مل', 'كيلو', 'لتر', 'علبة'].map(x => [x, x])),
    [c, price] = input('سعر بيع الوحدة', 'number');
  v.append(card(a, b, c, button('حفظ', async () => {
    need(name.value.trim(), 'أدخل الاسم');
    await api('items', {name: name.value.trim(), unit: unit.value, price: minor(price.value)});
    name.value = price.value = ''; note('تم الحفظ. الكمية تدخل من الأرصدة الافتتاحية أو فاتورة شراء.', true);
  })));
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

screen('purchase', 'فاتورة شراء', async v => {
  const items = (await api('items')).filter(i => i.kind === 'stock'), suppliers = await api('parties?kind=supplier');
  if (!items.length || !suppliers.length) return v.append(card('أضف مورداً وصنفاً أولاً.'));
  const [m, currency] = select('عملة الفاتورة (الأسعار والنقل والمدفوع بها)', active(await currencies()));
  const [a, supplier] = select('المورد', partyOptions(suppliers)), [b, freight] = input('مصاريف النقل', 'number'), [c, paid] = input('المدفوع نقداً', 'number');
  const rows = [], box = el('div');
  function addRow() {
    const [p, pick] = select('الصنف', itemOptions(items)), [q, qty] = input('الكمية', 'number'), [u, cost] = input('سعر شراء الوحدة أو الكرتون', 'number');
    const [w, unit] = select('الوحدة', []);
    const r = {pick, qty, cost, unit};
    const units = () => {
      const it = items.find(i => i.id == pick.value);
      unit.replaceChildren(el('option', {value: '1'}, it.unit), ...(it.pack_size ? [el('option', {value: it.pack_size}, `كرتون (${it.pack_size})`)] : []));
      w.hidden = !it.pack_size;
    };
    pick.onchange = units; units();
    const node = card(p, w, cols(q, u), button('حذف السطر', () => { rows.splice(rows.indexOf(r), 1); node.remove(); }, true));
    rows.push(r); box.append(node);
  }
  addRow();
  v.append(card(a, m), box, button('+ صنف آخر', addRow, true), card(cols(b, c), button('حفظ الفاتورة', async () => {
    need(rows.length && rows.every(r => milli(r.qty.value) > 0 && minor(r.cost.value) > 0), 'أكمل الكمية والسعر');
    const r = await api('purchases', {currency: currency.value || null, supplier_id: Number(supplier.value), freight: minor(freight.value), paid: minor(paid.value),
      rows: rows.map(x => ({item_id: Number(x.pick.value), qty: milli(x.qty.value) * Number(x.unit.value), value: Math.round(minor(x.cost.value) * milli(x.qty.value) / 1000)}))});
    location.hash = 'doc/' + r.id;
  })));
}, true);

async function partyScreen(v, kind) {
  await currencies();
  const list = await api('parties?kind=' + kind);
  const [a, name] = input(kind === 'customer' ? 'اسم العميل' : 'اسم المورد'), [b, phone] = input('الهاتف', 'tel');
  v.append(table(['الاسم', 'الهاتف', kind === 'customer' ? 'عليه' : 'له'], list.map(p => [
    role === 'manager' ? link(p.name, `#statement/${kind}/${p.id}`) : p.name, p.phone || '—', balances(p)])),
    card(a, b, button('إضافة', async () => {
      need(name.value.trim(), 'أدخل الاسم');
      await api('parties', {kind, name: name.value.trim(), phone: phone.value || null}); await render();
    })));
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
  const show = () => {
    const list = type.value === 'receipt' ? customers : type.value === 'payment' ? suppliers : null;
    b.hidden = !list; who.replaceChildren(...(list || []).map(p => el('option', {value: p.id}, `${p.name} (${balances(p)})`)));
  };
  type.onchange = show; show();
  v.append(card(a, b, m, c, d, button('حفظ السند', async () => {
    need(minor(amount.value) > 0, 'أدخل المبلغ'); need(b.hidden || who.value, 'أضف الطرف أولاً');
    await api('vouchers', {currency: currency.value || null, type: type.value, amount: minor(amount.value), party_id: b.hidden ? null : Number(who.value), memo: memo.value || null});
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

screen('stocktake', 'الجرد', async v => {
  const items = (await api('items')).filter(i => i.kind === 'stock');
  const rows = items.map(i => { const [l, actual] = input(`${i.name} — رصيد النظام ${count(i.qty)} ${i.unit}`, 'number'); return {id: i.id, actual, node: l}; });
  v.append(card('اكتب الكمية الفعلية للأصناف التي عددتها فقط.'), card(rows.map(r => r.node)), button('اعتماد الجرد', async () => {
    const counts = rows.filter(r => r.actual.value !== '').map(r => ({item_id: r.id, qty: milli(r.actual.value)}));
    need(counts.length, 'أدخل كمية واحدة على الأقل');
    await api('stocktake', {counts}); await render(); note('تم اعتماد الجرد', true);
  }));
}, true);

screen('cash', 'عدّ الصندوق', async v => {
  const rates = await currencies(), d = await api('dashboard');
  const [m, currency] = select('العملة', active(rates)), [a, counted] = input('المبلغ المعدود فعلياً', 'number');
  const expected = el('div');
  const show = () => expected.replaceChildren(row('الرصيد المفترض', money(currency.value ? d.foreign_cash[currency.value] || 0 : d.cash)));
  currency.onchange = show; show();
  v.append(card(m, expected, a, button('تسجيل العدّ', async () => {
    need(counted.value !== '', 'أدخل المبلغ');
    if (!confirm('الفرق يُسجَّل عجزاً أو إيراداً. متابعة؟')) return;
    await api('cash-count', {counted: minor(counted.value), currency: currency.value || null}); await render(); note('تم التسجيل', true);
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
  if (options.length < 2) return v.append(card('حدد سعر صرف من «العملات» أولاً.'));
  const [a, source] = select('من صندوق', options), [b, amount] = input('المبلغ المدفوع', 'number'),
    [c, target] = select('إلى صندوق', options), [e, received] = input('المبلغ المستلم فعلاً', 'number'), [f, memo] = input('اسم الصرّاف');
  target.value = options[1][0];
  v.append(card(row(BASE, money(d.cash)), Object.entries(d.foreign_cash).map(([k, x]) => row(curName(k), money(x)))),
    card(a, b, c, e, f, button('حفظ المصارفة', async () => {
      need(source.value !== target.value, 'اختر عملتين مختلفتين'); need(minor(amount.value) > 0 && minor(received.value) > 0, 'أدخل المبلغين');
      await api('exchange', {source: source.value || null, amount: minor(amount.value), target: target.value || null,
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
