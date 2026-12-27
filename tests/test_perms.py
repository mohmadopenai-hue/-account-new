"""الصلاحيات التفصيلية، وإعدادات المظهر، والتقرير."""
from tests.test_shop import check, shop  # noqa: F401


def login(shop, name, pin):
    r = shop.client.post('/api/login', json={'name': name, 'pin': pin}).json()
    return {'Authorization': 'Bearer ' + r['token']}, r['perms']


def test_permissions(shop):
    uid = shop.post('users', {'name': 'بائع', 'pin': '2222', 'role': 'cashier', 'perms': ['sale']})['id']
    who, perms = login(shop, 'بائع', '2222')
    assert perms == ['sale']
    sale = {'rows': [{'item_id': shop.box, 'qty': 1000}]}
    shop.post('sales', sale, who=who)
    shop.post('sales', {**sale, 'discount': 100}, who=who, status=403)
    shop.post('items', {'name': 'x', 'unit': 'حبة', 'price': 1}, who=who, status=403)
    shop.post('users/%d' % uid, {'role': 'cashier', 'perms': ['sale', 'items', 'reports']})  # تسري فوراً
    shop.post('items', {'name': 'x', 'unit': 'حبة', 'price': 1}, who=who)
    r = shop.client.get('/api/report?start=2000-01-01&end=2100-01-01', headers=who).json()
    assert r['items'][0]['profit'] == 15000 - 10000
    shop.post('users/%d' % uid, {'role': 'manager', 'perms': []}, who=who, status=403)
    check(shop)


def test_appearance(shop):
    body = {'name': 'محلي', 'color': '#1D4E89', 'font': 'tajawal', 'size': '18', 'watermark': '1',
            'logo': 'data:image/png;base64,iVBORw0KGgo='}
    shop.post('settings', body)
    assert shop.client.get('/api/settings', headers=shop.boss).json()['logo'] == body['logo']
    shop.post('settings', {'logo': 'javascript:alert(1)'}, status=422)
    shop.post('settings', {'color': 'red'}, status=422)
