"""منطق العمل: المخزون، الصنف المركّب، القيود، التقارير. كل دالة كتابة تُستدعى داخل transaction()."""
import json

CASH, CUSTOMERS, STOCK, SUPPLIERS, CAPITAL, DRAWINGS = '11', '12', '13', '21', '31', '32'
SALES, RETURNS, DISCOUNT, COGS, EXPENSES, DAMAGE = '41', '42', '43', '51', '52', '53'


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
    """entries: (حساب، مدين، دائن، طرف). القيد غير المتوازن خطأ برمجي ويُلغي العملية كلها."""
    entries = [e for e in entries if e[1] or e[2]]
    if sum(e[1] for e in entries) != sum(e[2] for e in entries):
        raise AssertionError('قيد غير متوازن')
    con.executemany('INSERT INTO journal(doc_id,account,debit,credit,party_id) VALUES(?,?,?,?,?)',
                    [(doc, a, d, c, p) for a, d, c, p in entries])


def stock_in(con, item_id, qty, value):
    con.execute('UPDATE items SET qty=qty+?, value=value+? WHERE id=?', (qty, value, item_id))


def stock_out(con, item_id, qty):
    """يخصم بالمتوسط المرجح ويعيد التكلفة."""
    it = item(con, item_id)
    need(qty <= it['qty'], f"الكمية غير كافية من «{it['name']}»: المتوفر {it['qty'] / 1000:g} {it['unit']}")
    cost = share(it['value'], qty, it['qty'])
    stock_in(con, item_id, -qty, -cost)
    return cost


def balance(con, account, party_id=None):
    sql, args = 'SELECT COALESCE(SUM(debit-credit),0) FROM journal WHERE account=?', [account]
    if party_id is not None:
        sql, args = sql + ' AND party_id=?', args + [party_id]
    return con.execute(sql, args).fetchone()[0]


# ---------- الأصناف ----------
def add_item(con, name, unit, price):
    return con.execute("INSERT INTO items(name,unit,kind,price) VALUES(?,?,'stock',?)", (name, unit, price)).lastrowid


def add_composite(con, name, price, components, allow_edit=True):
    """components: [{item_id, qty, extra_price}] حيث extra_price سعر كل وحدة زيادة عن المقدار الأصلي."""
    need(components, 'أضف مكوّناً واحداً على الأقل')
    need(len({c['item_id'] for c in components}) == len(components), 'المكوّن مكرر')
    new = con.execute("INSERT INTO items(name,unit,kind,price,allow_edit) VALUES(?,'علبة','composite',?,?)",
                      (name, price, int(allow_edit))).lastrowid
    for c in components:
        need(item(con, c['item_id'])['kind'] == 'stock', 'المكوّن يجب أن يكون صنفاً مخزنياً')
        con.execute('INSERT INTO recipe VALUES(?,?,?,?)', (new, c['item_id'], c['qty'], c.get('extra_price', 0)))
    return new


def available(con, item_id):
    """عدد العلب الممكن تركيبها من المكوّنات الحالية."""
    return min(r[0] for r in con.execute(
        'SELECT i.qty / r.qty FROM recipe r JOIN items i ON i.id=r.component_id WHERE r.item_id=?', (item_id,)))


# ---------- العمليات ----------
def opening(con, user, cash=0, items=(), customers=(), suppliers=()):
    """items: (item_id, qty, value). customers/suppliers: (party_id, amount)."""
    entries = [(CASH, cash, 0, None)]
    for item_id, qty, value in items:
        need(item(con, item_id)['kind'] == 'stock', 'لا رصيد افتتاحي للصنف المركّب')
        stock_in(con, item_id, qty, value)
        entries.append((STOCK, value, 0, None))
    for pid, amount in customers:
        party(con, pid, 'customer')
        entries.append((CUSTOMERS, amount, 0, pid))
    for pid, amount in suppliers:
        party(con, pid, 'supplier')
        entries.append((SUPPLIERS, 0, amount, pid))
    net = sum(e[1] - e[2] for e in entries)
    entries.append((CAPITAL, max(-net, 0), max(net, 0), None))
    doc = new_doc(con, 'opening', user, sum(e[1] for e in entries))
    post(con, doc, entries)
    return doc


def purchase(con, user, supplier_id, rows, paid, freight=0):
    """rows: (item_id, qty, value). النقل يُوزَّع على الأصناف بحسب القيمة."""
    party(con, supplier_id, 'supplier')
    goods = sum(r[2] for r in rows)
    total = goods + freight
    need(rows and goods > 0, 'الفاتورة فارغة')
    need(0 <= paid <= total, 'المبلغ المدفوع غير صحيح')
    need(paid <= balance(con, CASH), 'رصيد الصندوق لا يكفي')
    doc = new_doc(con, 'purchase', user, total, supplier_id, paid)
    left = freight
    for n, (item_id, qty, value) in enumerate(rows):
        need(item(con, item_id)['kind'] == 'stock', 'لا يُشترى الصنف المركّب')
        extra = left if n == len(rows) - 1 else min(left, share(freight, value, goods))
        left -= extra
        stock_in(con, item_id, qty, value + extra)
        con.execute('INSERT INTO lines(doc_id,item_id,qty,amount,cost) VALUES(?,?,?,?,?)', (doc, item_id, qty, value, value + extra))
    post(con, doc, [(STOCK, total, 0, None), (CASH, 0, paid, None), (SUPPLIERS, 0, total - paid, supplier_id)])
    return doc


def sale(con, user, rows, paid=None, customer_id=None, discount=0, client_ref=None):
    """rows: {item_id, qty (عدد × 1000), components: {component_id: مقدار العلبة الواحدة}}.
    السعر يحسبه الخادم دائماً ولا يُقبل من الجهاز. client_ref يمنع تكرار الفاتورة عند إعادة الإرسال."""
    if client_ref:
        old = con.execute("SELECT id FROM docs WHERE client_ref=? AND type='sale'", (client_ref,)).fetchone()
        if old:
            return old['id']
    need(rows, 'الفاتورة فارغة')
    if customer_id is not None:
        party(con, customer_id, 'customer')
    doc = new_doc(con, 'sale', user, 0, customer_id, client_ref=client_ref)
    subtotal = cost_total = 0
    for row in rows:
        it, qty, details = item(con, row['item_id']), row['qty'], None
        need(qty > 0, 'الكمية يجب أن تكون أكبر من صفر')
        price = it['price']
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
                    cost += stock_out(con, r['component_id'], total_qty)
                    used.append({'name': r['name'], 'qty': per})
            price += (abs(delta) + 500) // 1000 * (1 if delta >= 0 else -1)
            need(price > 0 and used, 'خلطة غير صحيحة')
            details = json.dumps(used, ensure_ascii=False)
        else:
            need(not row.get('components'), 'الصنف ليس مركّباً')
            cost, details = stock_out(con, it['id'], qty), it['note']
        amount = share(price, qty, 1000)
        subtotal += amount
        cost_total += cost
        con.execute('INSERT INTO lines(doc_id,item_id,qty,amount,cost,details) VALUES(?,?,?,?,?,?)',
                    (doc, it['id'], qty, amount, cost, details))
    need(0 <= discount < subtotal, 'الخصم غير صحيح')
    total = subtotal - discount
    paid = total if paid is None else paid
    need(0 <= paid <= total, 'المبلغ المدفوع غير صحيح')
    need(paid == total or customer_id is not None, 'البيع الآجل يتطلب اختيار العميل')
    con.execute('UPDATE docs SET total=?, paid=? WHERE id=?', (total, paid, doc))
    post(con, doc, [(CASH, paid, 0, None), (CUSTOMERS, total - paid, 0, customer_id), (DISCOUNT, discount, 0, None),
                    (SALES, 0, subtotal, None), (COGS, cost_total, 0, None), (STOCK, 0, cost_total, None)])
    return doc


def sale_return(con, user, line_id, qty, resellable=True, refund='cash', new_price=None):
    line = con.execute("""SELECT l.*, d.party_id, d.total AS doc_total,
        (SELECT SUM(amount) FROM lines x WHERE x.doc_id=d.id) AS subtotal
        FROM lines l JOIN docs d ON d.id=l.doc_id WHERE l.id=? AND d.type='sale'""", (line_id,)).fetchone()
    need(line, 'سطر الفاتورة غير موجود')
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
    if refund == 'cash':
        need(value <= balance(con, CASH), 'رصيد الصندوق لا يكفي')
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
    if resellable:
        stock_in(con, target, qty, cost)
    con.execute('UPDATE lines SET ret_qty=ret_qty+?, ret_amount=ret_amount+?, ret_cost=ret_cost+? WHERE id=?',
                (qty, value, cost, line_id))
    con.execute('INSERT INTO lines(doc_id,item_id,qty,amount,cost) VALUES(?,?,?,?,?)', (doc, target, qty, value, cost))
    money = (CASH, 0, value, None) if refund == 'cash' else (CUSTOMERS, 0, value, line['party_id'])
    post(con, doc, [(RETURNS, value, 0, None), money, (STOCK if resellable else DAMAGE, cost, 0, None), (COGS, 0, cost, None)])
    return doc


def voucher(con, user, type_, amount, party_id=None, memo=None):
    """receipt: قبض من عميل، payment: صرف لمورد، expense: مصروف، drawing: مسحوبات المالك."""
    need(amount > 0, 'المبلغ غير صحيح')
    need(type_ in ('receipt', 'payment', 'expense', 'drawing'), 'نوع سند غير معروف')
    if type_ == 'receipt':
        party(con, party_id, 'customer')
        entries = [(CASH, amount, 0, None), (CUSTOMERS, 0, amount, party_id)]
    else:
        need(amount <= balance(con, CASH), 'رصيد الصندوق لا يكفي')
        if type_ == 'payment':
            party(con, party_id, 'supplier')
            entries = [(SUPPLIERS, amount, 0, party_id), (CASH, 0, amount, None)]
        else:
            party_id = None
            entries = [(EXPENSES if type_ == 'expense' else DRAWINGS, amount, 0, None), (CASH, 0, amount, None)]
    doc = new_doc(con, type_, user, amount, party_id, amount, memo)
    post(con, doc, entries)
    return doc


# ---------- التقارير ----------
def trial_balance(con):
    rows = con.execute("""SELECT a.code, a.name, a.kind, COALESCE(SUM(j.debit-j.credit),0) AS net
        FROM accounts a LEFT JOIN journal j ON j.account=a.code GROUP BY a.code ORDER BY a.code""").fetchall()
    return [{'code': r['code'], 'name': r['name'], 'kind': r['kind'],
             'debit': max(r['net'], 0), 'credit': max(-r['net'], 0)} for r in rows]


def statements(con):
    tb = trial_balance(con)

    def total(kind, sign):
        return sum((r['debit'] - r['credit']) * sign for r in tb if r['kind'] == kind)

    profit = total('revenue', -1) - total('expense', 1)
    return {'revenue': total('revenue', -1), 'expenses': total('expense', 1), 'net_profit': profit,
            'assets': total('asset', 1), 'liabilities': total('liability', -1), 'equity': total('equity', -1) + profit}
