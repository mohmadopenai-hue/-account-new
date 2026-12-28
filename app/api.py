"""واجهة HTTP يستخدمها موقع الويب وتطبيق الأندرويد معاً."""
import base64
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
import pydantic
from pydantic import BaseModel
from pydantic import Field as _Field


def Field(*args, **kwargs):
    if 'regex' in kwargs and not pydantic.VERSION.startswith('1.'):
        kwargs['pattern'] = kwargs.pop('regex')
    return _Field(*args, **kwargs)

from starlette.background import BackgroundTask
from starlette.staticfiles import StaticFiles

from . import core, db, excel, mail

MAX = 10**12

# صلاحيات المستخدم غير المدير. المدير يملكها كلها.
PERMS = {'sale': 'البيع', 'credit': 'البيع الآجل', 'discount': 'الخصم', 'invoices': 'عرض الفواتير',
         'returns': 'مرتجع المبيعات', 'void': 'إلغاء الفواتير', 'purchases': 'المشتريات والموردون',
         'items': 'الأصناف والمخازن والجرد', 'parties': 'تعديل العملاء وكشوفاتهم', 'receipts': 'سند القبض',
         'vouchers': 'الصرف والمحافظ والمصارفة', 'reports': 'التقارير والأرباح', 'accounting': 'القيود والأرصدة الافتتاحية',
         'settings': 'إعدادات المحل والعملات'}
CASHIER = ['sale', 'credit', 'invoices', 'receipts']


def perms_of(user):
    if user['role'] == 'manager':
        return set(PERMS)
    return set(CASHIER if user['perms'] is None else filter(None, user['perms'].split(',')))


def need_perm(user, *names):
    if not perms_of(user) & set(names):
        raise HTTPException(403, 'لا تملك صلاحية: ' + PERMS[names[0]])


def dump(model):
    """يعمل مع pydantic 2 على الخادم، ومع pydantic 1 داخل الهاتف."""
    return model.model_dump() if hasattr(model, 'model_dump') else model.dict()


def hash_pin(pin, salt):
    return hashlib.pbkdf2_hmac('sha256', pin.encode(), salt, 200_000)


def create_user(con, name, pin, role):
    core.need(len(pin) >= 4, 'الرمز 4 خانات على الأقل')
    salt = secrets.token_bytes(16)
    new = con.execute('INSERT INTO users(name,salt,pin_hash,role) VALUES(?,?,?,?)',
                       (name, salt, hash_pin(pin, salt), role)).lastrowid
    if role == 'cashier':
        db.add_box(con, new, name)
    return new


class Login(BaseModel):
    name: str
    pin: str = Field(max_length=64)
    remember: bool = False


class DeviceLogin(BaseModel):
    token: str = Field(min_length=20, max_length=100)


class NewUser(Login):
    role: Literal['manager', 'cashier']
    perms: Optional[list[str]] = None
    email: str = Field('', max_length=120)


class UserDetails(BaseModel):
    role: Literal['manager', 'cashier']
    perms: list[str] = []
    pin: str = Field('', max_length=64)
    email: Optional[str] = Field(None, max_length=120)
    active: Optional[bool] = None


class MailSettings(BaseModel):
    email: str = Field('', max_length=120)
    password: str = Field('', max_length=100)  # فارغة = دون تغيير
    to: str = Field('', max_length=120)
    auto: bool = False
    hour: int = Field(20, ge=0, le=23)
    times: int = Field(1, ge=1, le=24)


class BackupMail(BaseModel):
    auto: bool = False


class RecoverStart(BaseModel):
    name: str = Field(max_length=60)


class RecoverFinish(RecoverStart):
    code: str = Field(max_length=10)
    pin: str = Field(max_length=64)


class Barcode(BaseModel):
    barcode: str = Field(min_length=1, max_length=64)


class NewParty(BaseModel):
    kind: Literal['customer', 'supplier']
    name: str = Field(min_length=1)
    phone: Optional[str] = None
    credit_limit: int = Field(0, ge=0, le=MAX)


class PartyDetails(BaseModel):
    name: str = Field(min_length=1)
    phone: Optional[str] = None
    credit_limit: int = Field(0, ge=0, le=MAX)


class Name(BaseModel):
    name: str = Field(min_length=1, max_length=60)


class Transfer(BaseModel):
    item_id: int
    source: int
    target: int
    qty: int = Field(gt=0, le=MAX)


class Code(BaseModel):
    code: str = Field(max_length=64)
    label: str = Field('', max_length=40)


class Upload(BaseModel):
    data: str = Field(max_length=8_000_000)  # base64


class NewItem(BaseModel):
    extra: Optional[list[Code]] = None
    name: str = Field(min_length=1)
    unit: str = Field(min_length=1)
    price: int = Field(ge=0, le=MAX)
    category: Optional[str] = Field(None, max_length=60)
    buy_price: int = Field(0, ge=0, le=MAX)
    barcode: Optional[str] = Field(None, max_length=64)
    pack_size: int = Field(0, ge=0, le=100_000)
    pack_price: int = Field(0, ge=0, le=MAX)
    pack_barcode: Optional[str] = Field(None, max_length=64)
    min_qty: int = Field(0, ge=0, le=MAX)
    qty: int = Field(0, ge=0, le=MAX)
    expiry: Optional[str] = Field(None, max_length=10)
    warehouse_id: int = 1


class Frozen(BaseModel):
    frozen: bool = True


class ItemDetails(BaseModel):
    extra: Optional[list[Code]] = None
    name: Optional[str] = Field(None, min_length=1, max_length=120)
    price: int = Field(ge=0, le=MAX)
    barcode: Optional[str] = Field(None, max_length=64)
    pack_size: int = Field(0, ge=0, le=100_000)
    pack_price: int = Field(0, ge=0, le=MAX)
    pack_barcode: Optional[str] = Field(None, max_length=64)
    min_qty: int = Field(0, ge=0, le=MAX)
    category: Optional[str] = Field(None, max_length=60)
    buy_price: Optional[int] = Field(None, ge=0, le=MAX)


class VoidSale(BaseModel):
    reason: str = Field(min_length=1, max_length=200)


class Shop(BaseModel):
    name: str = Field('', max_length=80)
    phone: str = Field('', max_length=40)
    address: str = Field('', max_length=120)
    footer: str = Field('', max_length=200)
    logo: str = Field('', max_length=400_000, regex=r'^(data:image/(png|jpeg);base64,[A-Za-z0-9+/=]+)?$')
    watermark: str = Field('', max_length=1)
    negative: str = Field('', max_length=1)  # السماح بالبيع بالسالب
    color: str = Field('', regex=r'^(#[0-9a-fA-F]{6})?$')
    font: str = Field('', regex=r'^(cairo|tajawal|almarai|system)?$')
    size: str = Field('', regex=r'^(14|16|18|20)?$')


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
    source_wallet: Optional[int] = None
    target_wallet: Optional[int] = None
    received: int = Field(gt=0, le=MAX)
    memo: Optional[str] = None


class WalletMoney(BaseModel):
    wallet_id: int
    currency: Optional[str] = None
    amount: int = Field(gt=0, le=MAX)


class Opening(BaseModel):
    cash: int = Field(0, ge=0, le=MAX)
    items: list[StockRow] = []
    customers: list[PartyAmount] = []
    suppliers: list[PartyAmount] = []
    foreign_cash: list[Money] = []
    wallet_cash: list[WalletMoney] = []


class Purchase(BaseModel):
    supplier_id: int
    rows: list[StockRow]
    paid: int = Field(ge=0, le=MAX)
    freight: int = Field(0, ge=0, le=MAX)
    currency: Optional[str] = None
    wallet_id: Optional[int] = None
    warehouse_id: int = 1
    expiry: list[Optional[str]] = []
    note: Optional[str] = Field(None, max_length=300)


class SaleRow(BaseModel):
    item_id: int
    qty: int = Field(gt=0, le=10**9)
    components: Optional[dict[int, int]] = None
    pack: bool = False
    variant: Optional[str] = Field(None, max_length=60)


class Sale(BaseModel):
    rows: list[SaleRow]
    paid: Optional[int] = Field(None, ge=0, le=MAX)
    customer_id: Optional[int] = None
    discount: int = Field(0, ge=0, le=MAX)
    client_ref: Optional[str] = Field(None, max_length=64)
    currency: Optional[str] = None
    wallet_id: Optional[int] = None
    warehouse_id: int = 1
    note: Optional[str] = Field(None, max_length=300)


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
    warehouse_id: int = 1


class CashCount(BaseModel):
    counted: int = Field(ge=0, le=MAX)
    currency: Optional[str] = None
    wallet_id: Optional[int] = None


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
    wallet_id: Optional[int] = None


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
        row = con.execute('SELECT u.id,u.name,u.role,u.perms FROM sessions s JOIN users u ON u.id=s.user_id '
                          'WHERE token_hash=? AND expires>? AND u.active=1', (digest, time.time())).fetchone()
        if not row:
            raise HTTPException(401, 'سجّل الدخول')
        return row

    def manager(user=Depends(current)):
        if user['role'] != 'manager':
            raise HTTPException(403, 'تحتاج صلاحية المدير')
        return user

    def allow(*names):
        def check(user=Depends(current)):
            need_perm(user, *names)
            return user
        return check

    @app.exception_handler(core.Rejected)
    def rejected(request: Request, exc):
        return JSONResponse({'detail': str(exc)}, status_code=400)

    def check_sale(user, body):
        if body.discount:
            need_perm(user, 'discount')
        if body.paid is not None and body.customer_id is not None:
            need_perm(user, 'credit')

    def box_of(con, user):
        """صندوق المستخدم؛ المدير يعمل على الصندوق الرئيسي."""
        if user['role'] == 'manager':
            return None
        row = con.execute('SELECT id FROM wallets WHERE user_id=?', (user['id'],)).fetchone()
        return row['id'] if row else None

    def wallet_for(con, user, wallet):
        if wallet is None:
            return box_of(con, user)
        owner = con.execute('SELECT user_id FROM wallets WHERE id=?', (wallet,)).fetchone()
        if owner and owner['user_id'] not in (None, user['id']) and user['role'] != 'manager':
            raise HTTPException(403, 'هذا صندوق مستخدم آخر')
        return wallet

    def write(con, fn, *args, **kwargs):
        with db.transaction(con):
            return {'id': fn(con, *args, **kwargs)}

    @app.get('/')
    def home():
        return FileResponse(Path(__file__).parent / 'web' / 'index.html')

    def digest(token):
        return hashlib.sha256(token.encode()).hexdigest()

    def open_session(con, user_id, hours):
        token = secrets.token_urlsafe(32)
        con.execute('INSERT INTO sessions VALUES(?,?,?)', (digest(token), user_id, time.time() + hours * 3600))
        return token

    def forget(con, user_id):
        """تغيير الرمز يُخرج المستخدم من كل الأجهزة ويلغي دخوله بالبصمة."""
        for table in ('sessions', 'remembered'):
            con.execute(f'DELETE FROM {table} WHERE user_id=?', (user_id,))

    @app.post('/api/device-token')
    def device_token(con=Depends(get_db), user=Depends(current)):
        token = secrets.token_urlsafe(32)
        with db.transaction(con):
            con.execute('DELETE FROM remembered WHERE expires<?', (time.time(),))
            con.execute('INSERT INTO remembered VALUES(?,?,?)', (digest(token), user['id'], time.time() + 180 * 86400))
        return {'token': token}

    @app.post('/api/login/device')
    def device_login(body: DeviceLogin, con=Depends(get_db)):
        with db.transaction(con):
            user = con.execute('SELECT u.* FROM remembered r JOIN users u ON u.id=r.user_id WHERE r.token_hash=? AND r.expires>? AND u.active=1',
                               (digest(body.token), time.time())).fetchone()
            if not user:
                raise HTTPException(401, 'انتهى دخول البصمة؛ ادخل بالرمز السري')
            token = open_session(con, user['id'], 12)
        return {'token': token, 'name': user['name'], 'role': user['role'], 'perms': sorted(perms_of(user))}

    @app.post('/api/login')
    def login(body: Login, con=Depends(get_db)):
        with db.transaction(con):
            user = con.execute('SELECT * FROM users WHERE name=?', (body.name,)).fetchone()
            ok = False
            if user and user['active'] and user['locked_until'] <= time.time():
                ok = secrets.compare_digest(hash_pin(body.pin, user['salt']), user['pin_hash'])
                fails = 0 if ok else user['fails'] + 1
                lock = time.time() + 900 if fails >= 5 else 0
                con.execute('UPDATE users SET fails=?, locked_until=? WHERE id=?', (0 if lock else fails, lock, user['id']))
            if ok:
                token = open_session(con, user['id'], 30 * 24 if body.remember else 12)
        if not ok:  # خارج المعاملة حتى تُحفظ المحاولة الخاطئة
            raise HTTPException(401, 'بيانات غير صحيحة أو الحساب مقفل مؤقتاً')
        return {'token': token, 'role': user['role'], 'perms': sorted(perms_of(user))}

    @app.post('/api/users')
    def add_user(body: NewUser, con=Depends(get_db), user=Depends(manager)):
        with db.transaction(con):
            core.need(not con.execute('SELECT 1 FROM users WHERE name=?', (body.name,)).fetchone(), 'الاسم مستخدم')
            new = create_user(con, body.name, body.pin, body.role)
            con.execute('UPDATE users SET email=? WHERE id=?', (mail.clean_address(body.email) or None, new))
            if body.perms is not None:
                con.execute('UPDATE users SET perms=? WHERE id=?', (','.join(p for p in body.perms if p in PERMS), new))
            return {'id': new}

    @app.post('/api/users/{user_id}')
    def set_user(user_id: int, body: UserDetails, con=Depends(get_db), user=Depends(manager)):
        core.need(user_id != user['id'] or body.role == 'manager', 'لا يمكنك إلغاء صلاحية المدير عن نفسك')
        with db.transaction(con):
            core.need(con.execute('UPDATE users SET role=?, perms=? WHERE id=?',
                                  (body.role, ','.join(p for p in body.perms if p in PERMS), user_id)).rowcount, 'غير موجود')
            if body.email is not None:
                con.execute('UPDATE users SET email=? WHERE id=?', (mail.clean_address(body.email) or None, user_id))
            if body.active is not None:
                core.need(body.active or user_id != user['id'], 'لا يمكنك إيقاف حسابك')
                con.execute('UPDATE users SET active=? WHERE id=?', (int(body.active), user_id))
                if not body.active:
                    forget(con, user_id)
            if body.role == 'cashier':
                db.add_box(con, user_id, con.execute('SELECT name FROM users WHERE id=?', (user_id,)).fetchone()[0])
            if body.pin:
                core.need(len(body.pin) >= (6 if body.role == 'manager' else 4), 'الرمز قصير')
                salt = secrets.token_bytes(16)
                con.execute('UPDATE users SET salt=?, pin_hash=?, fails=0, locked_until=0 WHERE id=?',
                            (salt, hash_pin(body.pin, salt), user_id))
                forget(con, user_id)
        return {'id': user_id}

    # ---------- البريد: النسخ الاحتياطي واسترجاع الدخول ----------
    codes = {}  # user_id: (بصمة الرمز، وقت الإرسال، المحاولات). في الذاكرة فقط

    @app.get('/api/mail')
    def mail_settings(user=Depends(manager)):
        config = mail.load(path)
        return {'email': config.get('email', ''), 'to': config.get('to', ''), 'auto': config.get('auto', False),
                'hour': config.get('hour', 20), 'times': config.get('times', 1), 'error': config.get('error', ''),
                'last': config.get('last'), 'configured': mail.configured(config)}

    @app.post('/api/mail')
    def save_mail(body: MailSettings, user=Depends(manager)):
        old = mail.load(path)
        email = mail.clean_address(body.email)
        password = mail.clean_password(body.password)
        if not password and email == old.get('email'):
            password = old.get('password', '')
        core.need(not email or password, 'أدخل كلمة مرور التطبيق')
        mail.save(path, {'email': email, 'password': password, 'to': mail.clean_address(body.to), 'auto': body.auto,
                         'hour': body.hour, 'times': body.times, 'last': old.get('last')})
        return {'ok': True}

    @app.post('/api/backup/email')
    def email_backup(body: BackupMail, user=Depends(current)):
        # الموعد المجدول يعمل أياً كان المستخدم الداخل؛ والإرسال الفوري للمدير
        if body.auto:
            return {'sent': mail.backup_if_due(path)}
        manager(user)
        return {'sent': True, 'to': mail.backup_now(path)}

    @app.post('/api/recover/start')
    def recover_start(body: RecoverStart, con=Depends(get_db)):
        user = con.execute('SELECT id,email FROM users WHERE name=?', (body.name.strip(),)).fetchone()
        core.need(user, 'لا يوجد مستخدم بهذا الاسم')
        config = mail.load(path)
        core.need(mail.configured(config), 'لم يُضبط بريد الإرسال في هذا الهاتف؛ يضبطه المدير من «النسخ الاحتياطي»')
        to = user['email'] or mail.recipient(config)  # دون بريد خاص يصل الرمز إلى بريد المحل
        sent = codes.get(user['id'])
        core.need(not sent or time.time() - sent[1] >= 60, 'أُرسل رمز قبل قليل؛ انتظر دقيقة')
        code = f'{secrets.randbelow(10**6):06d}'
        mail.send(config, to, f'رمز استرجاع الدخول: {body.name.strip()}',
                  f'رمز التحقق: {code}\nصالح لعشر دقائق. إن لم تطلبه فتجاهل الرسالة.')
        codes[user['id']] = (hashlib.sha256(code.encode()).hexdigest(), time.time(), 0)
        name, _, domain = to.partition('@')
        return {'ok': True, 'to': f'{name[:2]}***@{domain}'}

    @app.post('/api/recover/finish')
    def recover_finish(body: RecoverFinish, con=Depends(get_db)):
        user = con.execute('SELECT id,role FROM users WHERE name=?', (body.name.strip(),)).fetchone()
        sent = codes.get(user['id']) if user else None
        core.need(sent and time.time() - sent[1] < 600 and sent[2] < 5, 'انتهت صلاحية الرمز؛ اطلب رمزاً جديداً')
        codes[user['id']] = (sent[0], sent[1], sent[2] + 1)
        core.need(secrets.compare_digest(hashlib.sha256(body.code.strip().encode()).hexdigest(), sent[0]), 'رمز التحقق غير صحيح')
        short = 6 if user['role'] == 'manager' else 4
        core.need(len(body.pin) >= short, f'الرمز الجديد {short} خانات على الأقل')
        salt = secrets.token_bytes(16)
        with db.transaction(con):
            con.execute('UPDATE users SET salt=?, pin_hash=?, fails=0, locked_until=0 WHERE id=?',
                        (salt, hash_pin(body.pin, salt), user['id']))
            forget(con, user['id'])
        del codes[user['id']]
        return {'ok': True}

    @app.get('/api/me')
    def me(user=Depends(current)):
        return {'role': user['role'], 'perms': sorted(perms_of(user))}

    @app.get('/api/perms')
    def perm_names(user=Depends(current)):
        return {'all': PERMS, 'cashier': CASHIER}

    @app.post('/api/items/{item_id}/barcode')
    def set_barcode(item_id: int, body: Barcode, con=Depends(get_db), user=Depends(allow('items'))):
        core.code_free(con, body.barcode, item_id)
        core.need(con.execute('UPDATE items SET barcode=? WHERE id=?', (body.barcode, item_id)).rowcount, 'غير موجود')
        return {'id': item_id}

    @app.get('/api/report')
    def report(start: str, end: str, con=Depends(get_db), user=Depends(allow('reports'))):
        return core.report(con, start, end)
    @app.post('/api/parties')
    def add_party(body: NewParty, con=Depends(get_db), user=Depends(current)):
        return {'id': con.execute('INSERT INTO parties(kind,name,phone,credit_limit) VALUES(?,?,?,?)',
                                  (body.kind, body.name, body.phone, body.credit_limit)).lastrowid}

    @app.post('/api/parties/{party_id}')
    def set_party(party_id: int, body: PartyDetails, con=Depends(get_db), user=Depends(allow('parties'))):
        core.need(con.execute('UPDATE parties SET name=?, phone=?, credit_limit=? WHERE id=?',
                              (body.name, body.phone, body.credit_limit, party_id)).rowcount, 'غير موجود')
        return {'id': party_id}

    def add_name(con, table, name):
        core.need(name.strip() and not con.execute(f'SELECT 1 FROM {table} WHERE name=?', (name.strip(),)).fetchone(), 'الاسم مستخدم')
        return {'id': con.execute(f'INSERT INTO {table}(name) VALUES(?)', (name.strip(),)).lastrowid}

    @app.get('/api/warehouses')
    def warehouses(con=Depends(get_db), user=Depends(current)):
        return [dict(r) for r in con.execute('SELECT id,name FROM warehouses ORDER BY id')]

    @app.post('/api/warehouses')
    def add_warehouse(body: Name, con=Depends(get_db), user=Depends(allow('items'))):
        return add_name(con, 'warehouses', body.name)

    @app.get('/api/wallets')
    def wallets(con=Depends(get_db), user=Depends(current)):
        return [dict(r) for r in con.execute('SELECT id,name,user_id FROM wallets ORDER BY id')]

    @app.post('/api/wallets')
    def add_wallet(body: Name, con=Depends(get_db), user=Depends(allow('vouchers'))):
        return add_name(con, 'wallets', body.name)

    @app.post('/api/transfer')
    def transfer(body: Transfer, con=Depends(get_db), user=Depends(allow('items'))):
        return write(con, core.transfer, user['id'], body.item_id, body.source, body.target, body.qty)

    @app.get('/api/expiring')
    def expiring(days: int = 30, con=Depends(get_db), user=Depends(current)):
        return core.expiring(con, max(0, min(days, 3650)))

    @app.get('/api/parties')
    def parties(kind: Literal['customer', 'supplier'], con=Depends(get_db), user=Depends(current)):
        if kind == 'supplier':
            need_perm(user, 'purchases', 'vouchers', 'accounting')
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
    def save_currency(body: Currency, con=Depends(get_db), user=Depends(allow('settings'))):
        con.execute('INSERT INTO currencies VALUES(?,?,?) ON CONFLICT(code) DO UPDATE SET name=excluded.name, rate=excluded.rate',
                    (body.code.upper(), body.name, body.rate))
        return body

    @app.post('/api/exchange')
    def exchange(body: Exchange, con=Depends(get_db), user=Depends(allow('vouchers'))):
        data = dump(body)
        data['source_wallet'] = wallet_for(con, user, data.get('source_wallet'))
        data['target_wallet'] = wallet_for(con, user, data.get('target_wallet'))
        return write(con, core.exchange, user['id'], **data)

    @app.get('/api/items')
    def items(con=Depends(get_db), user=Depends(current)):
        out = []
        for i in con.execute('SELECT * FROM items ORDER BY id').fetchall():
            row = {k: i[k] for k in ('id', 'name', 'unit', 'kind', 'price', 'qty', 'allow_edit', 'note',
                                     'barcode', 'pack_size', 'pack_price', 'pack_barcode', 'min_qty', 'category', 'frozen')}
            places = [w[0] for w in con.execute('SELECT id FROM warehouses')]
            if i['kind'] == 'stock':
                row['stocks'] = {w: core.stock_at(con, i['id'], w) for w in places}
            if i['kind'] == 'composite':
                row['available'] = core.available(con, i['id'])
                row['available_in'] = {w: core.available(con, i['id'], w) for w in places}
                row['components'] = [dict(c) for c in con.execute(
                    'SELECT r.component_id, x.name, x.unit, r.qty, r.extra_price FROM recipe r '
                    'JOIN items x ON x.id=r.component_id WHERE r.item_id=?', (i['id'],))]
            row['extra'] = [dict(c) for c in con.execute('SELECT code,label FROM barcodes WHERE item_id=? ORDER BY rowid', (i['id'],))]
            if perms_of(user) & {'items', 'purchases', 'reports'}:
                row['stock_value'] = i['value']
                row['buy_price'] = i['buy_price']
            out.append(row)
        return out

    @app.post('/api/items')
    def add_item(body: NewItem, con=Depends(get_db), user=Depends(allow('items'))):
        return write(con, core.add_item, **dump(body), user=user['id'])

    @app.get('/api/import/template')
    def import_template(user=Depends(allow('items'))):
        return {'data': base64.b64encode(excel.template()).decode()}

    @app.post('/api/import/items')
    def import_items(body: Upload, con=Depends(get_db), user=Depends(allow('items'))):
        try:
            data = base64.b64decode(body.data, validate=True)
        except ValueError:
            raise HTTPException(400, 'ملف غير صالح')
        with db.transaction(con):
            return excel.import_items(con, user['id'], data)

    @app.post('/api/items/{item_id}')
    def set_item(item_id: int, body: ItemDetails, con=Depends(get_db), user=Depends(allow('items'))):
        return write(con, core.set_item, item_id, **dump(body))

    @app.post('/api/items/{item_id}/freeze')
    def freeze_item(item_id: int, body: Frozen, con=Depends(get_db), user=Depends(allow('items'))):
        return write(con, core.freeze_item, item_id, body.frozen)

    @app.post('/api/items/{item_id}/delete')
    def delete_item(item_id: int, con=Depends(get_db), user=Depends(allow('items'))):
        return write(con, core.delete_item, item_id)

    @app.post('/api/sales/{doc_id}/void')
    def void_sale(doc_id: int, body: VoidSale, con=Depends(get_db), user=Depends(allow('void'))):
        return write(con, core.void_sale, user['id'], doc_id, body.reason)

    @app.get('/api/settings')
    def settings(con=Depends(get_db), user=Depends(current)):
        return {**dump(Shop()), **dict(con.execute('SELECT key,value FROM settings').fetchall())}

    @app.post('/api/settings')
    def save_settings(body: Shop, con=Depends(get_db), user=Depends(allow('settings'))):
        with db.transaction(con):
            con.executemany('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
                            list(dump(body).items()))
        return body

    @app.post('/api/composites')
    def add_composite(body: NewComposite, con=Depends(get_db), user=Depends(allow('items'))):
        return write(con, core.add_composite, body.name, body.price, [dump(c) for c in body.components], body.allow_edit)

    @app.post('/api/opening')
    def opening(body: Opening, con=Depends(get_db), user=Depends(allow('accounting'))):
        return write(con, core.opening, user['id'], body.cash,
                     [(r.item_id, r.qty, r.value) for r in body.items],
                     [(p.party_id, p.amount, p.currency) for p in body.customers],
                     [(p.party_id, p.amount, p.currency) for p in body.suppliers],
                     [(m.currency, m.amount) for m in body.foreign_cash],
                     [(m.wallet_id, m.currency, m.amount) for m in body.wallet_cash])

    @app.post('/api/purchases')
    def purchase(body: Purchase, con=Depends(get_db), user=Depends(allow('purchases'))):
        return write(con, core.purchase, user['id'], body.supplier_id,
                     [(r.item_id, r.qty, r.value) for r in body.rows], body.paid, body.freight, body.currency,
                     wallet_for(con, user, body.wallet_id), body.warehouse_id, dict(enumerate(body.expiry)), body.note)

    @app.post('/api/sales')
    def sale(body: Sale, con=Depends(get_db), user=Depends(allow('sale'))):
        check_sale(user, body)
        return write(con, core.sale, user['id'], [dump(r) for r in body.rows],
                     body.paid, body.customer_id, body.discount, body.client_ref,
                     currency=body.currency, wallet=wallet_for(con, user, body.wallet_id), warehouse_id=body.warehouse_id, note=body.note)

    @app.post('/api/sync')
    def sync(body: OfflineSale, con=Depends(get_db), user=Depends(allow('sale'))):
        check_sale(user, body)
        data = dump(body)
        data['wallet'] = wallet_for(con, user, data.pop('wallet_id'))
        return core.sync_sale(con, user['id'], data)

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
        need_perm(user, {'sale': 'invoices', 'purchase': 'purchases', 'voucher': 'vouchers'}[type])
        types = ('receipt', 'payment', 'expense', 'drawing', 'exchange') if type == 'voucher' else (type,)
        marks = ','.join('?' * len(types))
        return [dict(r) for r in con.execute(
            f'SELECT d.id,d.type,d.total,d.paid,d.currency,d.fx_total,d.fx_paid,d.memo,d.created,d.voided_by,p.name AS party,u.name AS user FROM docs d '
            f'LEFT JOIN users u ON u.id=d.user_id LEFT JOIN parties p ON p.id=d.party_id WHERE d.type IN ({marks}) ORDER BY d.id DESC LIMIT 100', types)]

    @app.get('/api/docs/{doc_id}')
    def get_doc(doc_id: int, con=Depends(get_db), user=Depends(current)):
        doc = con.execute('SELECT d.id,d.type,d.rate,d.party_id,p.name AS party,p.phone,d.wallet_id,w.name AS wallet,h.name AS warehouse,d.total,d.paid,d.currency,d.fx_total,d.fx_paid,d.created,d.memo,d.note,d.voided_by,u.name AS user FROM docs d LEFT JOIN users u ON u.id=d.user_id '
                          'LEFT JOIN parties p ON p.id=d.party_id LEFT JOIN wallets w ON w.id=d.wallet_id '
                          'LEFT JOIN warehouses h ON h.id=d.warehouse_id WHERE d.id=?', (doc_id,)).fetchone()
        have = perms_of(user)
        allowed = ('sale', 'sale_return') if have & {'invoices', 'sale', 'returns'} else ()
        if have & {'purchases'}:
            allowed += ('purchase', 'purchase_return')
        if not doc or doc['type'] not in allowed:
            raise HTTPException(404, 'الفاتورة غير موجودة')
        lines = con.execute('SELECT l.id,l.item_id,i.name,i.kind,i.unit,l.qty,l.amount,l.ret_qty,l.details FROM lines l '
                            'JOIN items i ON i.id=l.item_id WHERE doc_id=? ORDER BY l.id', (doc_id,)).fetchall()
        return {**dict(doc), 'lines': [dict(x) for x in lines]}

    @app.post('/api/purchase-returns')
    def purchase_return(body: PurchaseReturn, con=Depends(get_db), user=Depends(allow('purchases'))):
        return write(con, core.purchase_return, user['id'], **dump(body), box=box_of(con, user))

    @app.post('/api/stocktake')
    def stocktake(body: Stocktake, con=Depends(get_db), user=Depends(allow('items'))):
        return write(con, core.stocktake, user['id'], [(c.item_id, c.qty) for c in body.counts], body.warehouse_id)

    @app.post('/api/cash-count')
    def cash_count(body: CashCount, con=Depends(get_db), user=Depends(allow('vouchers'))):
        return write(con, core.cash_count, user['id'], body.counted, body.currency, wallet_for(con, user, body.wallet_id))

    @app.post('/api/journal')
    def journal(body: Entry, con=Depends(get_db), user=Depends(allow('accounting'))):
        return write(con, core.manual_entry, user['id'], [(r.account, r.debit, r.credit) for r in body.rows], body.memo)

    @app.get('/api/ledger')
    def ledger(account: str, party_id: Optional[int] = None, currency: Optional[str] = None,
               con=Depends(get_db), user=Depends(allow('reports', 'parties', 'accounting'))):
        return core.ledger(con, account, party_id, currency)

    @app.get('/api/users')
    def users(con=Depends(get_db), user=Depends(manager)):
        return [{'id': r['id'], 'name': r['name'], 'role': r['role'], 'perms': sorted(perms_of(r)), 'email': r['email'] or '', 'active': bool(r['active'])}
                for r in con.execute('SELECT * FROM users ORDER BY id')]

    @app.get('/api/dashboard')
    def dashboard(con=Depends(get_db), user=Depends(current)):
        today = con.execute("SELECT date('now','+3 hours')").fetchone()[0]
        sales = con.execute("SELECT COALESCE(SUM(total),0) FROM docs WHERE type='sale' AND voided_by IS NULL AND date(created)=?", (today,)).fetchone()[0]
        out = {'today': today, 'sales': sales}
        mine = box_of(con, user)
        if mine:
            out['my_box'] = core.on_hand(con, None, mine)
        have = perms_of(user)
        if have & {'reports', 'vouchers'}:
            foreign = {r['currency']: r['amount'] for r in con.execute(
                'SELECT currency, SUM(fx) AS amount FROM journal WHERE account=? AND currency IS NOT NULL AND wallet IS NULL '
                'GROUP BY currency HAVING SUM(fx)<>0', (core.CASH,))}
            out['wallets'] = [dict(r) for r in con.execute(
                'SELECT w.id, w.name, j.currency, CASE WHEN j.currency IS NULL THEN SUM(j.debit-j.credit) ELSE SUM(j.fx) END AS amount '
                'FROM journal j JOIN wallets w ON w.id=j.wallet WHERE j.account=? GROUP BY w.id, j.currency HAVING amount<>0', (core.CASH,))]
        if 'reports' in have:
            out['profit'] = core.statements(con, today, today)['net_profit']
            out['expenses'] = con.execute('SELECT COALESCE(SUM(j.debit-j.credit),0) FROM journal j JOIN docs d ON d.id=j.doc_id '
                                          'WHERE j.account=? AND date(d.created)=?', (core.EXPENSES, today)).fetchone()[0]
            out['returns'] = con.execute("SELECT COALESCE(SUM(total),0) FROM docs WHERE type='sale_return' AND date(created)=?",
                                         (today,)).fetchone()[0]
            out.update(cash=core.on_hand(con), foreign_cash=foreign)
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
    def sale_return(body: Return, con=Depends(get_db), user=Depends(allow('returns'))):
        return write(con, core.sale_return, user['id'], **dump(body), box=box_of(con, user))

    @app.post('/api/vouchers')
    def voucher(body: Voucher, con=Depends(get_db), user=Depends(current)):
        need_perm(user, *(('receipts', 'vouchers') if body.type == 'receipt' else ('vouchers',)))
        return write(con, core.voucher, user['id'], body.type, body.amount, body.party_id, body.memo, body.currency, wallet_for(con, user, body.wallet_id))

    @app.get('/api/reports/capital')
    def capital(con=Depends(get_db), user=Depends(allow('reports'))):
        return core.capital(con)

    @app.get('/api/boxes')
    def boxes(con=Depends(get_db), user=Depends(manager)):
        out = []
        for w in con.execute('SELECT w.id,w.name,u.name AS user,u.active FROM wallets w JOIN users u ON u.id=w.user_id ORDER BY w.id').fetchall():
            amounts = [dict(r) for r in con.execute('SELECT currency, SUM(CASE WHEN currency IS NULL THEN debit-credit ELSE fx END) AS amount '
                                                   'FROM journal WHERE account=? AND wallet=? GROUP BY currency', (core.CASH, w['id']))]
            out.append({**dict(w), 'amounts': [a for a in amounts if a['amount']]})
        return out

    @app.get('/api/reports/trial-balance')
    def trial(start: Optional[str] = None, end: Optional[str] = None, con=Depends(get_db), user=Depends(allow('reports', 'accounting'))):
        return core.trial_balance(con, start, end)

    @app.get('/api/reports/statements')
    def statements(start: Optional[str] = None, end: Optional[str] = None, con=Depends(get_db), user=Depends(allow('reports'))):
        return core.statements(con, start, end)

    app.mount('/static', StaticFiles(directory=Path(__file__).parent / 'web'), name='static')
    return app
