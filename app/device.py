"""تشغيل البرنامج داخل الهاتف نفسه: خادم محلي على 127.0.0.1، مع النسخ الاحتياطي والاسترجاع."""
import sqlite3
import threading
import time
import traceback

import uvicorn
from fastapi.responses import JSONResponse
from pydantic import Field

from . import core, db, mail
from .api import Login, create_app, create_user
from .setup import demo

_thread = None
_path = None


class Setup(Login):
    demo: bool = False
    email: str = Field('', max_length=120)


def build(path, port):
    app = create_app(path)
    origin = f'http://127.0.0.1:{port}'

    @app.middleware('http')
    async def own_page_only(request, call_next):
        # يمنع أي صفحة في متصفح الهاتف من مخاطبة الخادم المحلي
        if request.headers.get('origin', origin) != origin:
            return JSONResponse({'detail': 'مرفوض'}, status_code=403)
        return await call_next(request)

    def has_users(con):
        return con.execute('SELECT 1 FROM users').fetchone() is not None

    @app.get('/api/setup')
    def setup_needed():
        con = db.connect(path)
        try:
            return {'needed': not has_users(con)}
        finally:
            con.close()

    @app.post('/api/setup')
    def first_manager(body: Setup):
        con = db.connect(path)
        try:
            with db.transaction(con):
                core.need(not has_users(con), 'يوجد مستخدمون بالفعل')
                name = body.name.strip()
                core.need(name and len(body.pin) >= 6, 'الاسم مطلوب، ورمز المدير 6 خانات على الأقل')
                user = create_user(con, name, body.pin, 'manager')
                con.execute('UPDATE users SET email=? WHERE id=?', (mail.clean_address(body.email) or None, user))
                if body.demo:
                    demo(con, user)
        finally:
            con.close()
        return {'ok': True}

    return app


def scheduled_backups(path):
    """يفحص مواعيد النسخ كل دقيقة ما دام البرنامج يعمل."""
    while True:
        time.sleep(60)
        try:
            mail.backup_if_due(path)
        except Exception:  # خطأ عابر لا يوقف الجدولة
            traceback.print_exc()


def start(path, port):
    """يبدأ الخادم مرة واحدة ولا يعود قبل أن يصبح جاهزاً."""
    global _thread, _path
    if _thread and _thread.is_alive():
        return
    _path = path
    server = uvicorn.Server(uvicorn.Config(build(path, port), host='127.0.0.1', port=port,
                                           log_level='warning', loop='asyncio', http='h11', lifespan='off'))
    _thread = threading.Thread(target=server.run, daemon=True)
    _thread.start()
    threading.Thread(target=scheduled_backups, args=(path,), daemon=True).start()
    for _ in range(600):
        if server.started:
            return
        if not _thread.is_alive():
            break
        time.sleep(0.05)
    raise RuntimeError('تعذر تشغيل البرنامج داخل الهاتف')


def backup(target):
    db.snapshot(_path, target)


def restore(source_path):
    """يستبدل البيانات بنسخة احتياطية. يعيد رسالة الخطأ، أو نصاً فارغاً عند النجاح."""
    source = sqlite3.connect(source_path)
    try:
        try:
            ok = source.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
            tables = {r[0] for r in source.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            ok = ok and {'users', 'accounts', 'items', 'docs', 'journal', 'sessions'} <= tables
            ok = ok and source.execute("SELECT 1 FROM users WHERE role='manager'").fetchone() is not None
        except sqlite3.DatabaseError:
            ok = False
        if not ok:
            return 'الملف ليس نسخة احتياطية صالحة'
        backup(_path + '.before-restore')  # للتراجع عند الحاجة
        target = sqlite3.connect(_path, timeout=10)
        try:
            source.backup(target)
            target.execute('DELETE FROM sessions')
            target.commit()
        finally:
            target.close()
        db.init(_path)  # يضيف أعمدة الإصدارات الأحدث
        con = db.connect(_path)
        con.execute('DELETE FROM remembered')
        con.close()
        return ''
    finally:
        source.close()
