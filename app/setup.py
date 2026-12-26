"""إنشاء أول مدير:  python -m app.setup   (أضف --demo لبيانات تجريبية)"""
import getpass
import os
import sys

from . import core, db
from .api import create_user


def demo(con, user):
    oil = core.add_item(con, 'زيت عود', 'جرام', 3000)
    alc = core.add_item(con, 'كحول', 'مل', 300)
    box = core.add_item(con, 'علبة 50 مل', 'حبة', 15000)
    core.opening(con, user, cash=5_000_000, items=[(oil, 600_000, 1_200_000), (alc, 2_000_000, 400_000), (box, 25_000, 250_000)])
    core.add_composite(con, 'عطر خلطة 50 مل', 80000, [
        {'item_id': oil, 'qty': 15000, 'extra_price': 4000},
        {'item_id': alc, 'qty': 35000}, {'item_id': box, 'qty': 1000}])


def main():
    path = os.environ.get('SHOP_DB', 'shop.db')
    db.init(path)
    con = db.connect(path)
    if con.execute('SELECT 1 FROM users').fetchone():
        sys.exit('يوجد مستخدمون بالفعل.')
    name = input('اسم المدير: ').strip()
    pin = getpass.getpass('الرمز السري (6 خانات أو أكثر): ')
    if not name or len(pin) < 6:
        sys.exit('الاسم مطلوب، ورمز المدير 6 خانات على الأقل.')
    with db.transaction(con):
        user = create_user(con, name, pin, 'manager')
        if '--demo' in sys.argv:
            demo(con, user)
    print('تم. شغّل الخادم:  uvicorn app.api:create_app --factory')


if __name__ == '__main__':
    main()
