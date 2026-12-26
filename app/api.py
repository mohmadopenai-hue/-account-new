"""واجهة HTTP يستخدمها موقع الويب وتطبيق الأندرويد معاً."""
import hashlib
import json
import os
import secrets
import shutil
import sqlite3
import tempfile
import time
from pathlib import Path
from typing import Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask
from starlette.staticfiles import StaticFiles

from . import core, db

MAX = 10**12


def dump(model):
    """يعمل مع pydantic 2 على الخادم، ومع pydantic 1 داخل الهاتف."""
    return model.model_dump() if hasattr(model, 'model_dump') else model.dict()


def hash_pin(pin, salt):
    return hashlib.pbkdf2_hmac('sha256', pin.encode(), salt, 200_000)


def create_user(con, name, pin, role):
    core.need(len(pin) >= 4, 'الرمز 4 خانات على الأقل')
    salt = secrets.token_bytes(16)
    return con.execute('INSERT INTO users(name,salt,pin_hash,role) VALUES(?,?,?,?)',
                       (name, salt, hash_pin(pin, salt), role)).lastrowid


class Login(BaseModel):
    name: str
    pin: str = Field(max_length=64)


class NewUser(Login):
    role: Literal['manager', 'cashier']


class NewParty(BaseModel):
    kind: Literal['customer', 'supplier']
    name: str = Field(min_length=1)
    phone: Optional[str] = None


class NewItem(BaseModel):
    name: str = Field(min_length=1)
    unit: str = Field(min_length=1)
    price: int = Field(ge=0, le=MAX)


class ItemDetails(BaseModel):
    price: int = Field(ge=0, le=MAX)
    barcode: Optional[str] = Field(None, max_length=64)
    pack_size: int = Field(0, ge=0, le=100_000)
    pack_price: int = Field(0, ge=0, le=MAX)
    pack_barcode: Optional[str] = Field(None, max_length=64)
    min_qty: int = Field(0, ge=0, le=MAX)


class VoidSale(BaseModel):
    reason: str = Field(min_length=1, max_length=200)


class Shop(BaseModel):
    name: str = Field('', max_length=80)
    phone: str = Field('', max_length=40)
    address: str = Field('', max_length=120)
    footer: str = Field('', max_length=200)


class Component(BaseModel):
    item_id: int
    qty: int = Field(gt=0, le=MAX)
    extra_price: int = Field(0, ge=0, le=MAX)


class NewComposite(BaseModel):
    name: str = Field(min_length=1)
    price: int = Field(gt=0, le=MAX)
    components: list[Component]
    allow_edit: bool = True


class StockRow(BaseModel):
    item_id: int
    qty: int = Field(gt=0, le=MAX)
    value: int = Field(ge=0, le=MAX)


class PartyAmount(BaseModel):
    party_id: int
    amount: int = Field(gt=0, le=MAX)
    currency: Optional[str] = None


class Money(BaseModel):
    currency: str
    amount: int = Field(gt=0, le=MAX)


class Currency(BaseModel):
    code: str = Field(min_length=3, max_length=3)
    name: str = Field(min_length=1, max_length=40)
    rate: int = Field(ge=0, le=MAX)


class Exchange(BaseModel):
    source: Optional[str] = None
    amount: int = Field(gt=0, le=MAX)
    target: Optional[str] = None
    received: int = Field(gt=0, le=MAX)
    memo: Optional[str] = None


class Opening(BaseModel):
    cash: int = Field(0, ge=0, le=MAX)
    items: list[StockRow] = []
    customers: list[PartyAmount] = []
    suppliers: list[PartyAmount] = []
    foreign_cash: list[Money] = []


class Purchase(BaseModel):
    supplier_id: int
    rows: list[StockRow]
    paid: int = Field(ge=0, le=MAX)
    freight: int = Field(0, ge=0, le=MAX)
    currency: Optional[str] = None


class SaleRow(BaseModel):
    item_id: int
    qty: int = Field(gt=0, le=10**9)
    components: Optional[dict[int, int]] = None
    pack: bool = False


class Sale(BaseModel):
    rows: list[SaleRow]
    paid: Optional[int] = Field(None, ge=0, le=MAX)
    customer_id: Optional[int] = None
    discount: int = Field(0, ge=0, le=MAX)
    client_ref: Optional[str] = Field(None, max_length=64)
    currency: Optional[str] = None


class OfflineRow(SaleRow):
    charged: int = Field(ge=0, le=MAX)


class OfflineSale(Sale):
    rows: list[OfflineRow]
    client_ref: str = Field(min_length=8, max_length=64)
    at: str = Field(max_length=32)
    rate: Optional[int] = Field(None, gt=0, le=MAX)


class Return(BaseModel):
    line_id: int
    qty: int = Field(gt=0, le=10**9)
    resellable: bool = True
    refund: Literal['cash', 'account'] = 'cash'
    new_price: Optional[int] = Field(None, gt=0, le=MAX)


class PurchaseReturn(BaseModel):
    line_id: int
    qty: int = Field(gt=0, le=MAX)
    refund: Literal['cash', 'account'] = 'account'


class Count(BaseModel):
    item_id: int
    qty: int = Field(ge=0, le=MAX)


class Stocktake(BaseModel):
    counts: list[Count]


class CashCount(BaseModel):
    counted: int = Field(ge=0, le=MAX)
    currency: Optional[str] = None


class EntryRow(BaseModel):
    account: str
    debit: int = Field(0, ge=0, le=MAX)
    credit: int = Field(0, ge=0, le=MAX)


class Entry(BaseModel):
    rows: list[EntryRow]
    memo: str = Field(min_length=1)


class Voucher(BaseModel):
    type: Literal['receipt', 'payment', 'expense', 'drawing']
    amount: int = Field(gt=0, le=MAX)
    party_id: Optional[int] = None
    memo: Optional[str] = None
    currency: Optional[str] = None


def create_app(path=None):
    path = path or os.environ.get('SHOP_DB', 'shop.db')
    db.init(path)
    app = FastAPI(title='البرنامج المحاسبي')

    def get_db():
        con = db.connect(path)
        try:
            yield con
        finally:
            con.close()

    def current(authorization: str = Header(''), con=Depends(get_db)):
        digest = hashlib.sha256(authorization.removeprefix('Bearer ').encode()).hexdigest()
        row = con.execute('SELECT u.id,u.name,u.role FROM sessions s JOIN users u ON u.id=s.user_id '
                          'WHERE token_hash=? AND expires>?', (digest, time.time())).fetchone()
        if not row:
            raise HTTPException(401, 'سجّل الدخول')
        return row

    def manager(user=Depends(current)):
        if user['role'] != 'manager':
            raise HTTPException(403, 'تحتاج صلاحية المدير')
        return user

    @app.exception_handler(core.Rejected)
    def rejected(request: Request, exc):
        return JSONResponse({'detail': str(exc)}, status_code=400)

    def write(con, fn, *args, **kwargs):
        with db.transaction(con):
            return {'id': fn(con, *args, **kwargs)}

    @app.get('/')
    def home():
        return FileResponse(Path(__file__).parent / 'web' / 'index.html')

    @app.post('/api/login')
    def login(body: Login, con=Depends(get_db)):
        with db.transaction(con):
            user = con.execute('SELECT * FROM users WHERE name=?', (body.name,)).fetchone()
            ok = False
            if user and user['locked_until'] <= time.time():
                ok = secrets.compare_digest(hash_pin(body.pin, user['salt']), user['pin_hash'])
                fails = 0 if ok else user['fails'] + 1
                lock = time.time() + 900 if fails >= 5 else 0
                con.execute('UPDATE users SET fails=?, locked_until=? WHERE id=?', (0 if lock else fails, lock, user['id']))
            if ok:
                token = secrets.token_urlsafe(32)
                con.execute('INSERT INTO sessions VALUES(?,?,?)',
                            (hashlib.sha256(token.encode()).hexdigest(), user['id'], time.time() + 12 * 3600))
        if not ok:  # خارج المعاملة حتى تُحفظ المحاولة الخاطئة
            raise HTTPException(401, 'بيانات غير صحيحة أو الحساب مقفل مؤقتاً')
        return {'token': token, 'role': user['role']}

    @app.post('/api/users')
    def add_user(body: NewUser, con=Depends(get_db), user=Depends(manager)):
        with db.transaction(con):
            core.need(not con.execute('SELECT 1 FROM users WHERE name=?', (body.name,)).fetchone(), 'الاسم مستخدم')
            return {'id': create_user(con, body.name, body.pin, body.role)}

    @app.post('/api/parties')
    def add_party(body: NewParty, con=Depends(get_db), user=Depends(current)):
        return {'id': con.execute('INSERT INTO parties(kind,name,phone) VALUES(?,?,?)',
                                  (body.kind, body.name, body.phone)).lastrowid}

    @app.get('/api/parties')
    def parties(kind: Literal['customer', 'supplier'], con=Depends(get_db), user=Depends(current)):
        if kind == 'supplier' and user['role'] != 'manager':
            raise HTTPException(403, 'تحتاج صلاحية المدير')
        account, sign = (core.CUSTOMERS, 1) if kind == 'customer' else (core.SUPPLIERS, -1)
        out = []
        for p in con.execute('SELECT * FROM parties WHERE kind=?', (kind,)).fetchall():
            foreign = {r['currency']: sign * r['amount'] for r in con.execute(
                'SELECT currency, SUM(fx) AS amount FROM journal WHERE account=? AND party_id=? AND currency IS NOT NULL '
                'GROUP BY currency HAVING SUM(fx)<>0', (account, p['id']))}
            out.append({**dict(p), 'balance': sign * core.holding(con, account, None, p['id'])[0], 'foreign': foreign})
        return out

    @app.get('/api/currencies')
    def currencies(con=Depends(get_db), user=Depends(current)):
        return [dict(r) for r in con.execute('SELECT code,name,rate FROM currencies ORDER BY code')]

    @app.post('/api/currencies')
    def save_currency(body: Currency, con=Depends(get_db), user=Depends(manager)):
        con.execute('INSERT INTO currencies VALUES(?,?,?) ON CONFLICT(code) DO UPDATE SET name=excluded.name, rate=excluded.rate',
                    (body.code.upper(), body.name, body.rate))
        return body

    @app.post('/api/exchange')
    def exchange(body: Exchange, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.exchange, user['id'], **dump(body))

    @app.get('/api/items')
    def items(con=Depends(get_db), user=Depends(current)):
        out = []
        for i in con.execute('SELECT * FROM items ORDER BY id').fetchall():
            row = {k: i[k] for k in ('id', 'name', 'unit', 'kind', 'price', 'qty', 'allow_edit', 'note',
                                     'barcode', 'pack_size', 'pack_price', 'pack_barcode', 'min_qty')}
            if i['kind'] == 'composite':
                row['available'] = core.available(con, i['id'])
                row['components'] = [dict(c) for c in con.execute(
                    'SELECT r.component_id, x.name, x.unit, r.qty, r.extra_price FROM recipe r '
                    'JOIN items x ON x.id=r.component_id WHERE r.item_id=?', (i['id'],))]
            if user['role'] == 'manager':
                row['stock_value'] = i['value']
            out.append(row)
        return out

    @app.post('/api/items')
    def add_item(body: NewItem, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.add_item, body.name, body.unit, body.price)

    @app.post('/api/items/{item_id}')
    def set_item(item_id: int, body: ItemDetails, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.set_item, item_id, **dump(body))

    @app.post('/api/sales/{doc_id}/void')
    def void_sale(doc_id: int, body: VoidSale, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.void_sale, user['id'], doc_id, body.reason)

    @app.get('/api/settings')
    def settings(con=Depends(get_db), user=Depends(current)):
        return {**dump(Shop()), **dict(con.execute('SELECT key,value FROM settings').fetchall())}

    @app.post('/api/settings')
    def save_settings(body: Shop, con=Depends(get_db), user=Depends(manager)):
        with db.transaction(con):
            con.executemany('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                            list(dump(body).items()))
        return body

    @app.post('/api/composites')
    def add_composite(body: NewComposite, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.add_composite, body.name, body.price, [dump(c) for c in body.components], body.allow_edit)

    @app.post('/api/opening')
    def opening(body: Opening, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.opening, user['id'], body.cash,
                     [(r.item_id, r.qty, r.value) for r in body.items],
                     [(p.party_id, p.amount, p.currency) for p in body.customers],
                     [(p.party_id, p.amount, p.currency) for p in body.suppliers],
                     [(m.currency, m.amount) for m in body.foreign_cash])

    @app.post('/api/purchases')
    def purchase(body: Purchase, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.purchase, user['id'], body.supplier_id,
                     [(r.item_id, r.qty, r.value) for r in body.rows], body.paid, body.freight, body.currency)

    @app.post('/api/sales')
    def sale(body: Sale, con=Depends(get_db), user=Depends(current)):
        if body.discount and user['role'] != 'manager':
            raise HTTPException(403, 'الخصم يحتاج صلاحية المدير')
        return write(con, core.sale, user['id'], [dump(r) for r in body.rows],
                     body.paid, body.customer_id, body.discount, body.client_ref,
                     currency=body.currency)

    @app.post('/api/sync')
    def sync(body: OfflineSale, con=Depends(get_db), user=Depends(current)):
        if body.discount and user['role'] != 'manager':
            raise HTTPException(403, 'الخصم يحتاج صلاحية المدير')
        return core.sync_sale(con, user['id'], dump(body))

    @app.get('/api/held')
    def held(con=Depends(get_db), user=Depends(manager)):
        return [{**dict(r), 'payload': json.loads(r['payload'])} for r in con.execute(
            'SELECT h.id,h.reason,h.payload,u.name AS user FROM held h JOIN users u ON u.id=h.user_id ORDER BY h.id')]

    @app.post('/api/held/{held_id}/retry')
    def retry(held_id: int, con=Depends(get_db), user=Depends(manager)):
        row = con.execute('SELECT * FROM held WHERE id=?', (held_id,)).fetchone()
        if not row:
            raise HTTPException(404, 'غير موجودة')
        data = json.loads(row['payload'])
        for item_row in data['rows']:  # JSON يحوّل أرقام المكوّنات إلى نصوص
            if item_row.get('components'):
                item_row['components'] = {int(k): v for k, v in item_row['components'].items()}
        return core.sync_sale(con, row['user_id'], data)

    @app.get('/sw.js')
    def service_worker():
        return FileResponse(Path(__file__).parent / 'web' / 'sw.js', media_type='text/javascript')

    @app.get('/api/docs')
    def list_docs(type: Literal['sale', 'purchase', 'voucher'] = 'sale', con=Depends(get_db), user=Depends(current)):
        if type != 'sale' and user['role'] != 'manager':
            raise HTTPException(403, 'تحتاج صلاحية المدير')
        types = ('receipt', 'payment', 'expense', 'drawing', 'exchange') if type == 'voucher' else (type,)
        marks = ','.join('?' * len(types))
        return [dict(r) for r in con.execute(
            f'SELECT d.id,d.type,d.total,d.paid,d.currency,d.fx_total,d.fx_paid,d.memo,d.created,d.voided_by,p.name AS party FROM docs d '
            f'LEFT JOIN parties p ON p.id=d.party_id WHERE d.type IN ({marks}) ORDER BY d.id DESC LIMIT 100', types)]

    @app.get('/api/docs/{doc_id}')
    def get_doc(doc_id: int, con=Depends(get_db), user=Depends(current)):
        doc = con.execute('SELECT d.id,d.type,d.party_id,p.name AS party,d.total,d.paid,d.currency,d.fx_total,d.fx_paid,d.created,d.memo,d.voided_by FROM docs d '
                          'LEFT JOIN parties p ON p.id=d.party_id WHERE d.id=?', (doc_id,)).fetchone()
        allowed = ('sale', 'sale_return', 'purchase', 'purchase_return') if user['role'] == 'manager' else ('sale',)
        if not doc or doc['type'] not in allowed:
            raise HTTPException(404, 'الفاتورة غير موجودة')
        lines = con.execute('SELECT l.id,l.item_id,i.name,i.kind,i.unit,l.qty,l.amount,l.ret_qty,l.details FROM lines l '
                            'JOIN items i ON i.id=l.item_id WHERE doc_id=? ORDER BY l.id', (doc_id,)).fetchall()
        return {**dict(doc), 'lines': [dict(x) for x in lines]}

    @app.post('/api/purchase-returns')
    def purchase_return(body: PurchaseReturn, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.purchase_return, user['id'], **dump(body))

    @app.post('/api/stocktake')
    def stocktake(body: Stocktake, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.stocktake, user['id'], [(c.item_id, c.qty) for c in body.counts])

    @app.post('/api/cash-count')
    def cash_count(body: CashCount, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.cash_count, user['id'], body.counted, body.currency)

    @app.post('/api/journal')
    def journal(body: Entry, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.manual_entry, user['id'], [(r.account, r.debit, r.credit) for r in body.rows], body.memo)

    @app.get('/api/ledger')
    def ledger(account: str, party_id: Optional[int] = None, currency: Optional[str] = None,
               con=Depends(get_db), user=Depends(manager)):
        return core.ledger(con, account, party_id, currency)

    @app.get('/api/users')
    def users(con=Depends(get_db), user=Depends(manager)):
        return [dict(r) for r in con.execute('SELECT id,name,role FROM users ORDER BY id')]

    @app.get('/api/dashboard')
    def dashboard(con=Depends(get_db), user=Depends(current)):
        today = con.execute("SELECT date('now','+3 hours')").fetchone()[0]
        sales = con.execute("SELECT COALESCE(SUM(total),0) FROM docs WHERE type='sale' AND voided_by IS NULL AND date(created)=?", (today,)).fetchone()[0]
        out = {'today': today, 'sales': sales}
        if user['role'] == 'manager':
            foreign = {r['currency']: r['amount'] for r in con.execute(
                'SELECT currency, SUM(fx) AS amount FROM journal WHERE account=? AND currency IS NOT NULL '
                'GROUP BY currency HAVING SUM(fx)<>0', (core.CASH,))}
            out.update(cash=core.on_hand(con), foreign_cash=foreign, profit=core.statements(con, today, today)['net_profit'])
        return out

    @app.get('/api/backup')
    def backup(con=Depends(get_db), user=Depends(manager)):
        folder = tempfile.mkdtemp()
        target = os.path.join(folder, 'backup.db')
        copy = sqlite3.connect(target)
        con.backup(copy)
        copy.execute('DELETE FROM sessions')
        copy.commit()
        copy.close()
        return FileResponse(target, filename='shop-backup.db', background=BackgroundTask(shutil.rmtree, folder))

    @app.post('/api/returns')
    def sale_return(body: Return, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.sale_return, user['id'], **dump(body))

    @app.post('/api/vouchers')
    def voucher(body: Voucher, con=Depends(get_db), user=Depends(current)):
        if body.type != 'receipt' and user['role'] != 'manager':
            raise HTTPException(403, 'تحتاج صلاحية المدير')
        return write(con, core.voucher, user['id'], body.type, body.amount, body.party_id, body.memo, body.currency)

    @app.get('/api/reports/trial-balance')
    def trial(start: Optional[str] = None, end: Optional[str] = None, con=Depends(get_db), user=Depends(manager)):
        return core.trial_balance(con, start, end)

    @app.get('/api/reports/statements')
    def statements(start: Optional[str] = None, end: Optional[str] = None, con=Depends(get_db), user=Depends(manager)):
        return core.statements(con, start, end)

    app.mount('/static', StaticFiles(directory=Path(__file__).parent / 'web'), name='static')
    return app
