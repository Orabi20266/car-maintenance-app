# نظام إدارة الصيانة الدورية للسيارات

تطبيق لإدارة عمليات الصيانة الدورية للسيارات: سجلات الزبائن والمركبات، جدولة مواعيد الصيانة،
وتذكير تلقائي قبل أسبوع من الموعد.

## المكوّنات

- **تطبيق الويب** (`server.js` + `public/`) — Node.js بدون أي مكتبات خارجية، مع SQLite مدمج.
- **تطبيق أندرويد** (`android-app/`) — غلاف WebView يعمل دون اتصال، مع إشعارات محلية ومشاركة نسخة احتياطية.

## التشغيل محلياً

```bash
npm start
# http://127.0.0.1:3100
```

الاختبارات:

```bash
npm test
```

## تنزيل تطبيق أندرويد (APK)

يتم بناء الـ APK تلقائياً عبر GitHub Actions عند كل تحديث على `main`.

**رابط التنزيل المباشر:**

https://github.com/Orabi20266/car-maintenance-app/releases/latest/download/car-maintenance-app.apk

- صفحة الإصدارات: <https://github.com/Orabi20266/car-maintenance-app/releases/latest>
- أو من تبويب **Actions** ← آخر تشغيل ناجح لـ «Build Android APK» ← Artifact باسم `car-maintenance-apk`.

> ملف APK للتطوير (Debug) وليس موقّعاً للنشر على Google Play.

### البناء يدوياً

```bash
cd android-app
./build-apk.sh   # يتطلب JDK 17 + Android SDK + Gradle
```

## ملاحظات

- قاعدة البيانات `data/maintenance.db` غير مرفوعة للمستودع (تحتوي بيانات الزبائن). تُنشأ تلقائياً
  مع بيانات تجريبية عند أول تشغيل.
- إعدادات التذكير (Webhook / Resend / الوضع التجريبي) من صفحة الإعدادات داخل التطبيق.
