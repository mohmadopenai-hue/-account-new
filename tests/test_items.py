"""أسماء الأصناف وحذفها وتجميدها، البيع بالسالب، الملاحظات، والبريد."""
import re
import sqlite3

from tests.test_shop import check, shop  # noqa: F401
from app import core, db, mail


def get(shop, url):
    return shop.client.get('/api/' + url, headers=shop.boss).json()


def item(shop, item_id):
    return next(i for i in get(shop, 'items') if i['id'] == item_id)


def add(shop, name, **more):
    return shop.post('items', {'name': name, 'unit': 'حبة', 'price': 1000, 'buy_price': 600, **more})['id']


def test_unique_names_rename_freeze_delete(shop):
    first = add(shop, 'عطر  أميرة', category='عطور')
    shop.post('items', {'name': 'عطر اميره', 'unit': 'حبة', 'price': 1, 'category': 'أخرى'}, status=400)
    other = add(shop, 'مبخرة')
    shop.post(f'items/{other}', {'price': 1000, 'name': 'عطر أميرة'}, status=400)
    shop.post(f'items/{other}', {'price': 1000, 'name': 'مبخرة كبيرة'})
    assert item(shop, other)['name'] == 'مبخرة كبيرة'
    shop.post(f'items/{other}/freeze', {'frozen': True})
    shop.post('sales', {'rows': [{'item_id': other, 'qty': 1000}]}, status=400)
    shop.post(f'items/{other}/freeze', {'frozen': False})
    shop.post(f'items/{other}/delete', {})
    assert all(i['id'] != other for i in get(shop, 'items'))
    shop.post(f'items/{shop.box}/delete', {}, status=400)  # له رصيد ويدخل في خلطة
    shop.post('sales', {'rows': [{'item_id': first, 'qty': 1000}]}, status=400)  # لا رصيد
    check(shop)


def test_negative_stock_and_notes(shop):
    new = add(shop, 'قلم')
    shop.post('sales', {'rows': [{'item_id': new, 'qty': 5000}]}, status=400)
    shop.post('settings', {'negative': '1'})
    sale = shop.post('sales', {'rows': [{'item_id': new, 'qty': 5000}], 'note': 'يسلم غداً'})['id']
    assert get(shop, f'docs/{sale}')['note'] == 'يسلم غداً'
    assert item(shop, new)['qty'] == -5000 and item(shop, new)['stock_value'] == -3000
    check(shop)
    buy = shop.post('purchases', {'supplier_id': shop.supp, 'rows': [{'item_id': new, 'qty': 3000, 'value': 2100}], 'paid': 0, 'note': 'دفعة'})['id']
    assert get(shop, f'docs/{buy}')['note'] == 'دفعة'
    assert item(shop, new)['qty'] == -2000 and item(shop, new)['stock_value'] == -1200
    shop.post('purchases', {'supplier_id': shop.supp, 'rows': [{'item_id': new, 'qty': 10_000, 'value': 8000}], 'paid': 0})
    assert item(shop, new)['qty'] == 8000 and item(shop, new)['stock_value'] == 6400
    shop.post(f'sales/{sale}/void', {'reason': 'x'})
    assert item(shop, new)['qty'] == 13_000
    check(shop)


def test_old_database_allows_negative_after_upgrade(tmp_path):
    path = str(tmp_path / 'old.db')
    old = sqlite3.connect(path)
    old.executescript(db.SCHEMA.replace('qty INTEGER NOT NULL DEFAULT 0, value INTEGER NOT NULL DEFAULT 0,',
                                        'qty INTEGER NOT NULL DEFAULT 0 CHECK(qty >= 0), value INTEGER NOT NULL DEFAULT 0 CHECK(value >= 0),'))
    old.execute("INSERT INTO items(name,unit,kind,price,qty) VALUES('a','x','stock',1,5)")
    old.commit()
    old.close()
    db.init(path)
    db.init(path)
    con = db.connect(path)
    con.execute('UPDATE items SET qty=-1')
    assert con.execute('PRAGMA foreign_key_check').fetchall() == []
    assert con.execute('SELECT name FROM items').fetchone()[0] == 'a'


def test_email_backup_and_recovery(shop, monkeypatch):
    sent = []
    monkeypatch.setattr(mail, 'send', lambda config, to, subject, text, attachment=None: sent.append((to, text, attachment)))
    shop.post('backup/email', {}, status=400)
    shop.post('mail', {'email': 'shop@gmail.com', 'password': 'abcd efgh ijkl mnop', 'auto': True})
    assert 'password' not in get(shop, 'mail')
    assert shop.post('backup/email', {'auto': True})['sent']
    assert not shop.post('backup/email', {'auto': True})['sent']
    name, data = sent[-1][2]
    assert name.endswith('.db') and data.startswith(b'SQLite format 3') and b'abcdefgh' not in data
    boss = next(u for u in get(shop, 'users') if u['name'] == 'boss')
    shop.post(f"users/{boss['id']}", {'role': 'manager', 'email': 'boss@example.com'})
    assert shop.client.post('/api/recover/start', json={'name': 'boss'}).status_code == 200
    code = re.search(r'\d{6}', sent[-1][1]).group()
    wrong = '000000' if code != '000000' else '111111'
    assert shop.client.post('/api/recover/finish', json={'name': 'boss', 'code': wrong, 'pin': '999999'}).status_code == 400
    assert shop.client.post('/api/recover/finish', json={'name': 'boss', 'code': code, 'pin': '999999'}).status_code == 200
    assert shop.client.post('/api/login', json={'name': 'boss', 'pin': '999999'}).status_code == 200


def test_remember_and_fingerprint_token(shop):
    client = shop.client
    login = client.post('/api/login', json={'name': 'cash', 'pin': '1111', 'remember': True}).json()
    headers = {'Authorization': 'Bearer ' + login['token']}
    code = client.post('/api/device-token', json={}, headers=headers).json()['token']
    again = client.post('/api/login/device', json={'token': code}).json()
    assert again['name'] == 'cash' and again['role'] == 'cashier'
    assert client.get('/api/me', headers={'Authorization': 'Bearer ' + again['token']}).status_code == 200
    cashier = next(u for u in get(shop, 'users') if u['name'] == 'cash')
    shop.post(f"users/{cashier['id']}", {'role': 'cashier', 'pin': '2222'})
    assert client.post('/api/login/device', json={'token': code}).status_code == 401
    sale = shop.post('sales', {'rows': [{'item_id': shop.perfume, 'qty': 1000}]})['id']
    assert get(shop, f'docs/{sale}')['user'] == 'boss' and get(shop, 'docs?type=sale')[0]['user'] == 'boss'


def test_user_boxes_and_stopping(shop):
    boxes = get(shop, 'boxes')
    mine = next(b for b in boxes if b['user'] == 'cash')
    main = get(shop, 'dashboard')['cash']
    shop.post('sales', {'rows': [{'item_id': shop.perfume, 'qty': 1000}]}, who=shop.cashier)
    box = next(b for b in get(shop, 'boxes') if b['id'] == mine['id'])
    assert box['amounts'] == [{'currency': None, 'amount': 80_000}] and get(shop, 'dashboard')['cash'] == main
    assert shop.client.get('/api/dashboard', headers=shop.cashier).json()['my_box'] == 80_000
    shop.post('cash-count', {'wallet_id': mine['id'], 'counted': 79_000})
    shop.post('exchange', {'source_wallet': mine['id'], 'amount': 79_000, 'received': 79_000})
    assert get(shop, 'dashboard')['cash'] == main + 79_000
    user = next(u for u in get(shop, 'users') if u['name'] == 'cash')
    shop.post(f"users/{user['id']}", {'role': 'cashier', 'active': False})
    assert shop.client.get('/api/me', headers=shop.cashier).status_code == 401
    assert shop.client.post('/api/login', json={'name': 'cash', 'pin': '1111'}).status_code == 401
    shop.post(f"users/{user['id']}", {'role': 'cashier', 'active': True})
    assert shop.client.post('/api/login', json={'name': 'cash', 'pin': '1111'}).status_code == 200
    capital = get(shop, 'reports/capital')
    assert capital['net'] == capital['assets'] - capital['suppliers']
    check(shop)


def test_extra_barcodes(shop):
    new = add(shop, 'أحمر شفاه', barcode='111', qty=10_000,
              extra=[{'code': '222', 'label': 'وردي'}, {'code': '333', 'label': 'أحمر'}])
    assert [e['code'] for e in item(shop, new)['extra']] == ['222', '333']
    shop.post('items', {'name': 'غيره', 'unit': 'حبة', 'price': 1, 'barcode': '222'}, status=400)
    shop.post(f'items/{new}', {'price': 1000, 'barcode': '111'})
    assert len(item(shop, new)['extra']) == 2
    sale = shop.post('sales', {'rows': [{'item_id': new, 'qty': 1000, 'variant': 'وردي'}]})['id']
    assert get(shop, f'docs/{sale}')['lines'][0]['details'] == 'وردي'
    shop.post(f'items/{new}', {'price': 1000, 'barcode': '111', 'extra': []})
    assert item(shop, new)['extra'] == []


def test_excel_import(shop):
    import base64
    import io

    from openpyxl import Workbook, load_workbook
    template = base64.b64decode(get(shop, 'import/template')['data'])
    assert load_workbook(io.BytesIO(template)).active['A1'].value == 'اسم الصنف'
    book = Workbook()
    for row in (['اسم الصنف', 'سعر البيع', 'سعر الشراء', 'الكمية', 'الوحدة', 'الباركود'],
                ['كحل', 500, 300, 4, 'درزن', '901,902'], ['زيت', 1, None, None, None, None], ['بلا سعر', None, None, None, None, None]):
        book.active.append(row)
    out = io.BytesIO()
    book.save(out)
    result = shop.post('import/items', {'data': base64.b64encode(out.getvalue()).decode()})
    assert result['added'] == 1 and [s['line'] for s in result['skipped']] == [3, 4]
    kohl = next(i for i in get(shop, 'items') if i['name'] == 'كحل')
    assert kohl['unit'] == 'درزن' and kohl['qty'] == 4000 and kohl['extra'][0]['code'] == '902'
    text = 'اسم الصنف,سعر البيع\nمسكرة,700\n'.encode('utf-8-sig')
    assert shop.post('import/items', {'data': base64.b64encode(text).decode()})['added'] == 1
    check(shop)


def test_backup_schedule():
    day = 86400 * 20000  # منتصف ليل UTC
    config = {'hour': 20, 'times': 2}  # 8 مساءً و8 صباحاً بتوقيت اليمن
    assert mail.last_slot(config, day + 18 * 3600) == day + 17 * 3600
    assert mail.last_slot(config, day + 6 * 3600) == day + 5 * 3600
