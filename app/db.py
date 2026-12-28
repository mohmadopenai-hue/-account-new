"""قاعدة البيانات (SQLite). المبالغ أعداد صحيحة بالفلس (×100)، والكميات بالآلاف (×1000)."""
import re
import sqlite3
from contextlib import contextmanager

SCHEMA = """
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, salt BLOB NOT NULL, pin_hash BLOB NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('manager','cashier')), fails INTEGER NOT NULL DEFAULT 0, locked_until REAL NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires REAL NOT NULL);
-- دخول البصمة: رمز طويل الأمد محفوظ في هاتف المستخدم
CREATE TABLE IF NOT EXISTS remembered(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires REAL NOT NULL);
-- باركودات إضافية للصنف الواحد (ألوان أو أحجام بالاسم نفسه)
CREATE TABLE IF NOT EXISTS barcodes(code TEXT PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id), label TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS accounts(code TEXT PRIMARY KEY, name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('asset','liability','equity','revenue','expense')));
CREATE TABLE IF NOT EXISTS parties(id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('customer','supplier')), name TEXT NOT NULL, phone TEXT);
CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY, name TEXT NOT NULL, unit TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('stock','composite')), price INTEGER NOT NULL,
  qty INTEGER NOT NULL DEFAULT 0, value INTEGER NOT NULL DEFAULT 0,
  allow_edit INTEGER NOT NULL DEFAULT 0, note TEXT);
CREATE TABLE IF NOT EXISTS recipe(item_id INTEGER NOT NULL REFERENCES items(id), component_id INTEGER NOT NULL REFERENCES items(id),
  qty INTEGER NOT NULL CHECK(qty > 0), extra_price INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(item_id, component_id));
CREATE TABLE IF NOT EXISTS docs(id INTEGER PRIMARY KEY, type TEXT NOT NULL, party_id INTEGER REFERENCES parties(id),
  total INTEGER NOT NULL, paid INTEGER NOT NULL DEFAULT 0, memo TEXT, user_id INTEGER NOT NULL REFERENCES users(id),
  client_ref TEXT UNIQUE, created TEXT NOT NULL DEFAULT (datetime('now','+3 hours')));
CREATE TABLE IF NOT EXISTS lines(id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL REFERENCES docs(id), item_id INTEGER NOT NULL REFERENCES items(id),
  qty INTEGER NOT NULL, amount INTEGER NOT NULL, cost INTEGER NOT NULL, ret_qty INTEGER NOT NULL DEFAULT 0,
  ret_amount INTEGER NOT NULL DEFAULT 0, ret_cost INTEGER NOT NULL DEFAULT 0, details TEXT);
CREATE TABLE IF NOT EXISTS moves(line_id INTEGER NOT NULL REFERENCES lines(id), item_id INTEGER NOT NULL REFERENCES items(id),
  qty INTEGER NOT NULL, cost INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS warehouses(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL);
-- كميات المخازن الفرعية فقط؛ المخزن الرئيسي (1) = رصيد الصنف ناقص مجموعها
CREATE TABLE IF NOT EXISTS stock(item_id INTEGER NOT NULL REFERENCES items(id), warehouse_id INTEGER NOT NULL REFERENCES warehouses(id),
  qty INTEGER NOT NULL, PRIMARY KEY(item_id, warehouse_id));
CREATE TABLE IF NOT EXISTS batches(id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id), expiry TEXT NOT NULL, qty INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS wallets(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL);
-- rate: قيمة وحدة واحدة من العملة بالعملة الأساسية (×100). صفر = غير مفعلة
CREATE TABLE IF NOT EXISTS currencies(code TEXT PRIMARY KEY, name TEXT NOT NULL, rate INTEGER NOT NULL DEFAULT 0 CHECK(rate >= 0));
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS held(id INTEGER PRIMARY KEY, client_ref TEXT UNIQUE NOT NULL, user_id INTEGER NOT NULL REFERENCES users(id),
  payload TEXT NOT NULL, reason TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS journal(id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL REFERENCES docs(id), account TEXT NOT NULL REFERENCES accounts(code),
  party_id INTEGER REFERENCES parties(id), debit INTEGER NOT NULL DEFAULT 0 CHECK(debit >= 0), credit INTEGER NOT NULL DEFAULT 0 CHECK(credit >= 0));
"""

ACCOUNTS = [('11', 'الصندوق', 'asset'), ('12', 'العملاء', 'asset'), ('13', 'المخزون', 'asset'),
            ('21', 'الموردون', 'liability'), ('31', 'رأس المال', 'equity'), ('32', 'مسحوبات المالك', 'equity'),
            ('41', 'المبيعات', 'revenue'), ('42', 'مرتجع المبيعات', 'revenue'), ('43', 'الخصم المسموح', 'revenue'),
            ('44', 'إيرادات أخرى', 'revenue'),
            ('51', 'تكلفة المبيعات', 'expense'), ('52', 'المصروفات', 'expense'), ('53', 'التالف والعجز', 'expense'),
            ('54', 'فروق الصرف', 'expense')]


# أعمدة أضيفت بعد الإصدار الأول؛ تُضاف للقواعد القديمة دون فقد بياناتها
NEW_COLUMNS = {
    'items': ['barcode TEXT', 'pack_size INTEGER NOT NULL DEFAULT 0', 'pack_price INTEGER NOT NULL DEFAULT 0',
              'pack_barcode TEXT', 'min_qty INTEGER NOT NULL DEFAULT 0',
              'category TEXT', 'buy_price INTEGER NOT NULL DEFAULT 0', 'frozen INTEGER NOT NULL DEFAULT 0'],
    'parties': ['credit_limit INTEGER NOT NULL DEFAULT 0'],
    'users': ['perms TEXT', 'email TEXT', 'active INTEGER NOT NULL DEFAULT 1'],
    'wallets': ['user_id INTEGER'],
    'docs': ['voided_by INTEGER', 'currency TEXT', 'rate INTEGER', 'fx_total INTEGER', 'fx_paid INTEGER', 'warehouse_id INTEGER', 'wallet_id INTEGER', 'note TEXT'],
    'journal': ['currency TEXT', 'fx INTEGER NOT NULL DEFAULT 0', 'wallet INTEGER'],
}


def connect(path):
    con = sqlite3.connect(path, isolation_level=None, check_same_thread=False, timeout=10)
    con.row_factory = sqlite3.Row
    con.execute('PRAGMA foreign_keys=ON')
    return con


def allow_negative_stock(con):
    """الإصدارات السابقة منعت الرصيد السالب بقيد في الجدول؛ يُعاد بناء الجدولين دون فقد البيانات."""
    for table in ('items', 'stock'):
        sql = con.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()[0]
        new = re.sub(r'\s*CHECK\s*\((qty|value) >= 0\)', '', sql)
        if new == sql:
            continue
        new = re.sub(r'^CREATE TABLE\s+"?%s"?' % table, f'CREATE TABLE {table}_new', new)
        con.execute('PRAGMA foreign_keys=OFF')
        with transaction(con):
            con.execute(new)
            con.execute(f'INSERT INTO {table}_new SELECT * FROM {table}')
            con.execute(f'DROP TABLE {table}')
            con.execute(f'ALTER TABLE {table}_new RENAME TO {table}')
        con.execute('PRAGMA foreign_keys=ON')


def init(path):
    con = connect(path)
    con.execute('PRAGMA journal_mode=WAL')
    con.executescript(SCHEMA)
    for table, columns in NEW_COLUMNS.items():
        have = {r['name'] for r in con.execute(f'PRAGMA table_info({table})')}
        for column in columns:
            if column.split()[0] not in have:
                con.execute(f'ALTER TABLE {table} ADD COLUMN {column}')
    allow_negative_stock(con)
    con.executemany('INSERT OR IGNORE INTO accounts VALUES(?,?,?)', ACCOUNTS)
    con.executemany('INSERT OR IGNORE INTO currencies(code,name) VALUES(?,?)', [('SAR', 'ريال سعودي'), ('USD', 'دولار أمريكي')])
    con.execute("INSERT OR IGNORE INTO warehouses VALUES(1,'المخزن الرئيسي')")
    if not con.execute('SELECT 1 FROM wallets').fetchone():
        con.executemany('INSERT INTO wallets(name) VALUES(?)', [('جوالي',), ('جيب',), ('ون كاش',), ('فلوسك',), ('الكريمي',)])
    with transaction(con):
        for user in con.execute("SELECT id,name FROM users WHERE role='cashier'").fetchall():
            add_box(con, user['id'], user['name'])
    con.close()


def add_box(con, user_id, name):
    """لكل مستخدم غير المدير صندوق نقدي خاص به."""
    if con.execute('SELECT 1 FROM wallets WHERE user_id=?', (user_id,)).fetchone():
        return
    title = f'صندوق {name}'
    while con.execute('SELECT 1 FROM wallets WHERE name=?', (title,)).fetchone():
        title += ' (مستخدم)'
    con.execute('INSERT INTO wallets(name,user_id) VALUES(?,?)', (title, user_id))


def snapshot(source_path, target):
    """نسخة متماسكة من القاعدة دون جلسات الدخول."""
    source, copy = sqlite3.connect(source_path, timeout=10), sqlite3.connect(target)
    try:
        source.backup(copy)
        copy.execute('DELETE FROM sessions')
        copy.execute('DELETE FROM remembered')
        copy.commit()
        copy.execute('PRAGMA journal_mode=DELETE')
    finally:
        source.close()
        copy.close()


@contextmanager
def transaction(con):
    """العملية وقيدها يُحفظان معاً أو لا يُحفظ شيء."""
    con.execute('BEGIN IMMEDIATE')
    try:
        yield con
    except BaseException:
        con.execute('ROLLBACK')
        raise
    else:
        con.execute('COMMIT')
