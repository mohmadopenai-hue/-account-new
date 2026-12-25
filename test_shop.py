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
