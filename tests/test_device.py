"""وضع الهاتف: إنشاء أول مدير، والنسخ الاحتياطي والاسترجاع."""
import json
import urllib.request

from app import db, device


def test_setup_backup_restore(tmp_path):
    path = str(tmp_path / 'shop.db')
    device.start(path, 8798)

    def call(url, body=None, token='', origin=None):
        headers = {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token}
        if origin:
            headers['Origin'] = origin
        req = urllib.request.Request('http://127.0.0.1:8798/api/' + url, body and json.dumps(body).encode(), headers)
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, {}

    assert call('setup')[1] == {'needed': True}
    new = {'name': 'boss', 'pin': '123456', 'demo': True}
    assert call('setup', new, origin='http://evil.example')[0] == 403
    assert call('setup', new)[0] == 200
    assert call('setup', new)[0] == 400
    token = call('login', {'name': 'boss', 'pin': '123456'})[1]['token']
    before = len(call('items', token=token)[1])
    saved = str(tmp_path / 'copy.db')
    device.backup(saved)
    call('items', {'name': 'جديد', 'unit': 'حبة', 'price': 100}, token)
    (tmp_path / 'junk').write_bytes(b'not a database' * 100)
    assert device.restore(str(tmp_path / 'junk'))
    assert device.restore(saved) == ''
    con = db.connect(path)
    assert con.execute('SELECT COUNT(*) FROM items').fetchone()[0] == before
    con.close()
    assert call('items', token=token)[0] == 401  # يلزم الدخول من جديد
