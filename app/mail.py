"""البريد الإلكتروني: النسخ الاحتياطي المجدول ورمز استرجاع الدخول.
إعدادات البريد في ملف مستقل بجوار القاعدة، حتى لا تنتقل كلمة مرور التطبيق داخل النسخ الاحتياطية."""
import json
import os
import re
import smtplib
import socket
import ssl
import tempfile
import threading
import time
import unicodedata
from email.message import EmailMessage
from pathlib import Path

from . import core, db

SERVERS = {'gmail.com': 'smtp.gmail.com', 'googlemail.com': 'smtp.gmail.com', 'yahoo.com': 'smtp.mail.yahoo.com'}
LOCAL_OFFSET = 3 * 3600  # توقيت اليمن
_lock = threading.Lock()


def visible(text):
    """يزيل رموز الاتجاه الخفية التي تدخل مع النسخ واللصق في الهاتف."""
    return ''.join(c for c in (text or '') if unicodedata.category(c) != 'Cf').strip()


def clean_address(text):
    text = visible(text)
    core.need(not text or re.fullmatch(r'[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}', text), 'البريد الإلكتروني غير صحيح')
    return text


def clean_password(text):
    """كلمة مرور التطبيق حروف لاتينية؛ نزيل المسافات وما لا يُرى."""
    text = ''.join(visible(text).split())
    core.need(text.isascii(), 'كلمة مرور التطبيق حروف إنجليزية فقط')
    return text


def load(db_path):
    try:
        with open(db_path + '.mail.json', encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def save(db_path, config):
    target = db_path + '.mail.json'
    with open(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), 'w', encoding='utf-8') as f:
        json.dump(config, f)


def configured(config):
    return bool(config.get('email') and config.get('password'))


def context():
    try:
        import certifi
    except ImportError:
        return ssl.create_default_context()
    return ssl.create_default_context(cafile=certifi.where())


def deliver(host, config, message):
    """المنفذ 465 أولاً، ثم 587 لأن بعض الشبكات تحجب أحدهما."""
    try:
        with smtplib.SMTP_SSL(host, 465, timeout=20, context=context()) as server:
            server.login(config['email'], config['password'])
            server.send_message(message)
    except (smtplib.SMTPAuthenticationError, ssl.SSLCertVerificationError, socket.gaierror):
        raise
    except (OSError, smtplib.SMTPException):
        with smtplib.SMTP(host, 587, timeout=20) as server:
            server.starttls(context=context())
            server.login(config['email'], config['password'])
            server.send_message(message)


def send(config, to, subject, text, attachment=None):
    """attachment: (اسم الملف، المحتوى)."""
    core.need(configured(config), 'لم يُضبط بريد الإرسال في هذا الهاتف (الإعدادات ← النسخ الاحتياطي)')
    host = SERVERS.get(config['email'].rsplit('@', 1)[-1].lower())
    core.need(host, 'بريد الإرسال يجب أن يكون Gmail أو Yahoo')
    try:
        message = EmailMessage()
        message['From'], message['To'], message['Subject'] = config['email'], to, subject
        message.set_content(text)
        if attachment:
            message.add_attachment(attachment[1], maintype='application', subtype='octet-stream', filename=attachment[0])
        deliver(host, config, message)
    except smtplib.SMTPAuthenticationError:
        raise core.Rejected('رفض البريد الدخول. استخدم «كلمة مرور التطبيق» وليس كلمة مرور البريد')
    except ssl.SSLCertVerificationError:
        raise core.Rejected('تعذر التحقق من أمان الاتصال. تأكد من تاريخ الهاتف وأوقف تطبيقات VPN')
    except socket.gaierror:
        raise core.Rejected('لا يوجد اتصال بالإنترنت (تعذر الوصول إلى خادم البريد)')
    except (TimeoutError, ConnectionError) as error:
        raise core.Rejected(f'الشبكة تمنع الاتصال بخادم البريد. جرّب شبكة أخرى أو أوقف VPN ({type(error).__name__})')
    except Exception as error:  # يظهر السبب بدل رسالة «لا يوجد اتصال» المضللة
        raise core.Rejected(f'تعذر الإرسال: {type(error).__name__} {str(error)[:120]}')


# ---------- النسخ الاحتياطي ----------
def recipient(config):
    return config.get('to') or config.get('email')


def backup_now(path):
    config = load(path)
    core.need(configured(config), 'احفظ إعدادات البريد أولاً')
    with tempfile.TemporaryDirectory() as folder:
        target = os.path.join(folder, 'backup.db')
        db.snapshot(path, target)
        data = Path(target).read_bytes()
    stamp = time.strftime('%Y-%m-%d %H:%M', time.gmtime(time.time() + LOCAL_OFFSET))
    send(config, recipient(config), f'نسخة احتياطية — روعة {stamp}',
         'النسخة مرفقة. للاسترجاع: احفظ الملف في الهاتف ثم «استرجاع نسخة». الملف يحوي كل بيانات المحل، فلا تشاركه.',
         (f"rawa-backup-{stamp.replace(' ', '-').replace(':', '')}.db", data))
    save(path, {**load(path), 'last': time.time(), 'error': ''})
    return recipient(config)


def last_slot(config, now):
    """آخر موعد مجدول قبل الآن: يبدأ من الساعة المحددة ويتكرر بالتساوي خلال اليوم."""
    step = 86400 / max(1, min(24, config.get('times') or 1))
    first = (config.get('hour', 20) % 24) * 3600 - LOCAL_OFFSET
    return first + ((now - first) // step) * step


def backup_if_due(path):
    """يُستدعى دورياً أثناء عمل البرنامج. ما فات وهو مغلق يُرسل عند فتحه."""
    if not _lock.acquire(blocking=False):
        return False
    try:
        config, now = load(path), time.time()
        if not (config.get('auto') and configured(config)) or (config.get('last') or 0) >= last_slot(config, now):
            return False
        if now - (config.get('tried') or 0) < 900:  # بعد الفشل ننتظر ربع ساعة
            return False
        save(path, {**config, 'tried': now})
        try:
            backup_now(path)
        except core.Rejected as error:
            save(path, {**load(path), 'error': str(error)})
            return False
        return True
    finally:
        _lock.release()
