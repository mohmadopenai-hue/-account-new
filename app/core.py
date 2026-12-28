"""منطق العمل: المخزون، الصنف المركّب، القيود، التقارير. كل دالة كتابة تُستدعى داخل transaction()."""
import json
import re
from datetime import date

from . import db

CASH, CUSTOMERS, STOCK, SUPPLIERS, CAPITAL, DRAWINGS = '11', '12', '13', '21', '31', '32'
SALES, RETURNS, DISCOUNT, COGS, EXPENSES, DAMAGE = '41', '42', '43', '51', '52', '53'
OTHER_INCOME = '44'
FX = '54'
CONTROLLED = (CUSTOMERS, STOCK, SUPPLIERS)  # لا تُعدَّل بقيد يدوي حتى تطابق دفاترها


class Rejected(Exception):
    pass


def need(cond, message):
    if not cond:
        raise Rejected(message)


def share(total, part, whole):
    """نصيب part من whole، بتقريب لأقرب فلس دون أعداد عشرية."""
    return (total * part * 2 + whole) // (whole * 2)


def item(con, item_id):
    row = con.execute('SELECT * FROM items WHERE id=?', (item_id,)).fetchone()
    need(row, 'الصنف غير موجود')
    return row


def party(con, party_id, kind):
    row = con.execute('SELECT * FROM parties WHERE id=? AND kind=?', (party_id, kind)).fetchone()
    need(row, 'العميل غير موجود' if kind == 'customer' else 'المورد غير موجود')
    return row


def new_doc(con, type_, user, total, party_id=None, paid=0, memo=None, client_ref=None):
    return con.execute('INSERT INTO docs(type,party_id,total,paid,memo,user_id,client_ref) VALUES(?,?,?,?,?,?,?)',
                       (type_, party_id, total, paid, memo, user, client_ref)).lastrowid


def post(con, doc, entries):
    """entries: (حساب، مدين، دائن، طرف[، عملة، مبلغ العملة]). المدين والدائن دائماً بالعملة الأساسية.
    القيد غير المتوازن خطأ برمجي ويُلغي العملية كلها."""
    rows = []
    for e in entries:
        account, debit, credit, party_id = e[:4]
        currency, fx = e[4:6] if len(e) > 4 else (None, 0)
        wallet = e[6] if len(e) > 6 else None  # None = الصندوق النقدي
        if debit or credit:
            rows.append((doc, account, debit, credit, party_id, currency, fx if currency else 0, wallet))
    if sum(r[2] for r in rows) != sum(r[3] for r in rows):
        raise AssertionError('قيد غير متوازن')
    con.executemany('INSERT INTO journal(doc_id,account,debit,credit,party_id,currency,fx,wallet) VALUES(?,?,?,?,?,?,?,?)', rows)


def fx_line(gain):
    """فرق الصرف: الموجب ربح (دائن)، والسالب خسارة (مدين)."""
    return (FX, max(-gain, 0), max(gain, 0), None)


def rate_of(con, currency):
    row = con.execute('SELECT rate FROM currencies WHERE code=?', (currency,)).fetchone()
    need(row and row['rate'] > 0, 'حدد سعر صرف هذه العملة أولاً')
    return row['rate']


def to_base(amount, rate):
    return share(amount, rate, 100)


def to_fx(amount, rate):
    return share(amount, 100, rate)


def holding(con, account, currency, party_id=None, wallet=None):
    """(القيمة بالأساسية، المبلغ بالعملة) لحساب في عملة معينة. currency=None للعملة الأساسية."""
    sql = 'SELECT COALESCE(SUM(debit-credit),0), COALESCE(SUM(fx),0) FROM journal WHERE account=? AND currency IS ?'
    args = [account, currency]
    if party_id is not None:
        sql, args = sql + ' AND party_id=?', args + [party_id]
    if account == CASH:
        sql, args = sql + ' AND wallet IS ?', args + [wallet]
    return tuple(con.execute(sql, args).fetchone())


def check_wallet(con, wallet):
    if wallet is not None:
        need(con.execute('SELECT 1 FROM wallets WHERE id=?', (wallet,)).fetchone(), 'المحفظة غير موجودة')


def on_hand(con, currency=None, wallet=None):
    base, fx = holding(con, CASH, currency, wallet=wallet)
    return fx if currency else base


def cash_out_value(con, currency, amount, wallet=None):
    """قيمة النقد الخارج من الصندوق بمتوسط تكلفة العملة فيه."""
    check_wallet(con, wallet)
    need(amount <= on_hand(con, currency, wallet), 'رصيد الصندوق أو المحفظة بهذه العملة لا يكفي')
    if not currency:
        return amount
    base, fx = holding(con, CASH, currency, wallet=wallet)
    return share(base, amount, fx) if amount else 0


def settle(con, doc):
    """إذا صار رصيد صندوق أو طرف بعملة أجنبية صفراً، تُقفل قيمته المتبقية على فروق الصرف."""
    touched = con.execute('SELECT DISTINCT account,currency,party_id,wallet FROM journal WHERE doc_id=? AND currency IS NOT NULL '
                          'AND account IN (?,?,?)', (doc, CASH, CUSTOMERS, SUPPLIERS)).fetchall()
    for t in touched:
        base, fx = holding(con, t['account'], t['currency'], t['party_id'], t['wallet'])
        if fx == 0 and base:
            post(con, doc, [(t['account'], max(-base, 0), max(base, 0), t['party_id'], t['currency'], 0, t['wallet']), fx_line(-base)])


def set_currency(con, doc, currency, rate, total, paid):
    if currency:
        con.execute('UPDATE docs SET currency=?, rate=?, fx_total=?, fx_paid=? WHERE id=?', (currency, rate, total, paid, doc))


MAIN = 1  # المخزن الرئيسي


def warehouse(con, warehouse_id):
    need(con.execute('SELECT 1 FROM warehouses WHERE id=?', (warehouse_id,)).fetchone(), 'المخزن غير موجود')
    return warehouse_id


def stock_at(con, item_id, warehouse_id):
    if warehouse_id != MAIN:
        row = con.execute('SELECT qty FROM stock WHERE item_id=? AND warehouse_id=?', (item_id, warehouse_id)).fetchone()
        return row[0] if row else 0
    others = con.execute('SELECT COALESCE(SUM(qty),0) FROM stock WHERE item_id=?', (item_id,)).fetchone()[0]
    return item(con, item_id)['qty'] - others


def place(con, item_id, warehouse_id, qty):
    """يعدّل كمية المخزن الفرعي (الرئيسي يُحسب من رصيد الصنف)."""
    if warehouse_id != MAIN:
        new = stock_at(con, item_id, warehouse_id) + qty
        con.execute('INSERT INTO stock VALUES(?,?,?) ON CONFLICT(item_id,warehouse_id) DO UPDATE SET qty=excluded.qty',
                    (item_id, warehouse_id, new))


def stock_in(con, item_id, qty, value, warehouse_id=MAIN):
    con.execute('UPDATE items SET qty=qty+?, value=value+? WHERE id=?', (qty, value, item_id))
    place(con, item_id, warehouse_id, qty)


def negative_allowed(con):
    row = con.execute("SELECT value FROM settings WHERE key='negative'").fetchone()
    return bool(row and row['value'])


def stock_out(con, item_id, qty, warehouse_id=MAIN, negative=False):
    """يخصم بالمتوسط المرجح ويعيد التكلفة. ما يزيد على الرصيد (البيع بالسالب) يُقدَّر بسعر الشراء،
    ثم يُصحَّح فرق التكلفة عند وصول البضاعة."""
    it = item(con, item_id)
    have = stock_at(con, item_id, warehouse_id)
    need(negative or qty <= have, f"الكمية غير كافية من «{it['name']}»: المتوفر {have / 1000:g} {it['unit']}")
    total = it['qty']
    if total > 0 and qty <= total:
        cost = share(it['value'], qty, total)
    else:
        owned = max(total, 0)
        price = it['buy_price'] or (share(it['value'], 1000, total) if total > 0 else 0)
        cost = (max(it['value'], 0) if owned else 0) + share(price, qty - owned, 1000)
    stock_in(con, item_id, -qty, -cost, warehouse_id)
    return cost


def receive(con, item_id, qty, value, warehouse_id=MAIN):
    """إدخال بضاعة. إن كان الرصيد سالباً تُعدَّل تكلفة ما بيع قبل وصولها، ويعيد سطري القيد لذلك."""
    it = item(con, item_id)
    stock_in(con, item_id, qty, value, warehouse_id)
    if it['qty'] >= 0 or qty <= 0:
        return []
    short = -it['qty']
    covered = min(short, qty)
    diff = share(value, covered, qty) - share(max(-it['value'], 0), covered, short)
    if not diff:
        return []
    con.execute('UPDATE items SET value=value-? WHERE id=?', (diff, item_id))
    return [(COGS, max(diff, 0), max(-diff, 0), None), (STOCK, max(-diff, 0), max(diff, 0), None)]


# ---------- أسماء الأصناف ----------
def name_key(name):
    """يوحّد الهمزات والتاء المربوطة والتشكيل والمسافات حتى لا يتكرر الاسم بكتابة مختلفة."""
    text = re.sub('[\u064B-\u065F\u0670\u0640]', '', name.casefold())
    return ' '.join(text.translate(str.maketrans('أإآةى', 'اااهي')).split())


def unique_name(con, name, item_id=None):
    name = ' '.join(name.split())
    need(name, 'أدخل اسم الصنف')
    key = name_key(name)
    for other in con.execute('SELECT id, name, category, frozen FROM items').fetchall():
        if other['id'] != item_id and name_key(other['name']) == key:
            where = f" في مجموعة «{other['category']}»" if other['category'] else ''
            frozen = ' (مجمّد)' if other['frozen'] else ''
            raise Rejected(f"يوجد صنف بهذا الاسم: «{other['name']}»{where}{frozen}")
    return name


def usable(con, item_id):
    it = item(con, item_id)
    need(not it['frozen'], f"الصنف «{it['name']}» مجمّد")
    return it


def code_free(con, code, item_id):
    need(not con.execute('SELECT 1 FROM items WHERE id<>? AND (barcode=? OR pack_barcode=?)', (item_id, code, code)).fetchone()
         and not con.execute('SELECT 1 FROM barcodes WHERE item_id<>? AND code=?', (item_id, code)).fetchone(),
         f'الباركود {code} مستخدم لصنف آخر')


def set_barcodes(con, item_id, extra):
    """extra: [{code, label}] باركودات إضافية بالاسم نفسه، مثل ألوان منتج التجميل."""
    it = item(con, item_id)
    seen = {c for c in (it['barcode'], it['pack_barcode']) if c}
    rows = []
    for e in extra:
        code, label = e['code'].strip(), (e.get('label') or '').strip()
        if not code:
            continue
        need(code not in seen, f'الباركود {code} مكرر')
        seen.add(code)
        code_free(con, code, item_id)
        rows.append((code, item_id, label))
    con.execute('DELETE FROM barcodes WHERE item_id=?', (item_id,))
    con.executemany('INSERT INTO barcodes(code,item_id,label) VALUES(?,?,?)', rows)


def freeze_item(con, item_id, frozen=True):
    item(con, item_id)
    con.execute('UPDATE items SET frozen=? WHERE id=?', (int(frozen), item_id))
    return item_id


def delete_item(con, item_id):
    """يُحذف الصنف الذي لا رصيد له ولا حركة؛ وغيره يُجمَّد."""
    it = item(con, item_id)
    used = con.execute('SELECT i.name FROM recipe r JOIN items i ON i.id=r.item_id WHERE r.component_id=?', (item_id,)).fetchone()
    need(not used, f"لا يمكن الحذف: الصنف يدخل في تركيب «{used['name'] if used else ''}». يمكنك تجميده")
    recorded = (con.execute('SELECT 1 FROM lines WHERE item_id=?', (item_id,)).fetchone()
                or con.execute('SELECT 1 FROM moves WHERE item_id=?', (item_id,)).fetchone()
                or con.execute('SELECT 1 FROM stock WHERE item_id=? AND qty<>0', (item_id,)).fetchone())
    need(not recorded and not it['qty'] and not it['value'], 'لا يمكن حذف صنف له رصيد أو قيود. يمكنك تجميده')
    for table in ('recipe', 'stock', 'batches', 'barcodes', 'items'):
        con.execute(f"DELETE FROM {table} WHERE {'id' if table == 'items' else 'item_id'}=?", (item_id,))
    return item_id


def balance(con, account, party_id=None):
    sql, args = 'SELECT COALESCE(SUM(debit-credit),0) FROM journal WHERE account=?', [account]
    if party_id is not None:
        sql, args = sql + ' AND party_id=?', args + [party_id]
    return con.execute(sql, args).fetchone()[0]


# ---------- الأصناف ----------
def add_item(con, name, unit, price, category=None, buy_price=0, barcode=None, pack_size=0, pack_price=0,
             pack_barcode=None, min_qty=0, qty=0, expiry=None, warehouse_id=MAIN, user=None, extra=None):
    """qty: كمية موجودة عند إضافة الصنف، تُسجَّل بسعر الشراء مقابل رأس المال."""
    name = unique_name(con, name)
    new = con.execute("INSERT INTO items(name,unit,kind,price) VALUES(?,?,'stock',?)", (name, unit, price)).lastrowid
    set_item(con, new, price, barcode, pack_size, pack_price, pack_barcode, min_qty, category, buy_price, extra=extra)
    if qty:
        need(buy_price > 0, 'أدخل سعر الشراء حتى تُحسب قيمة الكمية')
        warehouse(con, warehouse_id)
        value = share(buy_price, qty, 1000)
        stock_in(con, new, qty, value, warehouse_id)
        doc = new_doc(con, 'stock_add', user, value, memo=name)
        post(con, doc, [(STOCK, value, 0, None), (CAPITAL, 0, value, None)])
        add_batch(con, new, expiry, qty)
    return new


def add_batch(con, item_id, expiry, qty):
    if expiry:
        try:
            date.fromisoformat(expiry)
        except ValueError:
            raise Rejected('تاريخ الانتهاء غير صحيح')
        con.execute('INSERT INTO batches(item_id,expiry,qty) VALUES(?,?,?)', (item_id, expiry, qty))


def expiring(con, days=30):
    """يفترض أن الأقدم انتهاءً يُباع أولاً، فالباقي من الدفعات الأحدث تاريخاً."""
    limit = con.execute("SELECT date('now','+3 hours',?)", (f'+{days} days',)).fetchone()[0]
    out, left = [], {}
    for b in con.execute('SELECT b.*, i.name, i.unit, i.qty AS have FROM batches b JOIN items i ON i.id=b.item_id '
                         'ORDER BY b.expiry DESC, b.id DESC').fetchall():
        remaining = left.setdefault(b['item_id'], b['have'])
        part = min(remaining, b['qty'])
        left[b['item_id']] = remaining - part
        if part > 0 and b['expiry'] <= limit:
            out.append({'item_id': b['item_id'], 'name': b['name'], 'unit': b['unit'], 'expiry': b['expiry'], 'qty': part})
    return out[::-1]


def transfer(con, user, item_id, source, target, qty):
    it = item(con, item_id)
    need(it['kind'] == 'stock' and qty > 0, 'كمية غير صحيحة')
    need(warehouse(con, source) != warehouse(con, target), 'اختر مخزنين مختلفين')
    need(qty <= stock_at(con, item_id, source), 'الكمية غير متوفرة في المخزن المحوَّل منه')
    place(con, item_id, source, -qty)
    place(con, item_id, target, qty)
    return new_doc(con, 'transfer', user, 0, memo=f"{it['name']} × {qty / 1000:g}")


def add_composite(con, name, price, components, allow_edit=True):
    """components: [{item_id, qty, extra_price}] حيث extra_price سعر كل وحدة زيادة عن المقدار الأصلي."""
    need(components, 'أضف مكوّناً واحداً على الأقل')
    need(len({c['item_id'] for c in components}) == len(components), 'المكوّن مكرر')
    name = unique_name(con, name)
    new = con.execute("INSERT INTO items(name,unit,kind,price,allow_edit) VALUES(?,'علبة','composite',?,?)",
                      (name, price, int(allow_edit))).lastrowid
    for c in components:
        need(usable(con, c['item_id'])['kind'] == 'stock', 'المكوّن يجب أن يكون صنفاً مخزنياً')
        con.execute('INSERT INTO recipe VALUES(?,?,?,?)', (new, c['item_id'], c['qty'], c.get('extra_price', 0)))
    return new


def available(con, item_id, warehouse_id=MAIN):
    """عدد العلب الممكن تركيبها من المكوّنات الحالية."""
    return max(0, min(stock_at(con, r['component_id'], warehouse_id) // r['qty'] for r in con.execute(
        'SELECT component_id, qty FROM recipe WHERE item_id=?', (item_id,)).fetchall()))


def set_item(con, item_id, price, barcode=None, pack_size=0, pack_price=0, pack_barcode=None, min_qty=0,
             category=None, buy_price=None, name=None, extra=None):
    """سعر الصنف وباركوده وكرتونه وحد التنبيه. المخزون يبقى دائماً بالوحدة الصغرى."""
    it = item(con, item_id)
    barcode, pack_barcode = (barcode or '').strip() or None, (pack_barcode or '').strip() or None
    if pack_size:
        need(it['kind'] == 'stock' and pack_size >= 2 and pack_price > 0, 'أدخل عدد الوحدات في الكرتون وسعره')
    else:
        pack_price, pack_barcode = 0, None
    codes = [x for x in (barcode, pack_barcode) if x]
    need(len(codes) == len(set(codes)), 'باركود الكرتون يجب أن يختلف عن باركود الحبة')
    for code in codes:
        code_free(con, code, item_id)
    if name is not None and name != it['name']:
        con.execute('UPDATE items SET name=? WHERE id=?', (unique_name(con, name, item_id), item_id))
    con.execute('UPDATE items SET price=?, barcode=?, pack_size=?, pack_price=?, pack_barcode=?, min_qty=? WHERE id=?',
                (price, barcode, pack_size, pack_price, pack_barcode, min_qty, item_id))
    con.execute('UPDATE items SET category=COALESCE(?,category), buy_price=COALESCE(?,buy_price) WHERE id=?',
                (None if category is None else category.strip(), buy_price, item_id))
    if extra is None:  # لم تُرسل القائمة: تبقى كما هي، مع منع تعارضها مع الباركود الجديد
        extra = [dict(r) for r in con.execute('SELECT code,label FROM barcodes WHERE item_id=?', (item_id,))]
    set_barcodes(con, item_id, extra)
    return item_id


def void_sale(con, user, doc_id, reason):
    """إلغاء فاتورة بيع بقيد عكسي. الفاتورة تبقى في السجل ولا تُحذف."""
    doc = con.execute("SELECT * FROM docs WHERE id=? AND type='sale'", (doc_id,)).fetchone()
    need(doc, 'الفاتورة غير موجودة')
    need(doc['voided_by'] is None, 'الفاتورة ملغاة سابقاً')
    lines = con.execute('SELECT * FROM lines WHERE doc_id=?', (doc_id,)).fetchall()
    need(not any(x['ret_qty'] for x in lines), 'الفاتورة عليها مرتجع؛ أكمل إرجاع الباقي بدل الإلغاء')
    paid = doc['fx_paid'] if doc['currency'] else doc['paid']
    need(paid <= on_hand(con, doc['currency'], doc['wallet_id']), 'رصيد الصندوق لا يكفي')
    adjust = []
    for x in lines:
        moves = con.execute('SELECT * FROM moves WHERE line_id=?', (x['id'],)).fetchall()
        need(moves, 'فاتورة من إصدار سابق لا يمكن إلغاؤها؛ استخدم المرتجع')
        for m in moves:
            adjust += receive(con, m['item_id'], m['qty'], m['cost'], doc['warehouse_id'] or MAIN)
    void = new_doc(con, 'void', user, doc['total'], doc['party_id'], doc['paid'], reason)
    post(con, void, [(j['account'], j['credit'], j['debit'], j['party_id'], j['currency'], -j['fx'], j['wallet'])
                     for j in con.execute('SELECT * FROM journal WHERE doc_id=?', (doc_id,)).fetchall()] + adjust)
    set_currency(con, void, doc['currency'], doc['rate'], doc['fx_total'], doc['fx_paid'])
    settle(con, void)
    con.execute('UPDATE docs SET voided_by=? WHERE id=?', (void, doc_id))
    return void


# ---------- العمليات ----------
def opening(con, user, cash=0, items=(), customers=(), suppliers=(), foreign_cash=(), wallet_cash=()):
    """items: (item_id, qty, value). customers/suppliers: (party_id, amount[, currency]). foreign_cash: (currency, amount)."""
    need(not con.execute("SELECT 1 FROM docs WHERE type='opening'").fetchone(), 'اعتُمدت الأرصدة الافتتاحية سابقاً')
    entries = [(CASH, cash, 0, None)]
    for currency, amount in foreign_cash:
        entries.append((CASH, to_base(amount, rate_of(con, currency)), 0, None, currency, amount))
    for wallet, currency, amount in wallet_cash:
        check_wallet(con, wallet)
        base = to_base(amount, rate_of(con, currency)) if currency else amount
        entries.append((CASH, base, 0, None, currency, amount, wallet))
    for item_id, qty, value in items:
        need(item(con, item_id)['kind'] == 'stock', 'لا رصيد افتتاحي للصنف المركّب')
        stock_in(con, item_id, qty, value)
        entries.append((STOCK, value, 0, None))
    for account, kind, rows, sign in ((CUSTOMERS, 'customer', customers, 1), (SUPPLIERS, 'supplier', suppliers, -1)):
        for row in rows:
            pid, amount, currency = (*row, None)[:3]
            party(con, pid, kind)
            base = to_base(amount, rate_of(con, currency)) if currency else amount
            entries.append((account, base if sign > 0 else 0, 0 if sign > 0 else base, pid, currency, sign * amount))
    net = sum(e[1] - e[2] for e in entries)
    entries.append((CAPITAL, max(-net, 0), max(net, 0), None))
    doc = new_doc(con, 'opening', user, sum(e[1] for e in entries))
    post(con, doc, entries)
    return doc


def purchase(con, user, supplier_id, rows, paid, freight=0, currency=None, wallet=None, warehouse_id=MAIN, expiry=None, note=None):
    """rows: (item_id, qty, value). expiry: {رقم السطر: تاريخ}. المبالغ بعملة الفاتورة. النقل يُوزَّع على الأصناف بحسب القيمة."""
    party(con, supplier_id, 'supplier')
    warehouse(con, warehouse_id)
    rate = rate_of(con, currency) if currency else None
    base = (lambda x: to_base(x, rate)) if currency else (lambda x: x)
    foreign_total = sum(r[2] for r in rows) + freight
    need(0 <= paid <= foreign_total, 'المبلغ المدفوع غير صحيح')
    rows = [(i, q, base(v)) for i, q, v in rows]
    freight = base(freight)
    goods = sum(r[2] for r in rows)
    total = goods + freight
    need(rows and goods > 0, 'الفاتورة فارغة')
    paid_base = total if paid == foreign_total else min(total, base(paid))
    out = cash_out_value(con, currency, paid, wallet)
    doc = new_doc(con, 'purchase', user, total, supplier_id, paid_base)
    con.execute('UPDATE docs SET warehouse_id=?, wallet_id=?, note=? WHERE id=?', (warehouse_id, wallet, (note or '').strip() or None, doc))
    set_currency(con, doc, currency, rate, foreign_total, paid)
    left, adjust = freight, []
    for n, (item_id, qty, value) in enumerate(rows):
        need(usable(con, item_id)['kind'] == 'stock', 'لا يُشترى الصنف المركّب')
        extra = left if n == len(rows) - 1 else min(left, share(freight, value, goods))
        left -= extra
        adjust += receive(con, item_id, qty, value + extra, warehouse_id)
        add_batch(con, item_id, (expiry or {}).get(n), qty)
        if qty:
            con.execute('UPDATE items SET buy_price=? WHERE id=?', (share(value, 1000, qty), item_id))
        con.execute('INSERT INTO lines(doc_id,item_id,qty,amount,cost) VALUES(?,?,?,?,?)', (doc, item_id, qty, value, value + extra))
    post(con, doc, [(STOCK, total, 0, None), (CASH, 0, out, None, currency, -paid, wallet),
                    (SUPPLIERS, 0, total - paid_base, supplier_id, currency, -(foreign_total - paid)), fx_line(paid_base - out), *adjust])
    settle(con, doc)
    return doc


def sale(con, user, rows, paid=None, customer_id=None, discount=0, client_ref=None, at=None, currency=None, rate=None,
         wallet=None, warehouse_id=MAIN, note=None):
    """rows: {item_id, qty (عدد × 1000), components: {component_id: مقدار العلبة الواحدة}}.
    السعر يحسبه الخادم. الاستثناء row['charged'] في المزامنة: سعر قُبض فعلاً دون اتصال، ويُعلَّم إن اختلف.
    client_ref يمنع تكرار الفاتورة عند إعادة الإرسال. at وقت البيع على الجهاز (UTC).
    paid و discount بعملة الفاتورة. rate يُمرَّر من المزامنة فقط: سعر الصرف الذي استُخدم دون اتصال."""
    if client_ref:
        old = con.execute("SELECT id FROM docs WHERE client_ref=? AND type='sale'", (client_ref,)).fetchone()
        if old:
            return old['id']
    need(rows, 'الفاتورة فارغة')
    if customer_id is not None:
        party(con, customer_id, 'customer')
    warehouse(con, warehouse_id)
    check_wallet(con, wallet)
    doc = new_doc(con, 'sale', user, 0, customer_id, client_ref=client_ref)
    con.execute('UPDATE docs SET warehouse_id=?, wallet_id=?, note=? WHERE id=?', (warehouse_id, wallet, (note or '').strip() or None, doc))
    negative = negative_allowed(con)
    subtotal = cost_total = 0
    differs = False
    for row in rows:
        # ما بيع دون اتصال قبل تجميد الصنف يُرحَّل كما هو
        it, qty, details = (item if row.get('charged') is not None else usable)(con, row['item_id']), row['qty'], None
        need(qty > 0, 'الكمية يجب أن تكون أكبر من صفر')
        price, moves, pack = it['price'], [], bool(row.get('pack'))
        if pack:
            need(it['pack_size'], 'هذا الصنف لا يباع بالكرتون')
            need(qty % 1000 == 0, 'الكرتون يباع بأعداد صحيحة')
            price = it['pack_price']
        if it['kind'] == 'composite':
            need(qty % 1000 == 0, 'الصنف المركّب يباع بأعداد صحيحة')
            custom = {int(k): v for k, v in (row.get('components') or {}).items()}
            recipe = con.execute('SELECT r.*, i.name FROM recipe r JOIN items i ON i.id=r.component_id WHERE item_id=?',
                                 (it['id'],)).fetchall()
            need(not custom or it['allow_edit'], 'هذه الخلطة لا تقبل التعديل')
            need(set(custom) <= {r['component_id'] for r in recipe}, 'مكوّن ليس من هذه الخلطة')
            cost, used, delta = 0, [], 0
            for r in recipe:
                per = custom.get(r['component_id'], r['qty'])
                need(per >= 0, 'مقدار غير صحيح')
                delta += (per - r['qty']) * r['extra_price']
                if per:
                    total_qty = per * qty // 1000
                    if row.get('charged') is None:
                        usable(con, r['component_id'])
                    part = stock_out(con, r['component_id'], total_qty, warehouse_id, negative)
                    cost += part
                    moves.append((r['component_id'], total_qty, part))
                    used.append({'name': r['name'], 'qty': per})
            price += (abs(delta) + 500) // 1000 * (1 if delta >= 0 else -1)
            need(price > 0 and used, 'خلطة غير صحيحة')
            details = json.dumps(used, ensure_ascii=False)
        else:
            need(not row.get('components'), 'الصنف ليس مركّباً')
            base = qty * it['pack_size'] if pack else qty
            cost, details = stock_out(con, it['id'], base, warehouse_id, negative), it['note']
            moves.append((it['id'], base, cost))
            if pack:
                details = f"كرتون × {qty // 1000} (في الكرتون {it['pack_size']})"
            variant = (row.get('variant') or '').strip()
            if variant:
                details = f'{variant} — {details}' if pack else variant
        if row.get('charged') is not None:
            differs = differs or row['charged'] != price
            price = row['charged']
        amount = share(price, qty, 1000)
        subtotal += amount
        cost_total += cost
        line = con.execute('INSERT INTO lines(doc_id,item_id,qty,amount,cost,details) VALUES(?,?,?,?,?,?)',
                           (doc, it['id'], qty * it['pack_size'] if pack else qty, amount, cost, details)).lastrowid
        con.executemany('INSERT INTO moves VALUES(?,?,?,?)', [(line, *m) for m in moves])
    stale = False
    if currency:
        current = rate_of(con, currency)
        stale = rate is not None and rate != current
        rate = rate or current
        discount = to_base(discount, rate)
    need(0 <= discount < subtotal, 'الخصم غير صحيح')
    total = subtotal - discount
    foreign_total = to_fx(total, rate) if currency else total
    paid = foreign_total if paid is None else paid
    need(0 <= paid <= foreign_total, 'المبلغ المدفوع غير صحيح')
    need(paid == foreign_total or customer_id is not None, 'البيع الآجل يتطلب اختيار العميل')
    paid_base = total if paid == foreign_total else min(total, to_base(paid, rate) if currency else paid)
    if paid < foreign_total:
        limit = party(con, customer_id, 'customer')['credit_limit']
        need(not limit or balance(con, CUSTOMERS, customer_id) + total - paid_base <= limit,
             f'يتجاوز سقف الدين للعميل ({limit / 100:,.0f})')
    notes = []
    if differs:
        notes.append('سعر البيع دون اتصال يختلف عن السعر الحالي')
    if stale:
        notes.append('سعر الصرف دون اتصال يختلف عن السعر الحالي')
    con.execute('UPDATE docs SET total=?, paid=?, memo=? WHERE id=?', (total, paid_base, '، '.join(notes) or None, doc))
    set_currency(con, doc, currency, rate, foreign_total, paid)
    if at:
        con.execute("UPDATE docs SET created=MIN(datetime(?,'+3 hours'), datetime('now','+3 hours')) WHERE id=?", (at, doc))
    post(con, doc, [(CASH, paid_base, 0, None, currency, paid, wallet),
                    (CUSTOMERS, total - paid_base, 0, customer_id, currency, foreign_total - paid),
                    (DISCOUNT, discount, 0, None), (SALES, 0, subtotal, None), (COGS, cost_total, 0, None), (STOCK, 0, cost_total, None)])
    return doc


def sync_sale(con, user, sale_data):
    """فاتورة بيعت دون اتصال. إن تعذر ترحيلها (نقص مخزون مثلاً) تُحفظ معلّقة للمدير ولا تضيع.
    تُستدعى خارج transaction() لأنها تدير معاملتيها."""
    ref = sale_data['client_ref']
    try:
        with db.transaction(con):
            doc = sale(con, user, **sale_data)
            con.execute('DELETE FROM held WHERE client_ref=?', (ref,))
        return {'status': 'saved', 'id': doc}
    except Rejected as exc:
        with db.transaction(con):
            con.execute('INSERT INTO held(client_ref,user_id,payload,reason) VALUES(?,?,?,?) '
                        'ON CONFLICT(client_ref) DO UPDATE SET reason=excluded.reason',
                        (ref, user, json.dumps(sale_data), str(exc)))
        return {'status': 'held', 'reason': str(exc)}


def drawer(con, original, own):
    """المبلغ النقدي يخرج من صندوق من ينفذ العملية؛ وما دُفع بمحفظة يعود إليها."""
    if own is None:
        return original
    cash = original is None or con.execute('SELECT 1 FROM wallets WHERE id=? AND user_id IS NOT NULL', (original,)).fetchone()
    return own if cash else original


def sale_return(con, user, line_id, qty, resellable=True, refund='cash', new_price=None, box=None):
    line = con.execute("""SELECT l.*, d.party_id, d.total AS doc_total, d.currency, d.rate, d.fx_total,
        d.warehouse_id, d.wallet_id,
        (SELECT SUM(amount) FROM lines x WHERE x.doc_id=d.id) AS subtotal
        FROM lines l JOIN docs d ON d.id=l.doc_id WHERE l.id=? AND d.type='sale'""", (line_id,)).fetchone()
    need(line, 'سطر الفاتورة غير موجود')
    need(not con.execute('SELECT 1 FROM docs d JOIN lines x ON x.doc_id=d.id WHERE x.id=? AND d.voided_by IS NOT NULL',
                         (line_id,)).fetchone(), 'الفاتورة ملغاة')
    left = line['qty'] - line['ret_qty']
    need(0 < qty <= left, 'كمية المرتجع أكبر من المباع')
    need(refund in ('cash', 'account'), 'طريقة رد غير معروفة')
    it = item(con, line['item_id'])
    need(it['kind'] != 'composite' or qty % 1000 == 0, 'المرتجع بعدد صحيح')
    net_line = share(line['amount'], line['doc_total'], line['subtotal'])  # بعد الخصم
    if qty == left:
        value, cost = net_line - line['ret_amount'], line['cost'] - line['ret_cost']
    else:
        value = min(share(net_line, qty, line['qty']), net_line - line['ret_amount'])
        cost = min(share(line['cost'], qty, line['qty']), line['cost'] - line['ret_cost'])
    currency = line['currency']
    foreign = share(line['fx_total'], value, line['doc_total']) if currency else value
    if refund == 'cash':
        wallet = drawer(con, line['wallet_id'], box)
        out = cash_out_value(con, currency, foreign, wallet)
    else:
        need(line['party_id'] is not None, 'الفاتورة بدون عميل؛ رد القيمة نقداً')
    doc = new_doc(con, 'sale_return', user, value, line['party_id'], value if refund == 'cash' else 0)
    target = it['id']
    if resellable and it['kind'] == 'composite':
        note = ' · '.join(f"{u['name']} {u['qty'] / 1000:g}" for u in json.loads(line['details']))
        price = new_price if new_price is not None else share(line['amount'], 1000, line['qty'])
        need(price > 0, 'سعر البيع غير صحيح')
        target = con.execute("INSERT INTO items(name,unit,kind,price,note) VALUES(?,'علبة','stock',?,?)",
                             (f"{it['name']} (مرتجع {doc})", price, note)).lastrowid
    adjust = receive(con, target, qty, cost, line['warehouse_id'] or MAIN) if resellable else []
    con.execute('UPDATE lines SET ret_qty=ret_qty+?, ret_amount=ret_amount+?, ret_cost=ret_cost+? WHERE id=?',
                (qty, value, cost, line_id))
    con.execute('INSERT INTO lines(doc_id,item_id,qty,amount,cost) VALUES(?,?,?,?,?)', (doc, target, qty, value, cost))
    set_currency(con, doc, currency, line['rate'], foreign, foreign if refund == 'cash' else 0)
    if refund == 'cash':
        money = [(CASH, 0, out, None, currency, -foreign, wallet), fx_line(value - out)]
    else:
        money = [(CUSTOMERS, 0, value, line['party_id'], currency, -foreign)]
    post(con, doc, [(RETURNS, value, 0, None), *money, (STOCK if resellable else DAMAGE, cost, 0, None), (COGS, 0, cost, None), *adjust])
    settle(con, doc)
    return doc


def voucher(con, user, type_, amount, party_id=None, memo=None, currency=None, wallet=None):
    """receipt: قبض من عميل، payment: صرف لمورد، expense: مصروف، drawing: مسحوبات المالك. amount بعملة السند."""
    need(amount > 0, 'المبلغ غير صحيح')
    need(type_ in ('receipt', 'payment', 'expense', 'drawing'), 'نوع سند غير معروف')
    rate = rate_of(con, currency) if currency else None
    check_wallet(con, wallet)
    if type_ in ('receipt', 'payment'):
        kind, account, sign = ('customer', CUSTOMERS, 1) if type_ == 'receipt' else ('supplier', SUPPLIERS, -1)
        party(con, party_id, kind)
        debt = amount
        if currency:  # يُقفل الدين بقيمته المسجلة، والزيادة (دفعة مقدمة) بسعر اليوم
            base, fx = holding(con, account, currency, party_id)
            base, fx = sign * base, sign * fx
            used = min(amount, max(fx, 0))
            debt = (share(base, used, fx) if used else 0) + to_base(amount - used, rate)
        if type_ == 'receipt':
            value = to_base(amount, rate) if currency else amount
            entries = [(CASH, value, 0, None, currency, amount, wallet), (CUSTOMERS, 0, debt, party_id, currency, -amount), fx_line(value - debt)]
        else:
            value = cash_out_value(con, currency, amount, wallet)
            entries = [(SUPPLIERS, debt, 0, party_id, currency, amount), (CASH, 0, value, None, currency, -amount, wallet), fx_line(debt - value)]
    else:
        party_id = None
        value = cash_out_value(con, currency, amount, wallet)
        entries = [(EXPENSES if type_ == 'expense' else DRAWINGS, value, 0, None), (CASH, 0, value, None, currency, -amount, wallet)]
    doc = new_doc(con, type_, user, value, party_id, value, memo)
    set_currency(con, doc, currency, rate, amount, amount)
    con.execute('UPDATE docs SET wallet_id=? WHERE id=?', (wallet, doc))
    post(con, doc, entries)
    settle(con, doc)
    return doc


def exchange(con, user, source, amount, target, received, memo=None, source_wallet=None, target_wallet=None):
    """مصارفة أو تحويل بين الصندوق والمحافظ. source/target: None للعملة الأساسية."""
    need((source, source_wallet) != (target, target_wallet), 'اختر صندوقين أو عملتين مختلفتين')
    need(source != target or amount == received, 'التحويل بنفس العملة يكون بنفس المبلغ؛ سجّل العمولة مصروفاً')
    check_wallet(con, target_wallet)
    need(amount > 0 and received > 0, 'المبلغ غير صحيح')
    for code in (source, target):
        if code:
            rate_of(con, code)
    out = cash_out_value(con, source, amount, source_wallet)
    value = out if target else received
    doc = new_doc(con, 'exchange', user, value, memo=memo)
    post(con, doc, [(CASH, value, 0, None, target, received, target_wallet), (CASH, 0, out, None, source, -amount, source_wallet),
                    fx_line(value - out)])
    settle(con, doc)
    return doc


def purchase_return(con, user, line_id, qty, refund='account', box=None):
    line = con.execute("SELECT l.*, d.party_id, d.currency, d.rate, d.warehouse_id, d.wallet_id FROM lines l JOIN docs d ON d.id=l.doc_id WHERE l.id=? AND d.type='purchase'",
                       (line_id,)).fetchone()
    need(line, 'سطر الفاتورة غير موجود')
    left = line['qty'] - line['ret_qty']
    need(0 < qty <= left, 'كمية المرتجع أكبر من المشترى')
    need(refund in ('cash', 'account'), 'طريقة رد غير معروفة')
    value = line['amount'] - line['ret_amount'] if qty == left else share(line['amount'], qty, line['qty'])
    cost = stock_out(con, line['item_id'], qty, line['warehouse_id'] or MAIN)
    doc = new_doc(con, 'purchase_return', user, value, line['party_id'], value if refund == 'cash' else 0)
    currency = line['currency']
    foreign = to_fx(value, line['rate']) if currency else value
    set_currency(con, doc, currency, line['rate'], foreign, foreign if refund == 'cash' else 0)
    con.execute('UPDATE lines SET ret_qty=ret_qty+?, ret_amount=ret_amount+? WHERE id=?', (qty, value, line_id))
    con.execute('INSERT INTO lines(doc_id,item_id,qty,amount,cost) VALUES(?,?,?,?,?)', (doc, line['item_id'], qty, value, cost))
    if refund == 'cash':
        money = (CASH, value, 0, None, currency, foreign, drawer(con, line['wallet_id'], box))
    else:
        money = (SUPPLIERS, value, 0, line['party_id'], currency, foreign)
    diff = cost - value  # فرق المتوسط أو النقل غير المسترد
    post(con, doc, [money, (STOCK, 0, cost, None), (DAMAGE, max(diff, 0), 0, None), (OTHER_INCOME, 0, max(-diff, 0), None)])
    settle(con, doc)
    return doc


def stocktake(con, user, counts, warehouse_id=MAIN):
    """counts: (item_id, الكمية الفعلية)."""
    need(counts and len({c[0] for c in counts}) == len(counts), 'أدخل الأصناف دون تكرار')
    warehouse(con, warehouse_id)
    doc = new_doc(con, 'stocktake', user, 0)
    entries = []
    for item_id, actual in counts:
        it = item(con, item_id)
        need(it['kind'] == 'stock' and actual >= 0, 'كمية غير صحيحة')
        diff = actual - stock_at(con, item_id, warehouse_id)
        if diff < 0:
            cost = stock_out(con, item_id, -diff, warehouse_id)
            entries += [(DAMAGE, cost, 0, None), (STOCK, 0, cost, None)]
        elif diff > 0:
            value = share(it['value'], diff, it['qty']) if it['qty'] > 0 else share(it['buy_price'], diff, 1000)
            entries += receive(con, item_id, diff, value, warehouse_id)
            entries += [(STOCK, value, 0, None), (OTHER_INCOME, 0, value, None)]
    post(con, doc, entries)
    return doc


def cash_count(con, user, counted, currency=None, wallet=None):
    need(counted >= 0, 'المبلغ غير صحيح')
    rate = rate_of(con, currency) if currency else None
    check_wallet(con, wallet)
    diff = counted - on_hand(con, currency, wallet)
    doc = new_doc(con, 'cash_count', user, 0)
    set_currency(con, doc, currency, rate, counted, counted)
    if diff < 0:
        value = cash_out_value(con, currency, -diff, wallet)
        post(con, doc, [(DAMAGE, value, 0, None), (CASH, 0, value, None, currency, diff, wallet)])
    else:
        value = to_base(diff, rate) if currency else diff
        post(con, doc, [(CASH, value, 0, None, currency, diff, wallet), (OTHER_INCOME, 0, value, None)])
    settle(con, doc)
    return doc


def manual_entry(con, user, rows, memo):
    """rows: (حساب، مدين، دائن)."""
    need(len(rows) >= 2, 'القيد يحتاج سطرين على الأقل')
    for account, debit, credit in rows:
        need(con.execute('SELECT 1 FROM accounts WHERE code=?', (account,)).fetchone(), 'حساب غير موجود')
        need(account not in CONTROLLED, 'العملاء والموردون والمخزون تُعدَّل من شاشاتها')
        need((debit > 0) != (credit > 0), 'كل سطر إما مدين أو دائن')
    total = sum(r[1] for r in rows)
    need(total == sum(r[2] for r in rows), 'القيد غير متوازن')
    need(sum(r[1] - r[2] for r in rows if r[0] == CASH) + on_hand(con) >= 0, 'رصيد الصندوق لا يكفي')
    doc = new_doc(con, 'manual', user, total, memo=memo)
    post(con, doc, [(a, d, c, None) for a, d, c in rows])
    return doc


def ledger(con, account, party_id=None, currency=None):
    """currency: None كل الحركات بالأساسية، 'base' حركات العملة الأساسية، أو رمز عملة بمبالغها."""
    sql = ('SELECT d.id, d.type, d.created, j.debit, j.credit, j.fx FROM journal j JOIN docs d ON d.id=j.doc_id '
           'WHERE j.account=?')
    args = [account]
    if party_id is not None:
        sql, args = sql + ' AND j.party_id=?', args + [party_id]
    if currency == 'base':
        sql += ' AND j.currency IS NULL'
    elif currency:
        sql, args = sql + ' AND j.currency=? AND j.fx<>0', args + [currency]
    running, out = 0, []
    for r in con.execute(sql + ' ORDER BY j.id', args):
        row = {'id': r['id'], 'type': r['type'], 'created': r['created'], 'debit': r['debit'], 'credit': r['credit']}
        if currency and currency != 'base':
            row['debit'], row['credit'] = max(r['fx'], 0), max(-r['fx'], 0)
        running += row['debit'] - row['credit']
        out.append({**row, 'balance': running})
    return out


# ---------- التقارير ----------
def trial_balance(con, start=None, end=None):
    rows = con.execute("""SELECT a.code, a.name, a.kind, COALESCE(SUM(t.debit-t.credit),0) AS net FROM accounts a
        LEFT JOIN (SELECT j.account, j.debit, j.credit FROM journal j JOIN docs d ON d.id=j.doc_id
            WHERE date(d.created) >= COALESCE(?, '0000') AND date(d.created) <= COALESCE(?, '9999')) t ON t.account=a.code
        GROUP BY a.code ORDER BY a.code""", (start, end)).fetchall()
    return [{'code': r['code'], 'name': r['name'], 'kind': r['kind'],
             'debit': max(r['net'], 0), 'credit': max(-r['net'], 0)} for r in rows]


def statements(con, start=None, end=None):
    """قائمة الدخل للفترة، والمركز المالي حتى تاريخ النهاية."""
    period, to_date = trial_balance(con, start, end), trial_balance(con, None, end)

    def total(tb, kind, sign):
        return sum((r['debit'] - r['credit']) * sign for r in tb if r['kind'] == kind)

    revenue, expenses = total(period, 'revenue', -1), total(period, 'expense', 1)
    retained = total(to_date, 'revenue', -1) - total(to_date, 'expense', 1)
    return {'revenue': revenue, 'expenses': expenses, 'net_profit': revenue - expenses,
            'assets': total(to_date, 'asset', 1), 'liabilities': total(to_date, 'liability', -1),
            'equity': total(to_date, 'equity', -1) + retained}


def capital(con):
    """رأس المال الحالي: ما لدى المحل ناقص ما عليه."""
    def total(account):
        return balance(con, account)

    cash = con.execute('SELECT COALESCE(SUM(debit-credit),0) FROM journal WHERE account=? AND wallet IS NULL', (CASH,)).fetchone()[0]
    boxes = con.execute('SELECT COALESCE(SUM(j.debit-j.credit),0) FROM journal j JOIN wallets w ON w.id=j.wallet WHERE j.account=? AND w.user_id IS NOT NULL', (CASH,)).fetchone()[0]
    wallets = total(CASH) - cash - boxes
    stock, customers, suppliers = total(STOCK), total(CUSTOMERS), -total(SUPPLIERS)
    assets = cash + boxes + wallets + stock + customers
    s = statements(con)
    return {'cash': cash, 'boxes': boxes, 'wallets': wallets, 'stock': stock, 'customers': customers, 'assets': assets,
            'suppliers': suppliers, 'net': assets - suppliers, 'invested': -total(CAPITAL), 'drawings': total(DRAWINGS),
            'profit': s['net_profit']}


def report(con, start, end):
    """تقرير الفترة (شاملاً اليومين)."""
    period = (start, end)
    docs = [dict(r) for r in con.execute(
        'SELECT d.id,d.type,d.total,d.paid,d.memo,d.created,d.voided_by,d.currency,d.fx_total,p.name AS party,w.name AS wallet,u.name AS user '
        'FROM docs d LEFT JOIN users u ON u.id=d.user_id LEFT JOIN parties p ON p.id=d.party_id LEFT JOIN wallets w ON w.id=d.wallet_id '
        'WHERE date(d.created) BETWEEN ? AND ? ORDER BY d.id', period)]
    items = {}
    for r in con.execute(
            "SELECT i.name, i.unit, l.qty, l.ret_qty, l.amount, l.ret_amount, l.cost, l.ret_cost, d.total, "
            "(SELECT SUM(amount) FROM lines x WHERE x.doc_id=d.id) AS subtotal "
            "FROM lines l JOIN docs d ON d.id=l.doc_id JOIN items i ON i.id=l.item_id "
            "WHERE d.type='sale' AND d.voided_by IS NULL AND date(d.created) BETWEEN ? AND ?", period):
        row = items.setdefault(r['name'], {'name': r['name'], 'unit': r['unit'], 'qty': 0, 'sales': 0, 'cost': 0})
        row['qty'] += r['qty'] - r['ret_qty']
        row['sales'] += share(r['amount'], r['total'], r['subtotal']) - r['ret_amount']  # بعد الخصم والمرتجع
        row['cost'] += r['cost'] - r['ret_cost']
    for row in items.values():
        row['profit'] = row['sales'] - row['cost']
    stock = [dict(r) for r in con.execute("SELECT name, unit, qty, value, price FROM items WHERE kind='stock' ORDER BY name")]
    debts = [dict(r) for r in con.execute(
        'SELECT p.name, p.kind, p.phone, SUM(CASE WHEN p.kind=\'customer\' THEN j.debit-j.credit ELSE j.credit-j.debit END) AS amount '
        'FROM journal j JOIN parties p ON p.id=j.party_id WHERE j.account IN (?,?) GROUP BY p.id HAVING amount<>0 ORDER BY amount DESC',
        (CUSTOMERS, SUPPLIERS))]
    totals = statements(con, start, end)
    return {'docs': docs, 'items': sorted(items.values(), key=lambda r: -r['profit']), 'stock': stock, 'debts': debts,
            'revenue': totals['revenue'], 'expenses': totals['expenses'], 'net_profit': totals['net_profit']}
