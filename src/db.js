const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DEFAULT_SETTINGS = {
  workshop_name: 'مركز الصيانة المتكامل للسيارات',
  workshop_phone: '0500000000',
  reminder_days_before: '7',
  auto_reminder_enabled: 'true',
  delivery_mode: 'simulation',
  webhook_url: '',
  webhook_secret: '',
  resend_api_key: '',
  resend_from_email: '',
  whatsapp_cloud_phone_number_id: '',
  whatsapp_cloud_access_token: '',
  whatsapp_cloud_template_name: '',
  whatsapp_cloud_template_lang: 'ar',
  whatsapp_cloud_api_version: 'v21.0',
  whatsapp_cloud_template_params:
    '{customer_name}\n{car_info} - {plate_number}\n{next_date}\n{days_left_label}',
  whatsapp_gateway_provider: 'ultramsg',
  whatsapp_gateway_instance: '',
  whatsapp_gateway_token: '',
  whatsapp_gateway_url: '',
  message_template:
    'مرحباً {customer_name}، نذكركم من {workshop_name} بأن موعد الصيانة الدورية القادمة لسيارتكم ({car_info} - لوحة: {plate_number}) سيكون بتاريخ {next_date} (متبقي {days_left_label}). يسعدنا تواصلكم لتأكيد الموعد على الرقم: {workshop_phone}',
};

function formatLocalDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDaysToDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function diffDays(fromDateStr, toDateStr) {
  const [y1, m1, d1] = fromDateStr.split('-').map(Number);
  const [y2, m2, d2] = toDateStr.split('-').map(Number);
  const ms1 = Date.UTC(y1, m1 - 1, d1);
  const ms2 = Date.UTC(y2, m2 - 1, d2);
  return Math.round((ms2 - ms1) / 86400000);
}

function initDatabase(dbPath, { seed = true } = {}) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT DEFAULT '',
      preferred_channel TEXT DEFAULT 'whatsapp',
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      make TEXT NOT NULL,
      model TEXT NOT NULL,
      year INTEGER,
      plate_number TEXT NOT NULL,
      vin TEXT DEFAULT '',
      current_mileage INTEGER DEFAULT 0,
      default_interval_days INTEGER DEFAULT 90,
      default_interval_km INTEGER DEFAULT 5000,
      next_maintenance_date TEXT DEFAULT NULL,
      next_maintenance_mileage INTEGER DEFAULT NULL,
      next_maintenance_type TEXT DEFAULT 'صيانة دورية شاملة',
      reminder_sent_for_date TEXT DEFAULT NULL,
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS maintenance_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      service_date TEXT NOT NULL,
      service_type TEXT NOT NULL,
      mileage INTEGER DEFAULT 0,
      cost REAL DEFAULT 0,
      notes TEXT DEFAULT '',
      next_maintenance_date TEXT DEFAULT NULL,
      next_maintenance_mileage INTEGER DEFAULT NULL,
      created_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS reminders_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      vehicle_id INTEGER NOT NULL REFERENCES vehicles(id) ON DELETE CASCADE,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      scheduled_maintenance_date TEXT NOT NULL,
      channel TEXT NOT NULL,
      recipient TEXT NOT NULL,
      message TEXT NOT NULL,
      status TEXT NOT NULL,
      trigger_type TEXT NOT NULL,
      error_message TEXT DEFAULT '',
      sent_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      direction TEXT NOT NULL DEFAULT 'receivable',
      customer_id INTEGER REFERENCES customers(id) ON DELETE SET NULL,
      party_name TEXT NOT NULL,
      party_phone TEXT DEFAULT '',
      service_type TEXT DEFAULT '',
      txn_date TEXT NOT NULL,
      due_date TEXT DEFAULT NULL,
      amount REAL NOT NULL DEFAULT 0,
      paid_amount REAL NOT NULL DEFAULT 0,
      payment_method TEXT DEFAULT 'cash',
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE INDEX IF NOT EXISTS idx_transactions_customer
      ON transactions (customer_id);
    CREATE INDEX IF NOT EXISTS idx_transactions_direction
      ON transactions (direction, txn_date);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const insertSetting = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
  );
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    insertSetting.run(k, v);
  }

  if (seed) {
    const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM customers').get();
    if (countRow.cnt === 0) {
      seedSampleData(db);
    }
  }

  return db;
}

function seedSampleData(db) {
  const today = formatLocalDate(new Date());
  const in7Days = addDaysToDateStr(today, 7);
  const in3Days = addDaysToDateStr(today, 3);
  const in25Days = addDaysToDateStr(today, 25);
  const overdue2Days = addDaysToDateStr(today, -2);
  const past90Days = addDaysToDateStr(today, -83);

  const insertCustomer = db.prepare(`
    INSERT INTO customers (name, phone, email, preferred_channel, notes)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insertVehicle = db.prepare(`
    INSERT INTO vehicles (
      customer_id, make, model, year, plate_number, vin, current_mileage,
      default_interval_days, default_interval_km, next_maintenance_date,
      next_maintenance_mileage, next_maintenance_type, reminder_sent_for_date
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertRecord = db.prepare(`
    INSERT INTO maintenance_records (
      vehicle_id, service_date, service_type, mileage, cost, notes,
      next_maintenance_date, next_maintenance_mileage
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertTransaction = db.prepare(`
    INSERT INTO transactions (
      direction, customer_id, party_name, party_phone, service_type,
      txn_date, due_date, amount, paid_amount, payment_method, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const c1 = insertCustomer.run(
    'أحمد محمد العتيبي',
    '966501234567',
    'ahmed@example.com',
    'whatsapp',
    'عميل دائم - يفضل التواصل صباحاً'
  ).lastInsertRowid;

  const v1 = insertVehicle.run(
    c1, 'تويوتا', 'كامري', 2023, 'أ ب ج 1234', '4T1B11HK5PU001122',
    45000, 90, 5000, in7Days, 50000, 'تغيير زيت المحرك والفلتر + فحص دوري', null
  ).lastInsertRowid;

  insertRecord.run(
    v1, past90Days, 'تغيير زيت المحرك والفلتر', 45000, 280,
    'تم استخدام زيت تخليقي بالكامل 5W-30', in7Days, 50000
  );

  const c2 = insertCustomer.run(
    'سارة عبد الله القحطاني',
    '966559876543',
    'sara@example.com',
    'whatsapp',
    'تذكير عبر الواتساب'
  ).lastInsertRowid;

  const v2 = insertVehicle.run(
    c2, 'هيونداي', 'توسان', 2022, 'د هـ و 5678', 'KM8J3CA46NU004455',
    62000, 120, 10000, in3Days, 72000, 'صيانة 60 ألف كم شاملة + فحص الفرامل', null
  ).lastInsertRowid;

  insertRecord.run(
    v2, addDaysToDateStr(today, -117), 'فحص نظام التبريد وتغيير فلتر الهواء', 62000, 450,
    'البطارية بحالة جيدة', in3Days, 72000
  );

  const c3 = insertCustomer.run(
    'خالد فهد الدوسري',
    '966543218765',
    'khaled@example.com',
    'sms',
    ''
  ).lastInsertRowid;

  const v3 = insertVehicle.run(
    c3, 'فورد', 'تورس', 2021, 'ح ط ي 9012', '1FA6P8CF0M5007788',
    88000, 90, 5000, in25Days, 93000, 'تغيير زيت وفلتر + تبديل إطارات', null
  ).lastInsertRowid;

  insertRecord.run(
    v3, addDaysToDateStr(today, -65), 'صيانة دورية وتبديل فحمات أمامية', 88000, 720,
    'تم تبديل الفحمات الأمامية الأصلية', in25Days, 93000
  );

  const c4 = insertCustomer.run(
    'عمر ناصر الشهري',
    '966561122334',
    'omar@example.com',
    'email',
    'يفضل حجز موعد نهاية الأسبوع'
  ).lastInsertRowid;

  const v4 = insertVehicle.run(
    c4, 'نيسان', 'باترول', 2020, 'ك ل م 3456', 'JN8AY2NY0L9009900',
    115000, 90, 5000, overdue2Days, 120000, 'صيانة دورية شاملة + فحص الدبل', null
  ).lastInsertRowid;

  insertRecord.run(
    v4, addDaysToDateStr(today, -92), 'تغيير زيت المحرك وفلتر المكيف', 115000, 390,
    'ينصح بفحص زيت القير في الزيارة القادمة', overdue2Days, 120000
  );

  insertTransaction.run(
    'receivable', c1, 'أحمد محمد العتيبي', '966501234567',
    'تغيير زيت المحرك والفلتر', past90Days, past90Days, 280, 280, 'cash', ''
  );
  insertTransaction.run(
    'receivable', c2, 'سارة عبد الله القحطاني', '966559876543',
    'صيانة 60 ألف كم شاملة + فحص الفرامل', addDaysToDateStr(today, -10),
    addDaysToDateStr(today, -3), 1450, 700, 'transfer', 'دفعة أولى 700 شيكل'
  );
  insertTransaction.run(
    'receivable', c4, 'عمر ناصر الشهري', '966561122334',
    'فحص الدبل وتغيير زيت القير', addDaysToDateStr(today, -20),
    addDaysToDateStr(today, 5), 900, 0, 'credit', ''
  );
  insertTransaction.run(
    'payable', null, 'مؤسسة قطع الغيار الحديثة', '966555001122',
    'قطع غيار — فحمات وزيوت', addDaysToDateStr(today, -15),
    addDaysToDateStr(today, 10), 2200, 500, 'transfer', 'مورد قطع الغيار'
  );
}

module.exports = {
  DEFAULT_SETTINGS,
  initDatabase,
  formatLocalDate,
  addDaysToDateStr,
  diffDays,
};
