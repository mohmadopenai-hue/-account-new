"""واجهة HTTP يستخدمها موقع الويب وتطبيق الأندرويد معاً."""
import hashlib
import os
import secrets
import time
from pathlib import Path
from typing import Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from . import core, db

MAX = 10**12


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


class Opening(BaseModel):
    cash: int = Field(0, ge=0, le=MAX)
    items: list[StockRow] = []
    customers: list[PartyAmount] = []
    suppliers: list[PartyAmount] = []


class Purchase(BaseModel):
    supplier_id: int
    rows: list[StockRow]
    paid: int = Field(ge=0, le=MAX)
    freight: int = Field(0, ge=0, le=MAX)


class SaleRow(BaseModel):
    item_id: int
    qty: int = Field(gt=0, le=10**9)
    components: Optional[dict[int, int]] = None


class Sale(BaseModel):
    rows: list[SaleRow]
    paid: Optional[int] = Field(None, ge=0, le=MAX)
    customer_id: Optional[int] = None
    discount: int = Field(0, ge=0, le=MAX)
    client_ref: Optional[str] = Field(None, max_length=64)


class Return(BaseModel):
    line_id: int
    qty: int = Field(gt=0, le=10**9)
    resellable: bool = True
    refund: Literal['cash', 'account'] = 'cash'
    new_price: Optional[int] = Field(None, gt=0, le=MAX)


class Voucher(BaseModel):
    type: Literal['receipt', 'payment', 'expense', 'drawing']
    amount: int = Field(gt=0, le=MAX)
    party_id: Optional[int] = None
    memo: Optional[str] = None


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
        return [{**dict(p), 'balance': sign * core.balance(con, account, p['id'])}
                for p in con.execute('SELECT * FROM parties WHERE kind=?', (kind,)).fetchall()]

    @app.get('/api/items')
    def items(con=Depends(get_db), user=Depends(current)):
        out = []
        for i in con.execute('SELECT * FROM items ORDER BY id').fetchall():
            row = {k: i[k] for k in ('id', 'name', 'unit', 'kind', 'price', 'qty', 'allow_edit', 'note')}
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

    @app.post('/api/composites')
    def add_composite(body: NewComposite, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.add_composite, body.name, body.price, [c.model_dump() for c in body.components], body.allow_edit)

    @app.post('/api/opening')
    def opening(body: Opening, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.opening, user['id'], body.cash,
                     [(r.item_id, r.qty, r.value) for r in body.items],
                     [(p.party_id, p.amount) for p in body.customers],
                     [(p.party_id, p.amount) for p in body.suppliers])

    @app.post('/api/purchases')
    def purchase(body: Purchase, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.purchase, user['id'], body.supplier_id,
                     [(r.item_id, r.qty, r.value) for r in body.rows], body.paid, body.freight)

    @app.post('/api/sales')
    def sale(body: Sale, con=Depends(get_db), user=Depends(current)):
        if body.discount and user['role'] != 'manager':
            raise HTTPException(403, 'الخصم يحتاج صلاحية المدير')
        return write(con, core.sale, user['id'], [r.model_dump() for r in body.rows],
                     body.paid, body.customer_id, body.discount, body.client_ref)

    @app.get('/api/docs/{doc_id}')
    def get_doc(doc_id: int, con=Depends(get_db), user=Depends(current)):
        doc = con.execute("SELECT id,type,party_id,total,paid,created FROM docs WHERE id=? AND type IN ('sale','sale_return')",
                          (doc_id,)).fetchone()
        if not doc:
            raise HTTPException(404, 'الفاتورة غير موجودة')
        lines = con.execute('SELECT l.id,l.item_id,i.name,l.qty,l.amount,l.ret_qty,l.details FROM lines l '
                            'JOIN items i ON i.id=l.item_id WHERE doc_id=?', (doc_id,)).fetchall()
        return {**dict(doc), 'lines': [dict(x) for x in lines]}

    @app.post('/api/returns')
    def sale_return(body: Return, con=Depends(get_db), user=Depends(manager)):
        return write(con, core.sale_return, user['id'], **body.model_dump())

    @app.post('/api/vouchers')
    def voucher(body: Voucher, con=Depends(get_db), user=Depends(current)):
        if body.type != 'receipt' and user['role'] != 'manager':
            raise HTTPException(403, 'تحتاج صلاحية المدير')
        return write(con, core.voucher, user['id'], body.type, body.amount, body.party_id, body.memo)

    @app.get('/api/reports/trial-balance')
    def trial(con=Depends(get_db), user=Depends(manager)):
        return core.trial_balance(con)

    @app.get('/api/reports/statements')
    def statements(con=Depends(get_db), user=Depends(manager)):
        return core.statements(con)

    return app
