import random

import pytest
from fastapi.testclient import TestClient

from app import core, db
from app.api import create_app, create_user


@pytest.fixture
def shop(tmp_path):
    path = str(tmp_path / 't.db')
    client = TestClient(create_app(path))
    con = db.connect(path)
    with db.transaction(con):
        create_user(con, 'boss', '123456', 'manager')
        create_user(con, 'cash', '1111', 'cashier')

    def login(name, pin):
        r = client.post('/api/login', json={'name': name, 'pin': pin})
        return {'Authorization': 'Bearer ' + r.json()['token']}

    boss = login('boss', '123456')

    def post(url, body, who=boss, status=200):
        r = client.post('/api/' + url, json=body, headers=who)
        assert r.status_code == status, r.text
        return r.json()

    oil = post('items', {'name': 'زيت', 'unit': 'جرام', 'price': 3000})['id']
    alc = post('items', {'name': 'كحول', 'unit': 'مل', 'price': 300})['id']
    box = post('items', {'name': 'علبة', 'unit': 'حبة', 'price': 15000})['id']
    cust = post('parties', {'kind': 'customer', 'name': 'عميل 1'})['id']
    supp = post('parties', {'kind': 'supplier', 'name': 'مورد 1'})['id']
    post('opening', {'cash': 1_000_000, 'items': [
        {'item_id': oil, 'qty': 600_000, 'value': 1_200_000}, {'item_id': alc, 'qty': 2_000_000, 'value': 400_000},
        {'item_id': box, 'qty': 25_000, 'value': 250_000}]})
    perfume = post('composites', {'name': 'عطر خلطة', 'price': 80000, 'components': [
        {'item_id': oil, 'qty': 15000, 'extra_price': 4000}, {'item_id': alc, 'qty': 35000},
        {'item_id': box, 'qty': 1000}]})['id']
    return type('Shop', (), dict(client=client, con=con, post=staticmethod(post), boss=boss,
                                 cashier=login('cash', '1111'), oil=oil, alc=alc, box=box, perfume=perfume,
                                 cust=cust, supp=supp))


def qty(shop, item_id):
    return core.item(shop.con, item_id)['qty']


def check(shop):
    """قواعد يجب أن تبقى صحيحة دائماً."""
    tb = core.trial_balance(shop.con)
    assert sum(r['debit'] for r in tb) == sum(r['credit'] for r in tb)
    s = core.statements(shop.con)
    assert s['assets'] == s['liabilities'] + s['equity']
    assert core.balance(shop.con, core.STOCK) == shop.con.execute('SELECT SUM(value) FROM items').fetchone()[0]


def line(shop, doc):
    return shop.client.get(f'/api/docs/{doc}', headers=shop.boss).json()['lines'][0]


def test_composite_sale_deducts_components(shop):
    doc = shop.post('sales', {'rows': [{'item_id': shop.perfume, 'qty': 2000}]}, who=shop.cashier)['id']
    assert (qty(shop, shop.oil), qty(shop, shop.alc), qty(shop, shop.box)) == (570_000, 1_930_000, 23_000)
    assert line(shop, doc)['amount'] == 160_000
    assert core.balance(shop.con, core.COGS) == 94_000  # 470 للعلبة
    check(shop)


def test_custom_blend_changes_price_and_stock(shop):
    doc = shop.post('sales', {'rows': [{'item_id': shop.perfume, 'qty': 1000,
                                        'components': {shop.oil: 20000, shop.alc: 30000}}]})['id']
    assert line(shop, doc)['amount'] == 100_000  # 800 + 5 جم × 40
    assert (qty(shop, shop.oil), qty(shop, shop.alc)) == (580_000, 1_970_000)
    check(shop)


def test_shortage_rolls_everything_back(shop):
    shop.post('sales', {'rows': [{'item_id': shop.perfume, 'qty': 26_000}]}, status=400)  # العلب 25 فقط
    assert (qty(shop, shop.oil), qty(shop, shop.box)) == (600_000, 25_000)
    assert shop.con.execute("SELECT COUNT(*) FROM docs WHERE type='sale'").fetchone()[0] == 0
    check(shop)


def test_credit_needs_customer_and_receipt(shop):
    rows = [{'item_id': shop.perfume, 'qty': 1000}]
    shop.post('sales', {'rows': rows, 'paid': 0}, status=400)
    shop.post('sales', {'rows': rows, 'paid': 30_000, 'customer_id': shop.cust})
    shop.post('vouchers', {'type': 'receipt', 'amount': 20_000, 'party_id': shop.cust}, who=shop.cashier)
    assert core.balance(shop.con, core.CUSTOMERS, shop.cust) == 30_000
    check(shop)


def test_returned_blend_is_resold_as_ready_item(shop):
    doc = shop.post('sales', {'rows': [{'item_id': shop.perfume, 'qty': 1000}]})['id']
    shop.post('returns', {'line_id': line(shop, doc)['id'], 'qty': 1000})
    ready = shop.con.execute("SELECT * FROM items WHERE name LIKE '%مرتجع%'").fetchone()
    assert (ready['qty'], ready['value'], ready['price']) == (1000, 47_000, 80_000)
    assert qty(shop, shop.oil) == 585_000  # المكوّنات لا تعود
    shop.post('sales', {'rows': [{'item_id': ready['id'], 'qty': 1000}]})
    assert qty(shop, shop.oil) == 585_000 and qty(shop, ready['id']) == 0
    shop.post('returns', {'line_id': line(shop, doc)['id'], 'qty': 1000}, status=400)  # لا يُرجع مرتين
    check(shop)


def test_damaged_return_and_discount(shop):
    doc = shop.post('sales', {'rows': [{'item_id': shop.perfume, 'qty': 1000}], 'discount': 5000})['id']
    shop.post('returns', {'line_id': line(shop, doc)['id'], 'qty': 1000, 'resellable': False})
    assert core.balance(shop.con, core.RETURNS) == 75_000
    assert core.balance(shop.con, core.DAMAGE) == 47_000
    check(shop)


def test_purchase_updates_average_cost(shop):
    shop.post('purchases', {'supplier_id': shop.supp, 'paid': 40_000, 'freight': 6_000,
                            'rows': [{'item_id': shop.box, 'qty': 10_000, 'value': 120_000}]})
    it = core.item(shop.con, shop.box)
    assert (it['qty'], it['value']) == (35_000, 376_000)
    check(shop)


def test_duplicate_send_saves_once(shop):
    body = {'rows': [{'item_id': shop.perfume, 'qty': 1000}], 'client_ref': 'abc'}
    assert shop.post('sales', body) == shop.post('sales', body)
    assert qty(shop, shop.box) == 24_000


def test_cashier_limits_and_lockout(shop):
    shop.post('sales', {'rows': [{'item_id': shop.perfume, 'qty': 1000}], 'discount': 1}, who=shop.cashier, status=403)
    shop.post('vouchers', {'type': 'expense', 'amount': 1}, who=shop.cashier, status=403)
    assert shop.client.get('/api/reports/statements', headers=shop.cashier).status_code == 403
    assert shop.client.get('/api/items').status_code == 401
    for _ in range(5):
        shop.post('login', {'name': 'cash', 'pin': '0000'}, status=401)
    shop.post('login', {'name': 'cash', 'pin': '1111'}, status=401)


def test_random_operations_keep_books_balanced(shop):
    rnd = random.Random(7)
    sold = []
    for _ in range(300):
        pick = rnd.randrange(4)
        try:
            with db.transaction(shop.con):
                if pick == 0:
                    sold.append(core.sale(shop.con, 1, [{'item_id': shop.perfume, 'qty': 1000,
                                'components': {shop.oil: rnd.randrange(5000, 25000)}}],
                                discount=rnd.randrange(0, 5000), customer_id=shop.cust,
                                paid=None if rnd.random() < .5 else 0))
                elif pick == 1 and sold:
                    row = shop.con.execute('SELECT id FROM lines WHERE doc_id=?', (rnd.choice(sold),)).fetchone()
                    core.sale_return(shop.con, 1, row['id'], 1000, rnd.random() < .5, rnd.choice(['cash', 'account']))
                elif pick == 2:
                    core.purchase(shop.con, 1, shop.supp, [(shop.oil, rnd.randrange(1, 50_000), rnd.randrange(1, 90_000)),
                                                          (shop.box, 1000, rnd.randrange(1, 20_000))],
                                  0, freight=rnd.randrange(0, 999))
                else:
                    core.voucher(shop.con, 1, 'expense', rnd.randrange(1, 5000))
        except core.Rejected:
            pass  # رفض متوقع (نقص مخزون مثلاً)
        check(shop)
    assert shop.con.execute("SELECT COUNT(*) FROM docs WHERE type='sale_return'").fetchone()[0] > 0


def test_purchase_return_stocktake_cash_and_manual_entry(shop):
    doc = shop.post('purchases', {'supplier_id': shop.supp, 'paid': 0, 'freight': 6_000,
                                  'rows': [{'item_id': shop.box, 'qty': 10_000, 'value': 120_000}]})['id']
    shop.post('purchase-returns', {'line_id': line(shop, doc)['id'], 'qty': 2_000})
    assert core.balance(shop.con, core.SUPPLIERS, shop.supp) == -102_000
    check(shop)
    shop.post('stocktake', {'counts': [{'item_id': shop.oil, 'qty': 590_000}, {'item_id': shop.alc, 'qty': 2_001_000}]})
    assert qty(shop, shop.oil) == 590_000
    shop.post('cash-count', {'counted': 990_000})
    assert core.balance(shop.con, core.CASH) == 990_000
    shop.post('journal', {'memo': 'x', 'rows': [{'account': '12', 'debit': 5}, {'account': '41', 'credit': 5}]}, status=400)
    shop.post('journal', {'memo': 'x', 'rows': [{'account': '52', 'debit': 5}, {'account': '31', 'credit': 4}]}, status=400)
    shop.post('journal', {'memo': 'x', 'rows': [{'account': '52', 'debit': 5}, {'account': '31', 'credit': 5}]})
    check(shop)
    r = shop.client.get('/api/backup', headers=shop.boss)
    assert r.status_code == 200 and r.content.startswith(b'SQLite')
    assert shop.client.get('/api/backup', headers=shop.cashier).status_code == 403
    assert shop.client.get('/api/reports/statements?end=2000-01-01', headers=shop.boss).json()['assets'] == 0


def offline(shop, ref, qty_, charged=80000, **extra):
    return {'client_ref': ref, 'at': '2026-12-20T10:00:00.000Z',
            'rows': [{'item_id': shop.perfume, 'qty': qty_, 'charged': charged, **extra}]}


def test_sync_saves_once_keeps_price_and_time(shop):
    body = offline(shop, 'device-a-1', 1000, charged=75000)
    first = shop.post('sync', body, who=shop.cashier)
    assert first['status'] == 'saved' and shop.post('sync', body, who=shop.cashier) == first
    doc = shop.client.get(f"/api/docs/{first['id']}", headers=shop.boss).json()
    assert doc['total'] == 75000 and doc['memo'] and doc['created'] == '2026-12-20 13:00:00'
    assert qty(shop, shop.box) == 24_000
    check(shop)


def test_sync_conflict_is_held_then_retried(shop):
    shop.post('sales', {'rows': [{'item_id': shop.perfume, 'qty': 24_000}]})  # جهاز آخر باع معظم العلب
    body = offline(shop, 'device-b-1', 2000, components={shop.oil: 10000})
    assert shop.post('sync', body)['status'] == 'held'
    assert shop.post('sync', body)['status'] == 'held'
    assert qty(shop, shop.box) == 1000
    held = shop.client.get('/api/held', headers=shop.boss).json()
    assert len(held) == 1
    shop.post('stocktake', {'counts': [{'item_id': shop.box, 'qty': 5000}]})
    assert shop.post(f"held/{held[0]['id']}/retry", {})['status'] == 'saved'
    assert shop.client.get('/api/held', headers=shop.boss).json() == []
    assert qty(shop, shop.box) == 3000
    check(shop)


def test_cartons_and_barcodes(shop):
    shop.post(f'items/{shop.box}', {'price': 15000, 'barcode': '111', 'pack_size': 12, 'pack_price': 160000, 'pack_barcode': '222'})
    shop.post(f'items/{shop.oil}', {'price': 3000, 'barcode': '222'}, status=400)  # باركود مكرر
    doc = shop.post('sales', {'rows': [{'item_id': shop.box, 'qty': 2000, 'pack': True}]})['id']
    assert qty(shop, shop.box) == 1000 and line(shop, doc)['amount'] == 320_000
    shop.post('sales', {'rows': [{'item_id': shop.box, 'qty': 1000, 'pack': True}]}, status=400)
    shop.post('returns', {'line_id': line(shop, doc)['id'], 'qty': 1000})  # حبة واحدة من الكرتون
    assert qty(shop, shop.box) == 2000 and core.balance(shop.con, core.RETURNS) == 13_333
    check(shop)


def test_void_restores_stock_and_books(shop):
    before = [(qty(shop, i), core.item(shop.con, i)['value']) for i in (shop.oil, shop.alc, shop.box)]
    accounts = [r for r in core.trial_balance(shop.con)]
    doc = shop.post('sales', {'rows': [{'item_id': shop.perfume, 'qty': 2000, 'components': {shop.oil: 20000}}],
                              'paid': 1000, 'customer_id': shop.cust})['id']
    shop.post(f'sales/{doc}/void', {'reason': 'خطأ'}, who=shop.cashier, status=403)
    shop.post(f'sales/{doc}/void', {'reason': 'خطأ'})
    assert [(qty(shop, i), core.item(shop.con, i)['value']) for i in (shop.oil, shop.alc, shop.box)] == before
    assert core.trial_balance(shop.con) == accounts
    shop.post(f'sales/{doc}/void', {'reason': 'خطأ'}, status=400)
    shop.post('returns', {'line_id': line(shop, doc)['id'], 'qty': 1000}, status=400)
    check(shop)


def test_old_database_is_upgraded_in_place(tmp_path):
    path = str(tmp_path / 'old.db')
    db.init(path)
    con = db.connect(path)
    for table, columns in db.NEW_COLUMNS.items():
        for column in columns:
            con.execute(f'ALTER TABLE {table} DROP COLUMN {column.split()[0]}')
    con.execute("INSERT INTO items(name,unit,kind,price) VALUES('قديم','حبة','stock',5)")
    db.init(path)
    row = con.execute('SELECT * FROM items').fetchone()
    assert (row['name'], row['pack_size'], row['barcode']) == ('قديم', 0, None)


def set_rate(shop, rate, code='SAR'):
    shop.post('currencies', {'code': code, 'name': 'x', 'rate': rate})


def sar(shop, account=core.CASH, party=None):
    return core.holding(shop.con, account, 'SAR', party)


def test_foreign_credit_sale_and_receipt_with_rate_change(shop):
    rows = [{'item_id': shop.perfume, 'qty': 1000}]
    shop.post('sales', {'rows': rows, 'currency': 'SAR'}, status=400)  # لا سعر صرف بعد
    set_rate(shop, 16000)  # 160 ريال يمني
    shop.post('sales', {'rows': rows, 'currency': 'SAR', 'paid': 200, 'customer_id': shop.cust})
    assert sar(shop) == (32_000, 200)
    assert sar(shop, core.CUSTOMERS, shop.cust) == (48_000, 300)
    assert core.on_hand(shop.con) == 1_000_000  # صندوق اليمني لم يتغير
    set_rate(shop, 17000)
    shop.post('vouchers', {'type': 'receipt', 'amount': 300, 'party_id': shop.cust, 'currency': 'SAR'})
    assert sar(shop, core.CUSTOMERS, shop.cust) == (0, 0)
    assert core.balance(shop.con, core.FX) == -3_000  # ربح صرف
    assert sar(shop) == (83_000, 500)
    check(shop)


def test_exchange_and_foreign_purchase_keep_books_balanced(shop):
    set_rate(shop, 16000)
    shop.post('exchange', {'amount': 160_000, 'target': 'SAR', 'received': 1000})
    assert sar(shop) == (160_000, 1000) and core.on_hand(shop.con) == 840_000
    set_rate(shop, 17000)
    shop.post('purchases', {'supplier_id': shop.supp, 'currency': 'SAR', 'paid': 400,
                            'rows': [{'item_id': shop.box, 'qty': 10_000, 'value': 900}]})
    assert sar(shop) == (96_000, 600)
    assert sar(shop, core.SUPPLIERS, shop.supp) == (-85_000, -500)
    assert core.balance(shop.con, core.FX) == -4_000
    shop.post('vouchers', {'type': 'payment', 'amount': 700, 'party_id': shop.supp, 'currency': 'SAR'}, status=400)
    shop.post('vouchers', {'type': 'payment', 'amount': 500, 'party_id': shop.supp, 'currency': 'SAR'})
    assert sar(shop, core.SUPPLIERS, shop.supp) == (0, 0)
    shop.post('exchange', {'source': 'SAR', 'amount': 100, 'received': 15_000})
    assert sar(shop) == (0, 0)
    check(shop)


def test_foreign_return_void_and_offline(shop):
    set_rate(shop, 16000)
    rows = [{'item_id': shop.perfume, 'qty': 1000}]
    doc = shop.post('sales', {'rows': rows, 'currency': 'SAR'})['id']
    shop.post(f'sales/{doc}/void', {'reason': 'x'})
    assert sar(shop) == (0, 0)
    doc = shop.post('sales', {'rows': rows, 'currency': 'SAR'})['id']
    shop.post('returns', {'line_id': line(shop, doc)['id'], 'qty': 1000})
    assert sar(shop) == (0, 0) and core.balance(shop.con, core.FX) == 0
    body = {**offline(shop, 'device-c-1', 1000), 'currency': 'SAR', 'rate': 15000}
    saved = shop.post('sync', body)
    d = shop.client.get(f"/api/docs/{saved['id']}", headers=shop.boss).json()
    assert (d['total'], d['fx_total']) == (80_000, 533) and 'الصرف' in d['memo']
    check(shop)


def test_random_multi_currency_operations(shop):
    rnd = random.Random(11)
    set_rate(shop, 16000)
    sold = []
    for n in range(400):
        if n % 25 == 0:
            set_rate(shop, rnd.randrange(14000, 18000))
        cur = rnd.choice([None, 'SAR'])
        other = 'SAR' if cur is None else None
        try:
            with db.transaction(shop.con):
                k = rnd.randrange(7)
                if k == 0:
                    sold.append(core.sale(shop.con, 1, [{'item_id': shop.alc, 'qty': rnd.randrange(1000, 9000)}], currency=cur,
                                          customer_id=shop.cust, paid=rnd.choice([None, 0, 1])))
                elif k == 1 and sold:
                    row = shop.con.execute('SELECT id,qty FROM lines WHERE doc_id=?', (rnd.choice(sold),)).fetchone()
                    core.sale_return(shop.con, 1, row['id'], rnd.choice([row['qty'], row['qty'] // 2]),
                                     True, rnd.choice(['cash', 'account']))
                elif k == 2 and sold:
                    core.void_sale(shop.con, 1, rnd.choice(sold), 'x')
                elif k == 3:
                    core.voucher(shop.con, 1, 'receipt', rnd.randrange(1, 900), shop.cust, currency=cur)
                elif k == 4:
                    core.exchange(shop.con, 1, cur, rnd.randrange(1, 5000), other, rnd.randrange(1, 5000))
                elif k == 5:
                    core.voucher(shop.con, 1, rnd.choice(['payment', 'expense']), rnd.randrange(1, 900), shop.supp, currency=cur)
                else:
                    core.purchase(shop.con, 1, shop.supp, [(shop.alc, 5000, rnd.randrange(1, 9000))], 0, currency=cur)
        except core.Rejected:
            pass
        check(shop)
        for account, pid in ((core.CASH, None), (core.CUSTOMERS, shop.cust), (core.SUPPLIERS, shop.supp)):
            base, fx = core.holding(shop.con, account, 'SAR', pid)
            assert fx != 0 or base == 0
        assert core.on_hand(shop.con) >= 0 and core.on_hand(shop.con, 'SAR') >= 0
