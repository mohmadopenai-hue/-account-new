"""المخازن والمحافظ وسقف الدين وتاريخ الانتهاء."""
from tests.test_shop import check, shop  # noqa: F401
from app import core


def get(shop, url):
    return shop.client.get('/api/' + url, headers=shop.boss).json()


def item(shop, item_id):
    return next(i for i in get(shop, 'items') if i['id'] == item_id)


def test_new_item_with_stock_and_expiry(shop):
    new = shop.post('items', {'name': 'بخور', 'unit': 'حبة', 'price': 500, 'buy_price': 300, 'category': 'بخور',
                              'barcode': '123', 'qty': 10_000, 'expiry': '2020-01-01'})['id']
    assert item(shop, new)['category'] == 'بخور' and item(shop, new)['stock_value'] == 3000
    assert get(shop, 'expiring')[0]['qty'] == 10_000
    shop.post('sales', {'rows': [{'item_id': new, 'qty': 10_000}]})
    assert get(shop, 'expiring') == []
    shop.post('items', {'name': 'آخر', 'unit': 'حبة', 'price': 5, 'barcode': '123'}, status=400)
    check(shop)


def test_warehouses(shop):
    branch = shop.post('warehouses', {'name': 'الفرع'})['id']
    shop.post('transfer', {'item_id': shop.box, 'source': 1, 'target': branch, 'qty': 5_000})
    assert item(shop, shop.box)['stocks'] == {'1': 20_000, str(branch): 5_000}
    shop.post('sales', {'rows': [{'item_id': shop.box, 'qty': 6_000}], 'warehouse_id': branch}, status=400)
    sale = shop.post('sales', {'rows': [{'item_id': shop.box, 'qty': 2_000}], 'warehouse_id': branch})['id']
    shop.post('sales', {'rows': [{'item_id': shop.box, 'qty': 21_000}]}, status=400)  # الباقي في الفرع
    assert item(shop, shop.box)['stocks'][str(branch)] == 3_000
    shop.post(f'sales/{sale}/void', {'reason': 'خطأ'})
    assert item(shop, shop.box)['stocks'][str(branch)] == 5_000
    shop.post('stocktake', {'warehouse_id': branch, 'counts': [{'item_id': shop.box, 'qty': 4_000}]})
    assert item(shop, shop.box)['qty'] == 24_000
    check(shop)


def test_wallets_and_credit_limit(shop):
    wallet = get(shop, 'wallets')[0]['id']
    cash = get(shop, 'dashboard')['cash']
    sale = shop.post('sales', {'rows': [{'item_id': shop.perfume, 'qty': 1000}], 'wallet_id': wallet})['id']
    board = get(shop, 'dashboard')
    assert board['cash'] == cash and board['wallets'][0]['amount'] == 80_000
    shop.post('vouchers', {'type': 'expense', 'amount': 90_000, 'wallet_id': wallet}, status=400)
    shop.post('exchange', {'source_wallet': wallet, 'amount': 30_000, 'received': 30_000})
    assert get(shop, 'dashboard')['cash'] == cash + 30_000
    shop.post(f'sales/{sale}/void', {'reason': 'x'}, status=400)  # المحفظة لم يعد فيها المبلغ كاملاً
    shop.post('parties/%d' % shop.cust, {'name': 'عميل 1', 'credit_limit': 100_000})
    body = {'rows': [{'item_id': shop.perfume, 'qty': 1000}], 'paid': 0, 'customer_id': shop.cust}
    shop.post('sales', body)
    shop.post('sales', body, status=400)
    check(shop)
    assert core.balance(shop.con, core.CUSTOMERS, shop.cust) == 80_000


def test_purchase_into_branch_by_wallet(shop):
    branch = shop.post('warehouses', {'name': 'الفرع'})['id']
    wallet = get(shop, 'wallets')[1]['id']
    shop.post('exchange', {'target_wallet': wallet, 'amount': 100_000, 'received': 100_000})
    doc = shop.post('purchases', {'supplier_id': shop.supp, 'paid': 60_000, 'wallet_id': wallet, 'warehouse_id': branch,
                                  'expiry': ['2099-01-01'], 'rows': [{'item_id': shop.box, 'qty': 4_000, 'value': 60_000}]})['id']
    assert item(shop, shop.box)['stocks'][str(branch)] == 4_000 and item(shop, shop.box)['buy_price'] == 15_000
    line = get(shop, f'docs/{doc}')['lines'][0]['id']
    shop.post('purchase-returns', {'line_id': line, 'qty': 1_000, 'refund': 'cash'})
    assert get(shop, 'dashboard')['wallets'][0]['amount'] == 55_000
    check(shop)
