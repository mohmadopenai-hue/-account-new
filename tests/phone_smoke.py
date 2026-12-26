"""طلبات حقيقية على الخادم العامل داخل التطبيق (بالمكتبة القياسية فقط)."""
import json
import urllib.request

BASE = 'http://127.0.0.1:8756'
token = ''


def call(path, body=None):
    request = urllib.request.Request(BASE + path, None if body is None else json.dumps(body).encode(),
                                     {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token})
    with urllib.request.urlopen(request, timeout=20) as response:
        data = response.read()
    return data if path.startswith(('/static', '/sw')) or path == '/' else json.loads(data)


assert b'app.js' in call('/')
assert b'loginScreen' in call('/static/app.js')
assert call('/api/setup')['needed']
call('/api/setup', {'name': 'boss', 'pin': '123456', 'demo': True})
token = call('/api/login', {'name': 'boss', 'pin': '123456'})['token']
perfume = next(i for i in call('/api/items') if i['kind'] == 'composite')
call('/api/sales', {'rows': [{'item_id': perfume['id'], 'qty': 1000}]})
assert call('/api/dashboard')['sales'] == 80000
print('phone smoke test passed')
