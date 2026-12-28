"""استيراد الأصناف من ملف Excel (xlsx) أو CSV."""
import csv
import io

from openpyxl import Workbook, load_workbook

from . import core

COLUMNS = [('name', 'اسم الصنف'), ('unit', 'الوحدة'), ('price', 'سعر البيع'), ('buy_price', 'سعر الشراء'),
           ('qty', 'الكمية'), ('category', 'المجموعة'), ('barcode', 'الباركود')]
MAX_ROWS = 5000


def template():
    book = Workbook()
    sheet = book.active
    sheet.title = 'الأصناف'
    sheet.sheet_view.rightToLeft = True
    sheet.append([title for _, title in COLUMNS])
    sheet.append(['أحمر شفاه (مثال، احذف هذا السطر)', 'حبة', 1500, 1000, 12, 'تجميل', '6290001,6290002'])
    for letter, width in zip('ABCDEFG', (36, 10, 12, 12, 10, 14, 30)):
        sheet.column_dimensions[letter].width = width
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


def rows_of(data):
    if data[:2] == b'PK':
        try:
            book = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        except Exception:
            raise core.Rejected('تعذر قراءة ملف Excel')
        return [list(r) for r in book.active.iter_rows(values_only=True, max_row=MAX_ROWS + 2)]
    for encoding in ('utf-8-sig', 'cp1256'):
        try:
            text = data.decode(encoding)
        except UnicodeDecodeError:
            continue
        first = text.split('\n', 1)[0]
        return list(csv.reader(io.StringIO(text), delimiter=max(',;\t', key=first.count)))
    raise core.Rejected('الملف ليس Excel ولا CSV')


def text_of(value):
    if isinstance(value, float) and value.is_integer():
        value = int(value)  # الباركود يصل أحياناً رقماً عشرياً
    return '' if value is None else str(value).strip()


def number(value, scale, label):
    text = text_of(value).replace('،', '').replace(',', '').replace('٫', '.')
    if not text:
        return 0
    try:
        result = round(float(text) * scale)
    except (ValueError, OverflowError):
        raise core.Rejected(f'{label} ليس رقماً')
    core.need(0 <= result <= 10**12, f'{label} غير صحيح')
    return result


def import_items(con, user, data):
    """كل سطر صحيح يُضاف، والمرفوض يُعاد مع سببه."""
    rows = rows_of(data)
    core.need(rows, 'الملف فارغ')
    titles = {core.name_key(title): key for key, title in COLUMNS}
    head = [titles.get(core.name_key(text_of(c))) for c in rows[0]]
    core.need('name' in head and 'price' in head, 'السطر الأول يجب أن يحوي «اسم الصنف» و«سعر البيع». نزّل النموذج')
    core.need(len(rows) <= MAX_ROWS + 1, f'الحد الأعلى {MAX_ROWS} صنف في الملف')
    added, skipped = 0, []
    for line, cells in enumerate(rows[1:], start=2):
        row = {key: cells[n] for n, key in enumerate(head) if key and n < len(cells)}
        if not any(text_of(v) for v in row.values()) or '(مثال' in text_of(row.get('name')):  # سطر المثال في القالب
            continue
        name = text_of(row.get('name'))
        con.execute('SAVEPOINT one_item')
        try:
            price = number(row.get('price'), 100, 'سعر البيع')
            core.need(name and price > 0, 'الاسم وسعر البيع مطلوبان')
            codes = [c.strip() for c in text_of(row.get('barcode')).replace('،', ',').split(',') if c.strip()]
            core.add_item(con, name, text_of(row.get('unit')) or 'حبة', price,
                          category=text_of(row.get('category')), buy_price=number(row.get('buy_price'), 100, 'سعر الشراء'),
                          barcode=codes[0] if codes else None, qty=number(row.get('qty'), 1000, 'الكمية'), user=user,
                          extra=[{'code': c, 'label': ''} for c in codes[1:]])
            added += 1
        except core.Rejected as error:
            con.execute('ROLLBACK TO one_item')
            skipped.append({'line': line, 'name': name, 'reason': str(error)})
        con.execute('RELEASE one_item')
    return {'added': added, 'skipped': skipped}
