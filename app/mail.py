"""البريد الإلكتروني: إرسال النسخة الاحتياطية ورمز استرجاع الدخول.
إعدادات البريد في ملف مستقل بجوار القاعدة، حتى لا تنتقل كلمة مرور التطبيق داخل النسخ الاحتياطية."""
import json
import os
import re
import smtplib
import ssl
from email.message import EmailMessage

from . import core

SERVERS = {'gmail.com': 'smtp.gmail.com', 'googlemail.com': 'smtp.gmail.com', 'yahoo.com': 'smtp.mail.yahoo.com'}


def clean_address(text):
    text = (text or '').strip()
    core.need(not text or re.fullmatch(r'[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+', text), 'البريد الإلكتروني غير صحيح')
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


def send(config, to, subject, text, attachment=None):
    """attachment: (اسم الملف، المحتوى)."""
    core.need(configured(config), 'لم يُضبط بريد الإرسال بعد (من شاشة النسخ الاحتياطي)')
    host = SERVERS.get(config['email'].rsplit('@', 1)[-1].lower())
    core.need(host, 'بريد الإرسال يجب أن يكون Gmail أو Yahoo')
    message = EmailMessage()
    message['From'], message['To'], message['Subject'] = config['email'], to, subject
    message.set_content(text)
    if attachment:
        message.add_attachment(attachment[1], maintype='application', subtype='octet-stream', filename=attachment[0])
    try:
        with smtplib.SMTP_SSL(host, 465, timeout=40, context=context()) as server:
            server.login(config['email'], config['password'])
            server.send_message(message)
    except smtplib.SMTPAuthenticationError:
        raise core.Rejected('رفض البريد الدخول. استخدم «كلمة مرور التطبيق» وليس كلمة مرور البريد')
    except (OSError, smtplib.SMTPException):
        raise core.Rejected('تعذر الإرسال. تأكد من الإنترنت ثم أعد المحاولة')
