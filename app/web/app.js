'use strict';
const $ = id => document.getElementById(id);
const load = (k, d) => { try { return JSON.parse(localStorage.getItem('shop.' + k)) ?? d; } catch { return d; } };
const keep = (k, v) => localStorage.setItem('shop.' + k, JSON.stringify(v));
// دون «تذكرني» يبقى الدخول حتى إغلاق التطبيق فقط
let token = sessionStorage.getItem('shop.token') || load('token', ''), role = load('role', ''), me = load('me', ''), perms = load('perms', []);
const can = (...names) => role === 'manager' || names.some(n => perms.includes(n));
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

let noteTimer;
function note(text, ok) {
  clearTimeout(noteTimer);
  $('msg').textContent = text; $('msg').className = ok ? 'ok' : '';
  if (text) noteTimer = setTimeout(() => { $('msg').textContent = ''; }, ok ? 3000 : 7000);
}
function setPerms(list) { perms = list || []; keep('perms', perms); }
function applyTheme(s = load('settings', {})) {
  const root = document.documentElement, color = s.color || '#0F5D58';
  root.style.setProperty('--main', color);
  root.style.setProperty('--tint', color + '22');
  root.style.setProperty('--font', s.font === 'system' ? 'system-ui' : `'${s.font || 'cairo'}'`);
  root.style.fontSize = (s.size || 16) + 'px';
  // الشعار خلفية مائية خفيفة عند الطباعة
  $('watermark').src = s.watermark && s.logo ? s.logo : '';
  $('watermark').hidden = !(s.watermark && s.logo);
  $('brand').src = s.logo || '';
  $('brand').hidden = !s.logo;
  if (token && !$('back').offsetParent && s.name) $('title').textContent = s.name;
}

const offlineError = () => Object.assign(new Error('لا يوجد اتصال بالخادم. هذه العملية تحتاج اتصالاً.'), {offline: true});
const drafts = {};  // فواتير لم تُحفظ بعد، تبقى عند الانتقال بين الشاشات
function setSession(t, r, name, stay = false) {
  if (!t || name !== me) { delete drafts.sale; delete drafts.purchase; }
  token = t; role = r; me = name; keep('role', r); keep('me', name);
  keep('token', stay ? t : '');
  sessionStorage.setItem('shop.token', stay ? '' : t);
}
async function api(path, body, wait = 8000) {
  let res;
  try {
    res = await fetch('/api/' + path, {method: body ? 'POST' : 'GET',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
      body: body ? JSON.stringify(body) : undefined, signal: timeout(wait)});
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
  find.placeholder = label; a.firstChild.textContent = ''; find.ariaLabel = label;
  find.autocomplete = 'off';
  const box = el('div', {className: 'results'});
  const colorOf = (i, code) => (i.extra || []).find(e => e.code === code);
  const exact = code => items.find(i => !i.frozen && (i.barcode === code || i.pack_barcode === code || colorOf(i, code)));
  const choose = (i, pack, variant) => { find.value = ''; box.replaceChildren(); note(''); onPick(i, pack, variant || ''); };
  function show() {
    const q = fold(find.value);
    const found = !q ? [] : items.filter(i => !i.frozen).filter(i => fold(i.name).includes(q) || fold(i.category).includes(q) || (i.barcode || '').startsWith(q) || (i.extra || []).some(e => e.code.startsWith(q) || fold(e.label).includes(q)))
      .sort((x, y) => fold(y.name).startsWith(q) - fold(x.name).startsWith(q)).slice(0, 8);
    box.replaceChildren(...found.map(i => {
      const b = el('button', {type: 'button', className: 'result'}, el('span', null, i.name),
        el('small', null, `${money(i.price)} · ${i.kind === 'composite' ? 'خلطة' : count(i.qty) + ' ' + i.unit}`));
      b.onclick = () => choose(i, false); return b;
    }), ...(q && !found.length ? [el('small', null, 'لا يوجد صنف بهذا الاسم')] : []));
  }
  function byCode(code) {
    const it = exact(code);
    if (it) return choose(it, it.pack_barcode === code, colorOf(it, code)?.label);
    find.value = code; show();
    const frozen = items.find(i => i.frozen && (i.barcode === code || i.pack_barcode === code || colorOf(i, code)));
    note(frozen ? `الصنف «${frozen.name}» مجمّد` : 'باركود غير معروف: ' + code);
  }
  find.oninput = show;
  find.onkeydown = ev => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    const code = find.value.trim();
    if (exact(code)) byCode(code); else box.querySelector('button')?.click();
  };
  const scan = scanButton(byCode);
  if (scan) { scan.textContent = '📷'; scan.ariaLabel = 'مسح الباركود بالكاميرا'; scan.classList.add('scan'); }
  return el('div', null, el('div', {className: 'findrow'}, a, scan), box);
}
// طريقة الدفع: نقداً (في صندوق المستخدم) أو آجل أو إحدى المحافظ
async function payment(label, credit = true) {
  const wallets = (await api('wallets')).filter(w => !w.user_id);
  const [a, method] = select(label, [['cash', 'نقداً'], ...(credit ? [['credit', 'آجل']] : []), ...wallets.map(w => [String(w.id), `محفظة ${w.name}`])]);
  return {node: a, method, get wallet() { return Number(method.value) || null; }, get credit() { return method.value === 'credit'; }};
}
// المستخدم يرى صندوقه والمحافظ؛ والمدير يرى الصندوق الرئيسي وكل الصناديق
const boxes = async () => [['', role === 'manager' ? 'الصندوق الرئيسي' : 'صندوقي'],
  ...(await api('wallets')).filter(w => role === 'manager' || !w.user_id).map(w => [String(w.id), w.user_id ? w.name : `محفظة ${w.name}`])];
const places = async () => (await api('warehouses')).map(w => [String(w.id), w.name]);
function share(phone, text, channel) {
  if (native && native.share) return native.share(channel, phone, text);
  const url = channel === 'sms' ? `sms:${phone}?body=${encodeURIComponent(text)}` : `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
  window.open(url, '_blank');
}
// رقم يمني دون مفتاح الدولة
const localPhone = text => { const p = String(text || '').replace(/\D/g, '').replace(/^00/, ''); return /^7\d{8}$/.test(p) ? '967' + p : p; };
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
// need: الصلاحيات التي تكفي إحداها؛ 'manager' للمدير وحده
const screen = (name, title, fn, ...need) => { screens[name] = {title, fn, need}; };
const allowed = s => !s.need.length || can(...s.need);

const appLogo = () => el('img', {src: '/static/logo.jpg', className: 'app-logo', alt: 'روعة — البرنامج المحاسبي المتكامل'});
async function setupScreen(v) {
  const [a, name] = input('اسم المدير'), [b, pin] = input('الرمز السري (6 خانات أو أكثر)', 'password'), [c, again] = input('أعد كتابة الرمز', 'password');
  const demo = el('input', {type: 'checkbox'});
  const [d, email] = input('بريدك الإلكتروني (لاسترجاع الرمز)', 'email');
  v.append(appLogo(), card('أول تشغيل: أنشئ حساب المدير.', a, b, c, d,
    el('label', null, demo, ' إضافة بيانات تجريبية (للتجربة فقط)'),
    button('إنشاء الحساب', async () => {
      need(pin.value === again.value, 'الرمزان غير متطابقين');
      await api('setup', {name: name.value.trim(), pin: pin.value, demo: demo.checked, email: email.value.trim()});
      const r = await api('login', {name: name.value.trim(), pin: pin.value});
      setSession(r.token, r.role, name.value.trim()); setPerms(r.perms); location.hash = 'home'; await render(); prefetch();
    })), button('لدي نسخة احتياطية', () => native.restore(), true));
}
async function loginScreen(v) {
  if (onPhone() && (await api('setup')).needed) return setupScreen(v);
  const [a, name] = input('اسم المستخدم'), [b, pin] = input('الرمز السري', 'password');
  name.value = load('remembered', '');
  const stay = el('input', {type: 'checkbox', checked: !!name.value});
  const finger = !!native?.canFingerprint?.(), saved = finger && native.hasFingerprint();
  const enable = el('input', {type: 'checkbox'});
  const enter = (r, who) => {
    setSession(r.token, r.role, who, stay.checked); setPerms(r.perms); location.hash = 'home'; render(); flush().then(prefetch).then(() => applyTheme());
  };
  const go = button('دخول', async () => {
    const who = name.value.trim();
    const r = await api('login', {name: who, pin: pin.value, remember: stay.checked});
    keep('remembered', stay.checked ? who : '');
    if (enable.checked) {
      token = r.token;
      native.saveFingerprint((await api('device-token', {})).token);
    }
    enter(r, who);
  });
  pin.onkeydown = e => { if (e.key === 'Enter') go.click(); };
  const touch = saved && button('☝ الدخول بالبصمة', () => native.fingerprintLogin(), true);
  window.onFingerprint = async code => {
    try {
      const r = await api('login/device', {token: code});
      enter(r, r.name);
    } catch (x) {
      if (x.status === 401) { native.forgetFingerprint(); await render(); }
      note(x.message);
    }
  };
  v.append(appLogo(), card(a, b, el('label', {className: 'perm'}, el('span', null, 'تذكرني'), stay),
    finger && !saved ? el('label', {className: 'perm'}, el('span', null, 'تفعيل الدخول بالبصمة لهذا المستخدم'), enable) : false, go, touch, button('نسيت الرمز السري؟', () => recoverScreen(v, name.value), true)), native && button(onPhone() ? 'الربط بخادم المحل' : 'عنوان الخادم', () => native.settings(), true));
}

function recoverScreen(v, known) {
  const [a, name] = input('اسم المستخدم', 'text', known), [b, code] = input('رمز التحقق من بريدك'), [c, pin] = input('الرمز السري الجديد', 'password');
  code.inputMode = 'numeric';
  const second = el('div', {hidden: true}, b, c, button('تغيير الرمز', async () => {
    await api('recover/finish', {name: name.value.trim(), code: code.value.trim(), pin: pin.value});
    await render(); note('تم تغيير الرمز. ادخل به الآن', true);
  }));
  v.replaceChildren(card('يُرسل رمز تحقق إلى بريد المستخدم، وإن لم يكن له بريد فإلى بريد المحل. يحتاج اتصالاً بالإنترنت.', a,
    button('أرسل رمز التحقق', async () => {
      need(name.value.trim(), 'أدخل اسم المستخدم');
      const r = await api('recover/start', {name: name.value.trim()}, 90000);
      second.hidden = false; note('أُرسل الرمز إلى ' + (r.to || 'البريد'), true);
    }), second), button('رجوع', () => render(), true));
}

const GROUPS = [
  ['المبيعات', '#1B7F5B', [['sale', 'فاتورة مبيعات', '🛒'], ['invoices', 'الفواتير والمرتجع', '🧾'], ['customers', 'العملاء', '👥']]],
  ['المشتريات', '#2563A8', [['purchase', 'فاتورة مشتريات', '📥'], ['purchases', 'المشتريات ومرتجعها', '📑'], ['suppliers', 'الموردون', '🚚']]],
  ['الأصناف والمخازن', '#8A5A00', [['newitem', 'إضافة صنف', '➕'], ['items', 'الأصناف', '📦'], ['composite', 'صنف مركّب', '🧪'], ['warehouses', 'المخازن', '🏬'],
    ['stocktake', 'الجرد', '📋'], ['import', 'استيراد من إكسل', '📤'], ['labels', 'طباعة باركود و QR', '🏷️'], ['expiry', 'تواريخ الانتهاء', '⏳']]],
  ['الصندوق والمحافظ', '#6B3FA0', [['boxes', 'صناديق المستخدمين', '🗃️'], ['vouchers', 'السندات', '💵'], ['wallets', 'المحافظ', '👛'], ['exchange', 'مصارفة وتحويل', '🔁'], ['cash', 'عدّ الصندوق', '🧮'], ['currencies', 'العملات', '💱']]],
  ['التقارير والمحاسبة', '#A8432A', [['reports', 'التقارير', '📊'], ['income', 'قائمة الدخل', '📈'], ['trial', 'ميزان المراجعة', '⚖️'], ['ledger', 'دفتر الأستاذ', '📒'],
    ['journal', 'سند قيد', '✍️'], ['opening', 'أرصدة افتتاحية', '🏁']]],
  ['الإعدادات', '#475569', [['shop', 'المحل والمظهر', '🎨'], ['users', 'المستخدمون', '🔐'], ['backup', 'النسخ الاحتياطي', '💾'], ['sync', 'المزامنة', '🔄']]]];

screen('home', 'الرئيسية', async v => {
  const me_ = await api('me').catch(() => null);
  if (me_) { role = me_.role; keep('role', role); setPerms(me_.perms); }
  scheduledBackup();
  const d = await api('dashboard').catch(x => { if (!x.offline) throw x; return null; });
  if (d) {
    await currencies();
    const stats = [['🛒', 'مبيعات اليوم', d.sales, '#1B7F5B'], d.cash !== undefined && ['💵', 'الصندوق', d.cash, '#2563A8'],
      d.my_box !== undefined && ['🗃️', 'صندوقي', d.my_box, '#1D4E89'],
      ...Object.entries(d.foreign_cash || {}).map(([c, x]) => ['💱', `صندوق ${curName(c)}`, x, '#0E7490']),
      ...(d.wallets || []).map(w => ['👛', `${w.name}${w.currency ? ' — ' + curName(w.currency) : ''}`, w.amount, '#6B3FA0']),
      d.expenses !== undefined && ['🧾', 'مصروفات اليوم', d.expenses, '#A8432A'], d.returns !== undefined && ['↩️', 'مرتجع اليوم', d.returns, '#8A5A00'],
      d.profit !== undefined && ['📈', 'ربح اليوم', d.profit, '#166534']].filter(Boolean);
    const strip = el('div', {className: 'stats'}, stats.map(([icon, title, value, color], n) => {
      const box = el('div', {className: 'stat'}, el('span', {className: 'icon'}, icon), el('small', null, title), el('strong', null, money(value)));
      box.style.background = color; box.style.animationDelay = n * 80 + 'ms'; return box;
    }));
    v.append(strip);
    // تتحرك المربعات وحدها، وتتوقف عند لمسها
    let touched = 0, at = 0;
    strip.onpointerdown = strip.ontouchstart = () => { touched = Date.now(); };
    const timer = setInterval(() => {
      if (!strip.isConnected) return clearInterval(timer);
      if (Date.now() - touched < 8000 || strip.children.length < 3) return;
      at = (at + 1) % strip.children.length;
      // أفقياً فقط، حتى لا تقفز الصفحة إلى الأعلى أثناء التصفح
      strip.scrollBy({left: strip.children[at].getBoundingClientRect().right - strip.getBoundingClientRect().right, behavior: 'smooth'});
    }, 2500);
  } else v.append(card('تعمل الآن دون اتصال. البيع متاح.'));
  const low = (await api('items').catch(() => [])).filter(isLow);
  if (low.length) v.append(el('a', {className: 'card alert', href: '#items'}, `أصناف قاربت على النفاد: ${low.length} — ${low.slice(0, 3).map(i => i.name).join('، ')}`));
  const soon = await api('expiring').catch(() => []);
  if (soon.length) v.append(el('a', {className: 'card alert', href: '#expiry'}, `أصناف تنتهي خلال شهر أو انتهت: ${soon.length}`));
  for (const [title, color, list] of GROUPS) {
    const seen = list.filter(([k]) => allowed(screens[k]));
    if (seen.length) v.append(el('h3', null, title), el('div', {className: 'grid'}, seen.map(([k, t, icon]) => {
      const tile = el('a', {className: 'tile', href: '#' + k}, el('span', {className: 'icon'}, icon), t);
      tile.style.borderTopColor = color; return tile;
    })));
  }
  if (native?.hasFingerprint?.()) v.append(button('إيقاف الدخول بالبصمة', async () => { native.forgetFingerprint(); await render(); note('أُوقف الدخول بالبصمة', true); }, true));
  v.append(button('خروج', () => {
      if (queue().length && !confirm('توجد فواتير لم تُزامن. ستبقى محفوظة على هذا الجهاز حتى تدخل بنفس الاسم. خروج؟')) return;
      setSession('', '', ''); setPerms([]); location.hash = ''; render(); }, true),
    native && button(onPhone() ? 'الربط بخادم المحل' : 'عنوان الخادم', () => native.settings(), true));
});

async function shopHeader() {
  const s = await api('settings').catch(() => ({}));
  return {name: s.name || '', top: el('div', {className: 'receipt-head'}, s.logo && el('img', {src: s.logo, className: 'logo', alt: ''}), s.name && el('h2', null, s.name), s.phone && el('div', null, s.phone), s.address && el('div', null, s.address)),
    bottom: el('div', {className: 'receipt-head'}, s.footer || '')};
}
screen('sale', 'فاتورة مبيعات', async v => {
  const items = await api('items');
  const customers = await api('parties?kind=customer');
  const shop = await shopHeader();
  const rates = await currencies();
  const pay = await payment('طريقة الدفع', can('credit'));
  const [c, customer] = select('العميل', [['', 'زبون نقدي'], ...partyOptions(customers)]);
  const [m, currency] = select('العملة', active(rates));
  const [w, place] = select('البيع من', await places());
  const [nt, memo] = input('ملاحظة على الفاتورة (اختياري)'); memo.maxLength = 300; m.hidden = currency.options.length < 2;
  const [e, discount] = input('الخصم', 'number'), [d, paid] = input('المبلغ المدفوع', 'number');
  discount.disabled = !can('discount');
  const list = el('div'), held = el('div'), summary = el('div');
  const cart = [];
  let ref = uuid();
  const rateNow = () => rates.find(x => x.code === currency.value)?.rate || 0;
  const price = l => l.pack ? l.item.pack_price : l.item.price + Math.round(Object.entries(l.custom).reduce((t, [id, q]) => {
    const p = l.item.components.find(x => x.component_id == id); return t + (q - p.qty) * p.extra_price / 1000; }, 0));
  const lineTotal = l => Math.round(price(l) * l.qty / 1000);
  const label = l => `${l.item.name}${l.variant ? ' — ' + l.variant : ''}${l.pack ? ' (كرتون)' : ''} × ${count(l.qty)}`;
  const cartTotal = () => cart.reduce((t, l) => t + lineTotal(l), 0);
  // المبالغ بعملة الفاتورة
  function sums() {
    const gross = currency.value ? toFx(cartTotal(), rateNow()) : cartTotal();
    const net = Math.max(gross - minor(discount.value), 0);
    const given = paid.value === '' ? (pay.credit ? 0 : net) : minor(paid.value);
    return {gross, net, given, rest: net - given};
  }
  function refresh() {
    const t = sums();
    paid.placeholder = money(pay.credit ? 0 : t.net);
    summary.replaceChildren(row(`الإجمالي (${curName(currency.value)})`, money(t.gross)), minor(discount.value) > 0 && row('الصافي بعد الخصم', money(t.net)) || '',
      row('المبلغ المتبقي', money(t.rest)));
  }
  function showCart() {
    list.replaceChildren(...(cart.length ? [el('div', {className: 'line head'}, ...['الصنف', 'السعر', 'العدد', 'الإجمالي', ''].map(x => el('span', null, x)))] : []),
      ...cart.map((l, n) => {
        const amount = el('strong', null, money(lineTotal(l))), unitPrice = el('span', null, money(price(l)));
        const qty = el('input', {type: 'number', step: 'any', min: 0, inputMode: 'decimal', value: l.qty / 1000, ariaLabel: 'العدد'});
        qty.oninput = () => { l.qty = milli(qty.value); amount.textContent = money(lineTotal(l)); refresh(); };
        qty.onfocus = () => qty.select();
        const remove = el('button', {type: 'button', className: 'x', ariaLabel: 'حذف السطر'}, '×');
        remove.onclick = () => { cart.splice(n, 1); showCart(); };
        const box = el('div', {className: 'entry'}, el('div', {className: 'line'}, el('span', null, l.item.name), unitPrice, qty, amount, remove));
        const colors = [...new Set((l.item.extra || []).map(e => e.label).filter(Boolean))];
        if (colors.length) {
          const color = el('select', {ariaLabel: 'اللون أو النوع'}, el('option', {value: ''}, 'اللون / النوع'), colors.map(x => el('option', {value: x}, x)));
          color.value = l.variant || ''; color.onchange = () => { l.variant = color.value; };
          box.append(color);
        }
        if (l.item.pack_size) {
          const unit = el('select', {ariaLabel: 'الوحدة'}, el('option', {value: ''}, l.item.unit), el('option', {value: '1'}, `كرتون (${l.item.pack_size})`));
          unit.value = l.pack ? '1' : ''; unit.onchange = () => { l.pack = !!unit.value; showCart(); };
          box.append(unit);
        }
        if (l.item.kind === 'composite' && l.item.allow_edit) {
          box.append(el('details', null, el('summary', null, 'تعديل المقادير'), l.item.components.map(p => {
            const [lb, i] = input(`${p.name} (${p.unit}) للعلبة`, 'number', (l.custom[p.component_id] ?? p.qty) / 1000);
            i.oninput = () => {
              if (milli(i.value) === p.qty) delete l.custom[p.component_id]; else l.custom[p.component_id] = milli(i.value);
              unitPrice.textContent = money(price(l)); amount.textContent = money(lineTotal(l)); refresh();
            };
            return lb;
          })));
        }
        return box;
      }));
    refresh();
  }
  // اختيار الصنف يضيفه مباشرة، وتكراره يزيد العدد
  function put(it, pack, variant = '') {
    const same = cart.find(l => l.item.id === it.id && l.pack === pack && (l.variant || '') === variant && !Object.keys(l.custom).length);
    if (same) same.qty += 1000; else cart.push({item: it, qty: 1000, pack, custom: {}, variant});
    showCart();
  }
  const find = picker(items, 'ابحث عن صنف أو باركود', put);
  // الفواتير المعلّقة تُحفظ على هذا الجهاز فقط، ولا تخصم شيئاً من المخزون
  function showHeld() {
    const saved = load('parked', []);
    held.replaceChildren(...saved.map(h => card(row(`فاتورة معلّقة — ${h.time}`, h.lines.length + ' سطر'),
      button('استرجاع', () => {
        need(!cart.length, 'احفظ الفاتورة الحالية أو علّقها أولاً');
        for (const x of h.lines) { const it = items.find(i => i.id === x.id); if (it) cart.push({item: it, qty: x.qty, pack: x.pack, custom: x.custom, variant: x.variant || ''}); }
        customer.value = h.customer; memo.value = h.note || '';
        keep('parked', load('parked', []).filter(y => y.key !== h.key)); showCart(); showHeld();
      }, true))));
  }
  const line = l => ({id: l.item.id, qty: l.qty, pack: l.pack, custom: l.custom, variant: l.variant || ''});
  const park = button('تعليق الفاتورة', () => {
    need(cart.length, 'الفاتورة فارغة');
    keep('parked', [...load('parked', []), {key: uuid(), time: new Date().toLocaleTimeString('ar'), customer: customer.value, note: memo.value,
      lines: cart.map(line)}]);
    cart.length = 0; showCart(); showHeld();
  }, true);
  discount.oninput = paid.oninput = pay.method.onchange = refresh;
  currency.onchange = () => { paid.value = discount.value = ''; refresh(); };
  const save = button('حفظ الفاتورة', async () => {
    need(cart.length, 'أضف صنفاً إلى الفاتورة أولاً');
    need(cart.every(l => l.qty > 0), 'أدخل عدد كل صنف');
    const t = sums();
    need(t.rest >= 0, 'المدفوع أكبر من الصافي');
    need(t.rest === 0 || customer.value, 'البيع الآجل يتطلب اختيار العميل');
    const sale = {client_ref: ref, customer_id: customer.value ? Number(customer.value) : null, wallet_id: pay.wallet, warehouse_id: Number(place.value),
      paid: paid.value === '' ? (pay.credit ? 0 : null) : minor(paid.value), discount: minor(discount.value), currency: currency.value || null, note: memo.value.trim() || null,
      rows: cart.map(l => ({item_id: l.item.id, qty: l.qty, pack: l.pack, variant: l.variant || null, components: Object.keys(l.custom).length ? l.custom : null}))};
    try {
      const saved = await api('sales', sale);
      leaveClean();
      location.hash = 'doc/' + saved.id;
    } catch (x) {
      if (!x.offline) throw x;
      const rate = sale.currency ? rateNow() : 0;
      const baseTotal = cartTotal() - (rate ? toBase(sale.discount, rate) : sale.discount);
      const total = rate ? toFx(baseTotal, rate) : baseTotal;
      if (rate) sale.rate = rate;
      need(total > 0 && (sale.paid ?? total) <= total, 'راجع الخصم والمدفوع');
      sale.at = new Date().toISOString();
      sale.rows.forEach((r, n) => { r.charged = price(cart[n]); });
      sellOffline(sale, baseTotal);
      leaveClean();
      v.replaceChildren(shop.top, card(el('h3', null, 'حُفظت الفاتورة على الجهاز'), row('رقم مؤقت', ref.slice(0, 8)),
        cart.map(l => row(label(l), money(lineTotal(l)))), row(`الإجمالي (${curName(sale.currency)})`, money(total)),
        row('المدفوع', money(sale.paid ?? total)), sale.note && row('ملاحظة', sale.note), el('small', {className: 'noprint'}, 'تُرسل تلقائياً عند عودة الاتصال.')), shop.bottom,
        button('طباعة', printPage), button('فاتورة جديدة', () => render(), true));
    }
  });
  v.append(held, card(el('div', {className: 'trio'}, pay.node, c, w), m), card(find, list), card(summary, can('discount') && e, d, nt, save, park));
  const old = drafts.sale;
  delete drafts.sale;
  if (old) {
    customer.value = old.customer; currency.value = old.currency; place.value = old.place; memo.value = old.note;
    pay.method.value = old.method; discount.value = old.discount; paid.value = old.paid; ref = old.ref;
    for (const x of old.lines) { const it = items.find(i => i.id === x.id); if (it) cart.push({item: it, qty: x.qty, pack: x.pack, custom: x.custom, variant: x.variant}); }
  }
  guard = {name: 'sale', dirty: () => cart.length > 0, keep: [], save: () => {
    drafts.sale = {customer: customer.value, currency: currency.value, place: place.value, note: memo.value, method: pay.method.value,
      discount: discount.value, paid: paid.value, ref, lines: cart.map(line)};
  }};
  showCart(); showHeld();
}, 'sale');

// الإجمالي والخصم والمدفوع والمتبقي بعملة المستند
function totals(d) {
  const net = d.currency ? d.fx_total : d.total, given = d.currency ? d.fx_paid : d.paid;
  const lines = d.lines.reduce((t, l) => t + l.amount, 0);
  const discount = d.type === 'sale' ? (d.currency ? toFx(lines - d.total, d.rate) : lines - d.total) : 0;
  const name = d.currency ? ` (${curName(d.currency)})` : '';
  return [discount > 0 && [row('المجموع' + name, money(net + discount)), row('الخصم', money(discount))], row('الإجمالي' + name, money(net)),
    row('المبلغ المدفوع', money(given)), ['sale', 'purchase'].includes(d.type) && row('المبلغ المتبقي', money(net - given)),
    d.currency && row(`المعادل بال${BASE}`, money(d.total))];
}
screen('doc', 'تفاصيل الفاتورة', async (v, id) => {
  const d = await api('docs/' + Number(id));
  const shop = await shopHeader();
  await currencies();
  v.append(shop.top, card(d.voided_by && row('الحالة', 'ملغاة'), row('النوع', TYPES[d.type]), row('الرقم', d.id), row('التاريخ', d.created), d.party && row('الطرف', d.party), d.wallet && row('الصندوق / المحفظة', d.wallet), d.user && row('البائع / المستخدم', d.user), d.warehouse && row('المخزن', d.warehouse), d.memo && row('تنبيه', d.memo),
    totals(d), d.note && row('ملاحظة', d.note)));
  if (d.type === 'sale') {
    const amount = d.currency ? `${money(d.fx_total)} ${curName(d.currency)}` : `${money(d.total)} ${BASE}`;
    const rest = d.currency ? d.fx_total - d.fx_paid : d.total - d.paid;
    const text = [shop.name, `فاتورة رقم ${d.id} — ${d.created.slice(0, 10)}`, ...d.lines.map(l => `• ${l.name} × ${count(l.qty)} = ${money(l.amount)}`),
      `الإجمالي: ${amount}`, rest > 0 ? `المتبقي عليكم: ${money(rest)}` : '', d.note ? `ملاحظة: ${d.note}` : ''].filter(Boolean).join('\n');
    const phone = localPhone(d.phone);
    v.append(el('div', {className: 'noprint card tint'},
      cols(button('واتساب (نص)', () => share(phone, text, 'whatsapp'), true), button('رسالة نصية', () => share(phone, text, 'sms'), true)),
      button('فاتورة جديدة', () => { location.hash = 'sale'; }, true)));
  }
  const canReturn = !d.voided_by && (d.type === 'sale' && can('returns') || d.type === 'purchase' && can('purchases'));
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
  const client = d.type === 'sale' ? (d.phone || '') : '';
  v.append(shop.bottom, outputs(v, `فاتورة ${d.id}`, localPhone(client)));
  if (can('void') && d.type === 'sale' && !d.voided_by && !d.lines.some(l => l.ret_qty)) {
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
  v.append(docs.length ? table(['رقم', 'النوع', 'الطرف', 'المبلغ', 'التاريخ', 'المستخدم'], docs.map(d => [
    type === 'voucher' ? d.id : link(String(d.id), '#doc/' + d.id), TYPES[d.type] + (d.voided_by ? ' (ملغاة)' : ''), d.party || d.memo || '—', d.currency ? `${money(d.fx_total)} ${curName(d.currency)}` : money(d.total), d.created.slice(0, 10), d.user]))
    : card('لا توجد عمليات بعد.'));
}
screen('invoices', 'الفواتير والمرتجعات', v => docList(v, 'sale'), 'invoices');
screen('purchases', 'المشتريات', v => docList(v, 'purchase'), 'purchases');

const isLow = i => i.kind === 'stock' && !i.frozen && i.min_qty > 0 && i.qty <= i.min_qty;
screen('items', 'الأصناف', async v => {
  const items = await api('items');
  const [a, find] = input('بحث بالاسم أو الباركود');
  const box = el('div');
  const show = () => box.replaceChildren(...items.filter(i => fold(i.name).includes(fold(find.value)) || fold(i.category).includes(fold(find.value)) || i.barcode === find.value || i.pack_barcode === find.value || (i.extra || []).some(e => e.code === find.value)).map(i => card(
    row(i.name, money(i.price)),
    i.category && el('small', null, i.category), i.barcode && el('small', null, ' باركود: ' + i.barcode),
    i.extra?.length > 0 && el('small', null, ' | ألوان/باركودات أخرى: ' + i.extra.map(e => e.label || e.code).join('، ')),
    i.kind === 'composite' ? row('يمكن تركيب', i.available + ' علبة') : row('المتوفر', `${count(i.qty)} ${i.unit}`),
    i.pack_size > 0 && row(`كرتون (${i.pack_size})`, money(i.pack_price)),
    isLow(i) && el('strong', {className: 'warn'}, 'قارب على النفاد'),
    i.frozen ? el('strong', {className: 'warn'}, 'مجمّد — لا يظهر في البيع والشراء') : false,
    i.note && el('small', null, i.note), can('items') && link('تعديل / تجميد / حذف', '#edititem/' + i.id))));
  find.oninput = show; show();
  v.append(card(a), box);
});

// تصغير الصورة قبل حفظها
function smallImage(file) {
  return new Promise((done, fail) => {
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const k = Math.min(1, 320 / Math.max(img.width, img.height));
      const canvas = el('canvas', {width: Math.round(img.width * k), height: Math.round(img.height * k)});
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      const png = canvas.toDataURL('image/png');
      done(png.length < 300000 ? png : canvas.toDataURL('image/jpeg', 0.8));
    };
    img.onerror = () => fail(new Error('تعذر قراءة الصورة'));
    img.src = url;
  });
}
const COLORS = [['#0F5D58', 'أخضر زيتي'], ['#1D4E89', 'أزرق'], ['#7A2E5A', 'عنابي'], ['#5B3E96', 'بنفسجي'], ['#8A4B08', 'بني'], ['#1F2937', 'رمادي داكن'], ['#A3231F', 'أحمر']];
screen('shop', 'إعدادات النظام', async v => {
  const s = await api('settings');
  let logo = s.logo || '';
  const [a, name] = input('اسم المحل', 'text', s.name), [b, phone] = input('الهاتف', 'tel', s.phone),
    [c, address] = input('العنوان', 'text', s.address), [d, footer] = input('رسالة أسفل الفاتورة', 'text', s.footer);
  const preview = el('img', {className: 'logo', src: logo, hidden: !logo, alt: 'الشعار'});
  const [f, file] = input('شعار المحل (صورة)', 'file'); file.accept = 'image/*';
  file.onchange = async () => {
    try { logo = await smallImage(file.files[0]); preview.src = logo; preview.hidden = false; } catch (x) { note(x.message); }
  };
  const water = el('input', {type: 'checkbox', checked: !!s.watermark});
  const [g, color] = select('لون البرنامج', COLORS), [h, font] = select('نوع الخط', [['cairo', 'القاهرة'], ['tajawal', 'تجوال'], ['almarai', 'المراعي'], ['system', 'خط الهاتف']]),
    [i, size] = select('حجم الخط', [['14', 'صغير'], ['16', 'متوسط'], ['18', 'كبير'], ['20', 'كبير جداً']]);
  color.value = s.color || '#0F5D58'; font.value = s.font || 'cairo'; size.value = s.size || '16';
  const negative = el('input', {type: 'checkbox', checked: !!s.negative});
  const body = () => ({negative: negative.checked ? '1' : '', name: name.value, phone: phone.value, address: address.value, footer: footer.value, logo,
    watermark: water.checked ? '1' : '', color: color.value, font: font.value, size: size.value});
  color.onchange = font.onchange = size.onchange = () => applyTheme(body());
  v.append(card(el('h3', null, 'بيانات المحل'), a, b, c, d, preview, f, button('حذف الشعار', () => { logo = ''; preview.hidden = true; file.value = ''; }, true),
    el('label', {className: 'perm'}, el('span', null, 'طباعة الشعار خلفية خفيفة على الفاتورة والتقارير'), water)),
    card(el('h3', null, 'المظهر'), g, h, i),
    card(el('h3', null, 'إعدادات النظام'), el('label', {className: 'perm'}, el('span', null, 'السماح بالبيع بالسالب (أكثر من الرصيد)'), negative)),
    button('حفظ', async () => { await api('settings', body()); applyTheme(await api('settings')); note('تم الحفظ', true); }));
}, 'settings');

const UNITS = ['حبة', 'جرام', 'مل', 'كيلو', 'لتر', 'علبة'];
// وحدة من القائمة أو أي وحدة يكتبها المستخدم
function unitField(items, value) {
  const list = [...new Set([...UNITS, ...items.map(i => i.unit).filter(Boolean)])];
  const [a, pick] = select('الوحدة', [...list.map(x => [x, x]), ['', '➕ وحدة أخرى…']]);
  const [b, own] = input('اسم الوحدة الجديدة'); own.maxLength = 30;
  pick.value = value && list.includes(value) ? value : list[0];
  b.hidden = true; pick.onchange = () => { b.hidden = !!pick.value; if (!pick.value) own.focus(); };
  return {nodes: [a, b], get value() { return pick.value || own.value.trim(); }};
}
// أكثر من باركود للصنف الواحد، ولكل باركود لون أو وصف
function codeList(extra) {
  const box = el('div'), rows = [];
  function add(code = '', label = '') {
    const [a, c] = input('باركود إضافي', 'text', code), [b, l] = input('اللون / النوع', 'text', label);
    l.maxLength = 60; c.maxLength = 64;
    const r = {c, l};
    const node = el('div', {className: 'entry'}, cols(a, b), cols(scanButton(x => { c.value = x; }),
      button('حذف هذا الباركود', () => { rows.splice(rows.indexOf(r), 1); node.remove(); }, true)));
    rows.push(r); box.append(node);
  }
  for (const e of extra || []) add(e.code, e.label);
  return {nodes: [box, button('+ باركود آخر لنفس الصنف (ألوان)', () => add(), true)],
    values: () => rows.map(r => ({code: r.c.value.trim(), label: r.l.value.trim()})).filter(x => x.code)};
}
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
  const more = codeList(it?.extra);
  return {
    nodes: [g, names, stock && k, a, b, scanButton(x => { code.value = x; }), more.nodes, stock && [c, d, e, f]],
    values: () => ({extra: more.values(), category: category.value.trim(), price: minor(price.value), buy_price: stock ? minor(buy.value) : 0, barcode: code.value.trim() || null,
      pack_size: stock ? Math.round(Number(size.value || 0)) : 0, pack_price: stock ? minor(packPrice.value) : 0,
      pack_barcode: stock ? packCode.value.trim() || null : null, min_qty: stock ? milli(min.value) : 0}),
  };
}

screen('edititem', 'تعديل صنف', async (v, id) => {
  const items = await api('items'), it = items.find(i => i.id === Number(id));
  need(it, 'الصنف غير موجود');
  const form = itemForm(items, it);
  const [a, name] = input('اسم الصنف', 'text', it.name);
  const done = async text => { history.replaceState(null, '', '#items'); await render(); note(text, true); };  // حتى لا تُمسح الرسالة بالتنقل
  v.append(card(a, form.nodes, button('حفظ', async () => {
    need(name.value.trim(), 'أدخل اسم الصنف');
    await api('items/' + it.id, {name: name.value.trim(), ...form.values()}); done('تم الحفظ');
  })), card(
    el('small', null, it.frozen ? 'الصنف مجمّد: لا يُباع ولا يُشترى.' : 'التجميد يخفي الصنف من البيع والشراء ويبقي سجلاته.'),
    button(it.frozen ? 'إلغاء التجميد' : 'تجميد الصنف', async () => {
      await api(`items/${it.id}/freeze`, {frozen: !it.frozen}); done(it.frozen ? 'أُلغي التجميد' : 'تم تجميد الصنف');
    }, true),
    button('حذف الصنف', async () => {
      if (!confirm(`حذف «${it.name}» نهائياً؟`)) return;
      await api(`items/${it.id}/delete`, {}); done('تم حذف الصنف');
    }, true)));
}, 'items');

let lastItem = null;  // آخر وحدة ومجموعة ومخزن، لإدخال الأصناف تباعاً
screen('newitem', 'إضافة صنف', async v => {
  const items = await api('items');
  const [a, name] = input('اسم الصنف'), unit = unitField(items, lastItem?.unit);
  const form = itemForm(items, undefined);
  const [c, qty] = input('الكمية الموجودة الآن (اختياري)', 'number'), [d, expiry] = input('تاريخ الانتهاء (اختياري)', 'date'),
    [w, place] = select('المخزن', await places());
  if (lastItem) place.value = lastItem.place;
  const nodes = card(a, unit.nodes, form.nodes);
  if (lastItem) nodes.querySelector('input[list=groups]').value = lastItem.group;
  const back = drafts.purchase;
  v.append(back ? card('بعد الحفظ تعود إلى فاتورة المشتريات ويُضاف الصنف إليها.', button('العودة إلى الفاتورة', () => { location.hash = 'purchase'; }, true)) : false,
    nodes, card(el('h3', null, 'الرصيد الحالي'), c, d, w,
    el('small', null, 'تُحسب قيمة الكمية بسعر الشراء وتضاف إلى رأس المال. اتركها فارغة إن كنت ستشتريها بفاتورة مشتريات.')),
    button('حفظ الصنف', async () => {
      need(name.value.trim(), 'أدخل اسم الصنف');
      need(unit.value, 'أدخل اسم الوحدة');
      need(!expiry.value || milli(qty.value) > 0, 'تاريخ الانتهاء يحتاج كمية؛ أو أدخله في فاتورة المشتريات');
      const saved = await api('items', {name: name.value.trim(), unit: unit.value, ...form.values(), qty: milli(qty.value), expiry: expiry.value || null, warehouse_id: Number(place.value)});
      lastItem = {unit: unit.value, place: place.value, group: form.values().category};
      const done = name.value.trim();
      if (back) { back.add.push(saved.id); location.hash = 'purchase'; return; }
      await render();
      $('view').querySelector('input').focus(); window.scrollTo(0, 0);
      note(`تم حفظ «${done}». أدخل الصنف التالي.`, true);
    }));
}, 'items');

screen('composite', 'صنف مركّب', async v => {
  const items = (await api('items')).filter(i => i.kind === 'stock' && !i.frozen);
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
}, 'items');

screen('purchase', 'فاتورة مشتريات', async v => {
  const items = (await api('items')).filter(i => i.kind === 'stock' && !i.frozen), suppliers = await api('parties?kind=supplier');
  if (!items.length || !suppliers.length) return v.append(card('أضف مورداً وصنفاً أولاً.'), link('إضافة صنف', '#newitem'), ' — ', link('إضافة مورد', '#suppliers'));
  const rates = await currencies();
  const [m, currency] = select('عملة الفاتورة (الأسعار والنقل والمدفوع بها)', active(rates));
  const [a, supplier] = select('المورد', partyOptions(suppliers)), [b, freight] = input('مصاريف النقل', 'number'), [c, paid] = input('المدفوع (فارغ = حسب طريقة الدفع)', 'number');
  const [w, place] = select('إلى مخزن', await places());
  m.hidden = currency.options.length < 2;
  const [nt, memo] = input('ملاحظة على الفاتورة (اختياري)'); memo.maxLength = 300;
  const pay = await payment('طريقة الدفع');
  const rows = [], box = el('div'), summary = el('div', {className: 'card tint'});
  const lineValue = x => Math.round(minor(x.cost.value) * milli(x.qty.value) / 1000);
  const total = () => rows.reduce((t, x) => t + lineValue(x), 0) + minor(freight.value);
  const refresh = () => {
    for (const x of rows) x.amount.textContent = money(lineValue(x));
    head.hidden = !rows.length;
    summary.replaceChildren(row('إجمالي الفاتورة', money(total())));
  };
  const head = el('div', {className: 'line head', hidden: true}, ...['الصنف', 'سعر الشراء', 'العدد', 'الإجمالي', ''].map(x => el('span', null, x)));
  box.className = 'card';
  box.append(head);
  function addRow(it, pack) {
    const old = rows.find(r => r.item.id === it.id);
    if (old) { old.qty.value = Number(old.qty.value || 0) + 1; return refresh(); }
    const cell = (label, value) => el('input', {type: 'number', step: 'any', min: 0, inputMode: 'decimal', ariaLabel: label, value});
    const qty = cell('العدد', 1), cost = cell('سعر شراء الوحدة أو الكرتون', it.buy_price ? it.buy_price / 100 : '');
    const unit = el('select', {ariaLabel: 'الوحدة'}, el('option', {value: '1'}, it.unit), it.pack_size ? el('option', {value: String(it.pack_size)}, `كرتون (${it.pack_size})`) : false);
    const expiry = el('input', {type: 'date', ariaLabel: 'تاريخ الانتهاء'});
    const amount = el('strong'), remove = el('button', {type: 'button', className: 'x', ariaLabel: 'حذف السطر'}, '×');
    unit.hidden = !it.pack_size;
    const r = {item: it, qty, cost, unit, expiry, amount};
    unit.onchange = () => { cost.value = it.buy_price ? it.buy_price * Number(unit.value) / 100 : ''; refresh(); };
    if (pack) { unit.value = String(it.pack_size); unit.onchange(); }
    qty.oninput = cost.oninput = refresh; qty.onfocus = () => qty.select();
    const node = el('div', {className: 'entry'}, el('div', {className: 'line'}, el('span', null, it.name), cost, qty, amount, remove),
      el('div', {className: 'extra'}, unit, el('label', null, 'ينتهي في', expiry)));
    remove.onclick = () => { rows.splice(rows.indexOf(r), 1); node.remove(); refresh(); };
    rows.push(r); box.append(node); refresh();
  }
  freight.oninput = refresh; refresh();
  const snapshot = () => ({supplier: supplier.value, currency: currency.value, freight: freight.value, paid: paid.value, place: place.value, note: memo.value,
    method: pay.method.value, add: [],
    rows: rows.map(x => ({id: x.item.id, qty: x.qty.value, cost: x.cost.value, unit: x.unit.value, expiry: x.expiry.value}))});
  guard = {name: 'purchase', dirty: () => rows.length > 0, keep: ['newitem'], save: () => { drafts.purchase = snapshot(); }};
  const old = drafts.purchase;
  delete drafts.purchase;
  if (old) {
    if (suppliers.some(p => String(p.id) === old.supplier)) supplier.value = old.supplier;
    currency.value = old.currency; freight.value = old.freight; paid.value = old.paid; place.value = old.place; memo.value = old.note; pay.method.value = old.method;
    for (const x of old.rows) {
      const it = items.find(i => i.id === x.id);
      if (!it) continue;
      addRow(it);
      const r = rows[rows.length - 1];
      r.unit.value = x.unit; r.qty.value = x.qty; r.cost.value = x.cost; r.expiry.value = x.expiry;
    }
    for (const id of old.add) { const it = items.find(i => i.id === id); if (it) addRow(it); }
    old.add = []; refresh();
  }
  v.append(card(el('div', {className: 'trio'}, a, pay.node, w), m), card(picker(items, 'ابحث عن صنف أو باركود', addRow), link('صنف غير موجود؟ أضفه', '#newitem')), box, summary,
    card(cols(b, c), nt, button('حفظ الفاتورة', async () => {
      need(rows.length && rows.every(r => milli(r.qty.value) > 0 && minor(r.cost.value) > 0), 'أضف الأصناف وأكمل الكمية والسعر');
      const r = await api('purchases', {note: memo.value.trim() || null, currency: currency.value || null, supplier_id: Number(supplier.value), freight: minor(freight.value),
        paid: paid.value === '' ? (pay.credit ? 0 : total()) : minor(paid.value), wallet_id: pay.wallet, warehouse_id: Number(place.value),
        expiry: rows.map(x => x.expiry.value || null),
        rows: rows.map(x => ({item_id: x.item.id, qty: milli(x.qty.value) * Number(x.unit.value), value: lineValue(x)}))});
      leaveClean();
      location.hash = 'doc/' + r.id; note('تم حفظ فاتورة المشتريات', true);
    })));
}, 'purchases');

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
}, 'items');

screen('wallets', 'المحافظ', async v => {
  const list = await api('wallets'), d = await api('dashboard');
  await currencies();
  const [a, name] = input('اسم محفظة جديدة');
  v.append(list.filter(w => !w.user_id).map(w => {
    const amounts = d.wallets.filter(x => x.id === w.id);
    return card(el('h3', null, w.name), amounts.length ? amounts.map(x => row(curName(x.currency), money(x.amount))) : row('الرصيد', '0'));
  }), card(a, button('إضافة محفظة', async () => {
    need(name.value.trim(), 'أدخل الاسم'); await api('wallets', {name: name.value.trim()}); await render();
  })));
}, 'vouchers');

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
  const contacts = native && native.pickContact && button('اختيار من جهات الاتصال', () => {
    window.onContact = (n, num) => { if (!name.value) name.value = n; phone.value = num.replace(/[^\d+]/g, ''); };
    native.pickContact();
  }, true);
  v.append(card(a, b, contacts, customer && c, save), list.map(p => card(
    row(p.name, balances(p)), p.phone && el('small', null, p.phone),
    customer && p.credit_limit > 0 && row('سقف الدين', money(p.credit_limit)),
    can('parties', customer ? 'reports' : 'purchases') && [link('كشف الحساب', `#statement/${kind}/${p.id}`), can('parties') && edit(p)])));
}
screen('customers', 'العملاء', v => partyScreen(v, 'customer'));
screen('suppliers', 'الموردون', v => partyScreen(v, 'supplier'), 'purchases', 'vouchers');

function ledgerTable(rows) {
  return rows.length ? table(['التاريخ', 'البيان', 'مدين', 'دائن', 'الرصيد'], rows.map(r => [r.created.slice(0, 10), `${TYPES[r.type]} ${r.id}`,
    r.debit ? money(r.debit) : '', r.credit ? money(r.credit) : '', money(r.balance)])) : card('لا توجد حركات.');
}
screen('statement', 'كشف حساب ومطابقة', async (v, kind, id) => {
  const party = (await api('parties?kind=' + kind)).find(p => p.id === Number(id));
  need(party, 'غير موجود');
  const shop = await shopHeader();
  const [a, currency] = select('العملة', [['base', BASE], ...(await currencies()).map(c => [c.code, c.name])]);
  const [b, start] = input('من تاريخ', 'date'), [c, end] = input('إلى تاريخ', 'date');
  const box = el('div');
  let message = '';
  const show = async () => {
    const all = await api(`ledger?account=${kind === 'customer' ? '12' : '21'}&party_id=${Number(id)}&currency=${currency.value}`);
    const rows = all.filter(r => (!start.value || r.created.slice(0, 10) >= start.value) && (!end.value || r.created.slice(0, 10) <= end.value));
    const before = all.filter(r => start.value && r.created.slice(0, 10) < start.value).pop();
    const opening = before ? before.balance : 0, closing = rows.length ? rows[rows.length - 1].balance : opening;
    const name = currency.value === 'base' ? BASE : curName(currency.value);
    // المدين − الدائن: موجب يعني المبلغ لنا عنده
    const owed = closing === 0 ? 'الحساب متطابق، لا رصيد' : `الرصيد ${money(Math.abs(closing))} ${name} ${closing > 0 ? 'لنا عندكم' : 'لكم عندنا'}`;
    const date = end.value || new Date().toISOString().slice(0, 10);
    message = `${shop.name}\nمطابقة حساب: ${party.name}\n${owed} حتى تاريخ ${date}\nنرجو المطابقة والرد.`;
    box.replaceChildren(card(el('h3', null, `كشف حساب: ${party.name}`), row('العملة', name), start.value && row('من', start.value), row('إلى', date),
      row('رصيد سابق', money(opening))), ledgerTable(rows), card(el('strong', null, owed),
      el('div', {className: 'sign'}, el('span', null, 'توقيع المحل: ........'), el('span', null, `توقيع ${kind === 'customer' ? 'العميل' : 'المورد'}: ........`))));
  };
  currency.onchange = start.onchange = end.onchange = show;
  const phone = localPhone(party.phone);
  v.append(el('div', {className: 'noprint'}, card(a, cols(b, c))), shop.top, box, shop.bottom, outputs(v, `كشف حساب ${party.name}`, phone),
    cols(button('إرسال المطابقة واتساب', () => share(phone, message, 'whatsapp'), true), button('رسالة نصية', () => share(phone, message, 'sms'), true)));
  await show();
}, 'parties', 'reports', 'purchases');

const REPORTS = [['profit', 'الأرباح حسب الصنف'], ['sale', 'المبيعات'], ['sale_return', 'مرتجع المبيعات'], ['purchase', 'المشتريات'],
  ['purchase_return', 'مرتجع المشتريات'], ['vouchers', 'السندات والمصروفات'], ['all', 'كل الحركات'], ['count', 'جرد: الصنف والعدد'], ['inventory', 'جرد: الصنف والعدد والسعر والإجمالي'], ['stock', 'المخزون بسعر التكلفة'], ['capital', 'رأس المال'], ['debts', 'الديون']];
screen('reports', 'التقارير', async v => {
  const shop = await shopHeader();
  await currencies();
  const today = new Date().toISOString().slice(0, 10);
  const [a, kind] = select('التقرير', REPORTS), [b, start] = input('من تاريخ', 'date', today.slice(0, 8) + '01'), [c, end] = input('إلى تاريخ', 'date', today);
  const box = el('div');
  const amount = d => d.currency ? `${money(d.fx_total)} ${curName(d.currency)}` : money(d.total);
  const show = async () => {
    const r = await api(`report?start=${start.value || '2000-01-01'}&end=${end.value || today}`);
    const title = el('h3', null, REPORTS.find(x => x[0] === kind.value)[1]);
    const dated = !['count', 'inventory', 'stock', 'capital', 'debts'].includes(kind.value);
    const head = card(title, dated ? row(`من ${start.value}`, `إلى ${end.value}`) : row('حتى الآن', today));
    let body;
    const sum = (list, key) => list.reduce((t, x) => t + x[key], 0);
    if (kind.value === 'profit') {
      body = [table(['الصنف', 'العدد', 'المبيعات', 'التكلفة', 'الربح'], [...r.items.map(i => [i.name, count(i.qty), money(i.sales), money(i.cost), money(i.profit)]),
        ['المجموع', '', money(sum(r.items, 'sales')), money(sum(r.items, 'cost')), money(sum(r.items, 'profit'))]]),
        card(row('الإيرادات', money(r.revenue)), row('التكاليف والمصروفات', money(r.expenses)), row('صافي الربح', money(r.net_profit)))];
    } else if (kind.value === 'count') {
      body = [table(['الصنف', 'العدد'], r.stock.map(i => [i.name, `${count(i.qty)} ${i.unit}`])), card(row('عدد الأصناف', r.stock.length))];
    } else if (kind.value === 'inventory') {
      const value = i => Math.round(i.price * i.qty / 1000);
      body = [table(['الصنف', 'العدد', 'سعر البيع', 'الإجمالي'], r.stock.map(i => [i.name, `${count(i.qty)} ${i.unit}`, money(i.price), money(value(i))])),
        card(row('عدد الأصناف', r.stock.length), row('الإجمالي بسعر البيع', money(r.stock.reduce((t, i) => t + value(i), 0))))];
    } else if (kind.value === 'capital') {
      const c = await api('reports/capital');
      body = [card(el('h3', null, 'ما لدى المحل'), row('الصندوق الرئيسي', money(c.cash)), row('صناديق المستخدمين', money(c.boxes)), row('المحافظ', money(c.wallets)),
        row('البضاعة (بسعر التكلفة)', money(c.stock)), row('ديون لنا عند العملاء', money(c.customers)), row('المجموع', money(c.assets))),
        card(el('h3', null, 'ما على المحل'), row('ديون للموردين', money(c.suppliers))),
        card(row('صافي رأس المال الحالي', money(c.net))),
        card(row('رأس المال المدخل', money(c.invested)), row('الأرباح', money(c.profit)), row('مسحوبات المالك', money(c.drawings)))];
    } else if (kind.value === 'stock') {
      body = [table(['الصنف', 'الكمية', 'القيمة'], [...r.stock.map(i => [i.name, `${count(i.qty)} ${i.unit}`, money(i.value)]), ['المجموع', '', money(sum(r.stock, 'value'))]])];
    } else if (kind.value === 'debts') {
      body = [table(['الاسم', 'النوع', 'المبلغ'], r.debts.map(x => [x.name, x.kind === 'customer' ? 'عليه' : 'له', money(x.amount)])),
        card(row('لنا عند العملاء', money(sum(r.debts.filter(x => x.kind === 'customer'), 'amount'))),
          row('علينا للموردين', money(sum(r.debts.filter(x => x.kind === 'supplier'), 'amount'))))];
    } else {
      const types = kind.value === 'vouchers' ? ['receipt', 'payment', 'expense', 'drawing', 'exchange'] : [kind.value];
      const docs = r.docs.filter(d => kind.value === 'all' || types.includes(d.type));
      const live = docs.filter(d => !d.voided_by && d.type !== 'void');
      body = [table(['رقم', 'النوع', 'الطرف / البيان', 'المبلغ', 'التاريخ', 'المستخدم'], docs.map(d => [d.id, TYPES[d.type] + (d.voided_by ? ' (ملغاة)' : ''),
        d.party || d.memo || d.wallet || '—', amount(d), d.created.slice(0, 10), d.user])),
        card(row('العدد', live.length), kind.value !== 'all' && row(`المجموع بال${BASE}`, money(sum(live, 'total'))))];
    }
    box.replaceChildren(head, ...body);
  };
  kind.onchange = start.onchange = end.onchange = () => show().catch(x => note(x.message));
  v.append(el('div', {className: 'noprint'}, card(a, cols(b, c))), shop.top, box, shop.bottom, outputs(v, 'تقرير'));
  await show();
}, 'reports');

function barcodeImage(code, qr) {
  if (qr) {
    const q = qrcode(0, 'M'); q.addData(unescape(encodeURIComponent(code)), 'Byte'); q.make();
    return el('img', {src: q.createDataURL(4, 2), className: 'qr', alt: code});
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  JsBarcode(svg, code, {format: 'CODE128', height: 40, width: 1.6, margin: 2, fontSize: 12});
  return svg;
}
screen('labels', 'طباعة باركود و QR', async v => {
  const items = (await api('items')).flatMap(i => [i, ...(i.extra || []).map(e => ({...i, id: i.id + ':' + e.code, barcode: e.code, pack_barcode: null, extra: [],
    name: e.label ? `${i.name} — ${e.label}` : `${i.name} (${e.code})`}))]);
  const [a, kind] = select('النوع', [['bar', 'باركود'], ['qr', 'رمز QR']]);
  const chosen = new Map(), list = el('div'), sheet = el('div', {className: 'labels'});
  const draw = () => {
    list.replaceChildren(...[...chosen.values()].map(x => {
      const [l, n] = input(`${x.item.name} — عدد الملصقات`, 'number', x.copies);
      n.oninput = () => { x.copies = Math.min(200, Math.max(0, Math.round(Number(n.value) || 0))); paint(); };
      return l;
    }));
    paint();
  };
  function paint() {
    sheet.replaceChildren(...[...chosen.values()].flatMap(x => Array.from({length: x.copies}, () =>
      el('div', {className: 'label'}, el('small', null, x.item.name), barcodeImage(x.item.barcode, kind.value === 'qr'), el('strong', null, money(x.item.price))))));
  }
  async function add(it) {
    if (!it.barcode) {  // يولّد رقماً داخلياً ويحفظه للصنف
      need(can('items'), 'هذا الصنف دون باركود');
      const code = '29' + String(it.id).padStart(8, '0');
      try { await api(`items/${it.id}/barcode`, {barcode: code}); it.barcode = code; } catch (x) { return note(x.message); }
    }
    if (!/^[\x20-\x7E]+$/.test(it.barcode) && kind.value !== 'qr') return note('هذا الباركود لا يُطبع إلا كرمز QR');
    chosen.set(it.id, {item: it, copies: (chosen.get(it.id)?.copies || 0) + 1});
    draw();
  }
  kind.onchange = paint;
  v.append(el('div', {className: 'noprint'}, card(a, picker(items, 'اختر الأصناف', it => add(it).catch(x => note(x.message))), list)), sheet,
    button('طباعة', () => { need(sheet.children.length, 'اختر صنفاً أولاً'); printPage(); }));
});

screen('ledger', 'دفتر الأستاذ', async v => {
  const accounts = await api('reports/trial-balance');
  const [a, pick] = select('الحساب', accounts.map(x => [x.code, x.name]));
  const box = el('div');
  const show = async () => box.replaceChildren(ledgerTable(await api('ledger?account=' + pick.value)));
  pick.onchange = show; v.append(card(a), box); await show();
}, 'reports', 'accounting');

screen('vouchers', 'السندات', async v => {
  const customers = await api('parties?kind=customer'), suppliers = can('vouchers') ? await api('parties?kind=supplier') : [];
  const [m, currency] = select('العملة', active(await currencies()));
  const [a, type] = select('نوع السند', can('vouchers') ? [['receipt', 'قبض من عميل'], ['payment', 'صرف لمورد'], ['expense', 'مصروف'], ['drawing', 'مسحوبات المالك']] : [['receipt', 'قبض من عميل']]);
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
  if (can('vouchers')) await docList(v, 'voucher');
}, 'receipts', 'vouchers');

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
}, 'accounting');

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
}, 'items');

screen('boxes', 'صناديق المستخدمين', async v => {
  const list = await api('boxes'), d = await api('dashboard');
  await currencies();
  v.append(card(row('الصندوق الرئيسي', money(d.cash)), Object.entries(d.foreign_cash || {}).map(([c, x]) => row(curName(c), money(x))),
    el('small', null, 'المطابقة: أدخل المبلغ الذي استلمت عدّه، ويُسجَّل الفرق عجزاً أو زيادة. الترحيل: ينقل المبلغ إلى الصندوق الرئيسي.')));
  if (!list.length) return v.append(card('لا توجد صناديق بعد. يُنشأ صندوق لكل مستخدم تضيفه.'), link('إضافة مستخدم', '#users'));
  for (const w of list) {
    const amounts = w.amounts.length ? w.amounts : [{currency: null, amount: 0}];
    v.append(card(el('h3', null, `${w.name}${w.active ? '' : ' (المستخدم موقوف)'}`), amounts.map(x => {
      const code = x.currency || null;
      const [a, counted] = input(`المبلغ المعدود (${curName(code)})`, 'number');
      return el('div', {className: 'entry'}, row(`رصيد ${curName(code)}`, money(x.amount)), a, cols(
        button('مطابقة', async () => {
          need(counted.value !== '', 'أدخل المبلغ المعدود');
          const gap = minor(counted.value) - x.amount;
          if (gap && !confirm(`الفرق ${money(Math.abs(gap))} ${gap < 0 ? 'عجز' : 'زيادة'}. تسجيله؟`)) return;
          if (gap) await api('cash-count', {wallet_id: w.id, counted: minor(counted.value), currency: code});
          await render(); note(gap ? 'سُجلت المطابقة بالفرق' : 'الصندوق مطابق', true);
        }, true),
        x.amount > 0 ? button('ترحيل للرئيسي', async () => {
          if (!confirm(`ترحيل ${money(x.amount)} ${curName(code)} من «${w.name}» إلى الصندوق الرئيسي؟`)) return;
          await api('exchange', {source_wallet: w.id, target_wallet: null, source: code, target: code, amount: x.amount, received: x.amount, memo: 'ترحيل ' + w.name});
          await render(); note('تم الترحيل', true);
        }) : false));
    })));
  }
}, 'manager');

screen('import', 'استيراد الأصناف من إكسل', async v => {
  const result = el('div');
  const [a, file] = input('ملف الأصناف (xlsx أو csv)', 'file'); file.accept = '.xlsx,.csv';
  v.append(card('١- نزّل القالب واملأه: اسم الصنف وسعر البيع مطلوبان، وأكثر من باركود تُفصل بفاصلة.',
    button('تنزيل قالب إكسل', async () => saveFile((await api('import/template')).data, 'قالب الأصناف.xlsx', XLSX), true)),
    card('٢- اختر الملف بعد تعبئته.', a, button('استيراد', async () => {
      need(file.files.length, 'اختر الملف أولاً');
      need(file.files[0].size < 3000000, 'الملف كبير جداً؛ قسّمه');
      const r = await api('import/items', {data: await readBase64(file.files[0])}, 120000);
      result.replaceChildren(card(row('أُضيف', r.added), row('لم يُضف', r.skipped.length),
        r.skipped.map(x => el('small', {className: 'warn'}, `سطر ${x.line} ${x.name}: ${x.reason}`, el('br')))));
      file.value = ''; api('items').catch(() => {});
    })), result);
}, 'items');

screen('cash', 'عدّ الصندوق', async v => {
  const rates = await currencies(), d = await api('dashboard');
  const [m, currency] = select('العملة', active(rates)), [a, counted] = input('المبلغ المعدود فعلياً', 'number');
  const [x, box] = select('الصندوق أو المحفظة', await boxes());
  const expected = el('div');
  const balance = () => box.value ? d.wallets.find(w => w.id == box.value && (w.currency || '') === currency.value)?.amount || 0
    : role !== 'manager' ? (currency.value ? 0 : d.my_box || 0) : currency.value ? d.foreign_cash[currency.value] || 0 : d.cash;
  const show = () => expected.replaceChildren(role !== 'manager' && currency.value && !box.value ? '' : row('الرصيد المفترض', money(balance())));
  currency.onchange = box.onchange = show; show();
  v.append(card(x, m, expected, a, button('تسجيل العدّ', async () => {
    need(counted.value !== '', 'أدخل المبلغ');
    if (!confirm('الفرق يُسجَّل عجزاً أو إيراداً. متابعة؟')) return;
    await api('cash-count', {wallet_id: Number(box.value) || null, counted: minor(counted.value), currency: currency.value || null}); await render(); note('تم التسجيل', true);
  })));
}, 'vouchers');

screen('currencies', 'العملات وأسعار الصرف', async v => {
  const list = await currencies();
  v.append(card(row('العملة الأساسية', BASE), el('small', null, 'السعر = كم ريالاً يمنياً تساوي الوحدة الواحدة. صفر = العملة غير مفعلة.')),
    list.map(c => { const [a, rate] = input(`سعر ${c.name}`, 'number', c.rate / 100);
      return card(a, button('حفظ', async () => {
        await api('currencies', {code: c.code, name: c.name, rate: minor(rate.value)}); await currencies(); note(`تم حفظ سعر ${c.name}`, true);
      })); }));
}, 'settings');

screen('exchange', 'مصارفة العملات', async v => {
  const options = active(await currencies()), d = await api('dashboard');
  const [a, source] = select('من صندوق', options), [b, amount] = input('المبلغ المدفوع', 'number'),
    [c, target] = select('إلى صندوق', options), [e, received] = input('المبلغ المستلم فعلاً', 'number'), [f, memo] = input('اسم الصرّاف');
  const [x, from] = select('المصدر', await boxes()), [y, to] = select('الوجهة', await boxes());
  if (options.length > 1) target.value = options[1][0];
  v.append(card(row(role === 'manager' ? BASE : 'صندوقي', money(role === 'manager' ? d.cash : d.my_box || 0)), Object.entries(d.foreign_cash || {}).map(([k, x]) => row(curName(k), money(x))),
    (d.wallets || []).map(w => row(`محفظة ${w.name} — ${curName(w.currency)}`, money(w.amount)))),
    card(x, a, b, y, c, e, f, button('حفظ المصارفة', async () => {
      need(source.value !== target.value || from.value !== to.value, 'اختر صندوقين أو عملتين مختلفتين'); need(minor(amount.value) > 0 && minor(received.value) > 0, 'أدخل المبلغين');
      await api('exchange', {source_wallet: Number(from.value) || null, target_wallet: Number(to.value) || null, source: source.value || null, amount: minor(amount.value), target: target.value || null,
        received: minor(received.value), memo: memo.value || null});
      await render(); note('تمت المصارفة', true);
    })));
}, 'vouchers');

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
}, 'accounting');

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
}), 'reports', 'accounting');
screen('income', 'قائمة الدخل والمركز المالي', v => periodReport(v, async q => {
  const s = await api('reports/statements?' + q);
  return [card(el('h3', null, 'قائمة الدخل للفترة'), row('الإيرادات', money(s.revenue)), row('التكاليف والمصروفات', money(s.expenses)), row('صافي الربح', money(s.net_profit))),
    card(el('h3', null, 'المركز المالي حتى نهاية الفترة'), row('الأصول', money(s.assets)), row('الخصوم', money(s.liabilities)), row('حقوق الملكية', money(s.equity)))];
}), 'reports');

screen('users', 'المستخدمون والصلاحيات', async (v, id) => {
  const users = await api('users'), names = await api('perms');
  const editing = users.find(u => u.id === Number(id));
  const [a, name] = input('اسم المستخدم', 'text', editing?.name || ''), [b, pin] = input(editing ? 'رمز جديد (فارغ = دون تغيير)' : 'الرمز السري', 'password'),
    [c, r] = select('الدور', [['cashier', 'مستخدم بصلاحيات محددة'], ['manager', 'مدير (كل الصلاحيات)']]);
  const [d, email] = input('البريد الإلكتروني (لاسترجاع الرمز)', 'email', editing?.email || '');
  name.disabled = !!editing; r.value = editing?.role || 'cashier';
  const have = new Set(editing ? editing.perms : names.cashier);
  const checks = Object.entries(names.all).map(([key, text]) => {
    const box = el('input', {type: 'checkbox', checked: have.has(key)});
    return {key, box, node: el('label', {className: 'perm'}, el('span', null, text), box)};
  });
  const table_ = card(el('h3', null, 'الصلاحيات'), checks.map(x => x.node));
  r.onchange = () => { table_.hidden = r.value === 'manager'; }; r.onchange();
  v.append(card(users.map(u => el('a', {className: 'row plain', href: '#users/' + u.id}, el('span', null, u.name),
      el('strong', {className: u.active ? '' : 'warn'}, !u.active ? 'موقوف' : u.role === 'manager' ? 'مدير' : `${u.perms.length} صلاحية`)))),
    card(el('h3', null, editing ? `تعديل ${editing.name}` : 'مستخدم جديد'), a, b, c, d), table_,
    button(editing ? 'حفظ التعديل' : 'إضافة المستخدم', async () => {
      const picked = checks.filter(x => x.box.checked).map(x => x.key);
      if (editing) await api('users/' + editing.id, {role: r.value, perms: picked, pin: pin.value, email: email.value.trim()});
      else {
        need(name.value.trim() && pin.value.length >= (r.value === 'manager' ? 6 : 4), 'الرمز: 4 خانات للمستخدم و6 للمدير');
        await api('users', {name: name.value.trim(), pin: pin.value, role: r.value, perms: picked, email: email.value.trim()});
      }
      location.hash = 'users'; await render(); note('تم الحفظ', true);
    }), editing && editing.name !== me && button(editing.active ? '⛔ إيقاف المستخدم' : 'إعادة تفعيل المستخدم', async () => {
      if (editing.active && !confirm(`إيقاف «${editing.name}»؟ لن يستطيع الدخول حتى تعيد تفعيله.`)) return;
      await api('users/' + editing.id, {role: editing.role, perms: editing.perms, pin: '', email: editing.email, active: !editing.active});
      await render(); note(editing.active ? 'أُوقف المستخدم' : 'أُعيد تفعيل المستخدم', true);
    }, true), editing && button('مستخدم جديد', () => { location.hash = 'users'; }, true));
}, 'manager');

// يطلب من البرنامج إرسال النسخة إن حان موعدها، أياً كان المستخدم
const scheduledBackup = () => { if (token) api('backup/email', {auto: true}, 60000).catch(() => {}); };
setInterval(scheduledBackup, 600000);

async function mailCard() {
  const s = await api('mail');
  const [a, email] = input('بريد الإرسال (Gmail)', 'email', s.email),
    [b, password] = input(s.configured ? 'كلمة مرور التطبيق (محفوظة؛ اتركها فارغة)' : 'كلمة مرور التطبيق (16 حرفاً)', 'password'),
    [c, to] = input('بريد الفرع الذي تصل إليه النسخ (فارغ = نفس البريد)', 'email', s.to);
  const auto = el('input', {type: 'checkbox', checked: s.auto});
  const [h, hour] = select('وقت أول نسخة في اليوم', Array.from({length: 24}, (_, n) => [n, `${n % 12 || 12} ${n < 12 ? 'صباحاً' : 'مساءً'}`]));
  const [t, times] = select('عدد المرات في اليوم', [[1, 'مرة'], [2, 'مرتان'], [3, '3 مرات'], [4, '4 مرات'], [6, '6 مرات'], [12, '12 مرة'], [24, 'كل ساعة']]);
  hour.value = s.hour; times.value = s.times;
  const save = () => api('mail', {email: email.value.trim(), password: password.value, to: to.value.trim(), auto: auto.checked, hour: Number(hour.value), times: Number(times.value)});
  return card(el('h3', null, 'النسخ الاحتياطي بالبريد'), a, b, c,
    el('label', {className: 'perm'}, el('span', null, 'إرسال النسخ تلقائياً حسب المواعيد'), auto), cols(h, t),
    el('small', null, 'الإعداد واحد لكل مستخدمي هذا الهاتف. يُرسل في الموعد والتطبيق مفتوح، وما فات يُرسل عند فتحه.'),
    s.last ? row('آخر إرسال', new Date(s.last * 1000).toLocaleString('ar-EG-u-nu-latn')) : false,
    s.error ? el('strong', {className: 'warn'}, 'آخر محاولة تلقائية فشلت: ' + s.error) : false,
    button('حفظ إعدادات البريد', async () => { await save(); await render(); note('تم الحفظ', true); }),
    button('إرسال نسخة الآن', async () => {
      await save();
      const r = await api('backup/email', {auto: false}, 90000);
      await render(); note('أُرسلت النسخة إلى ' + r.to, true);
    }, true),
    el('small', null, 'كلمة مرور التطبيق ليست كلمة مرور بريدك: فعّل «التحقق بخطوتين» في حساب Google ثم أنشئها من myaccount.google.com/apppasswords. ويُستخدم هذا البريد أيضاً لإرسال رمز استرجاع الدخول.'));
}

screen('backup', 'النسخ الاحتياطي', async v => {
  v.append(await mailCard());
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
}, 'manager');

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

// ---------- الشريط الجانبي ----------
function closeDrawer() { $('drawer').hidden = $('shade').hidden = true; }
function openDrawer() {
  const item = (href, icon, text) => el('a', {href, onclick: closeDrawer}, el('span', null, icon), text);
  $('drawer').replaceChildren(el('strong', null, load('settings', {}).name || 'روعة'), el('small', null, me), item('#home', '🏠', 'الرئيسية'),
    ...GROUPS.flatMap(([title, , list]) => {
      const seen = list.filter(([k]) => allowed(screens[k]));
      return seen.length ? [el('h3', null, title), ...seen.map(([k, t, icon]) => item('#' + k, icon, t))] : [];
    }));
  $('drawer').hidden = $('shade').hidden = false;
}
$('menu').onclick = openDrawer;
$('shade').onclick = closeDrawer;

// ---------- التنقل ----------
let turn = 0;
let guard = null;  // فاتورة مفتوحة تحتاج حماية عند مغادرتها
const leaveClean = () => { if (guard) delete drafts[guard.name]; guard = null; };
function navigate() {
  const next = location.hash.slice(1).split('/')[0];
  if (guard && token && next !== guard.name) {
    if (guard.keep?.includes(next)) guard.save();
    else if (!guard.dirty()) delete drafts[guard.name];
    else if (confirm('الفاتورة لم تُحفظ بعد. هل تريد الخروج منها ومسحها؟\n«إلغاء» للمتابعة فيها')) delete drafts[guard.name];
    else { history.pushState(null, '', '#' + guard.name); closeDrawer(); return; }
  }
  render();
}
async function render() {
  guard = null;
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
  $('menu').hidden = !s;
  closeDrawer();
  document.body.classList.remove('a4');
  if (s === screens.home) $('title').textContent = load('settings', {}).name || s.title;
  $('today').textContent = new Date().toLocaleDateString('ar-EG-u-nu-latn', {weekday: 'long', day: 'numeric', month: 'long', year: 'numeric'});
  if (!s) return loginScreen(view).catch(x => note(x.message));
  if (!allowed(s)) return note('لا تملك صلاحية هذه الشاشة');
  try { await s.fn(view, ...args); } catch (x) { if (mine === turn) note(x.message); }
}
window.onhashchange = navigate;
window.addEventListener('online', () => flush().then(prefetch));
setInterval(flush, 30000);
if (!native && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
applyTheme();
render().then(flush).then(() => { if (token) return prefetch().then(() => applyTheme()); });
showPending();
