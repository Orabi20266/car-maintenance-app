const { addDaysToDateStr, formatLocalDate } = require('./db');
const Accounting = require('../public/accounting');
const {
  getSettingsMap,
  listUpcomingAndDueVehicles,
  sendVehicleReminder,
  runDueRemindersBatch,
  sendWhatsAppTestMessage,
} = require('./reminderService');

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > 1024 * 1024) {
        reject(Object.assign(new Error('حجم الطلب كبير جداً'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('صيغة JSON غير صالحة'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function assertNonEmptyString(value, fieldLabel) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw Object.assign(new Error(`الحقل "${fieldLabel}" مطلوب`), { statusCode: 400 });
  }
  return value.trim();
}

function optionalInt(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number.parseInt(value, 10);
  return Number.isNaN(num) ? fallback : num;
}

function optionalFloat(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number.parseFloat(value);
  return Number.isNaN(num) ? fallback : num;
}

function normalizeOptionalDate(value) {
  if (value === undefined || value === null) return null;
  const str = String(value).trim();
  if (!str) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    throw Object.assign(new Error('صيغة التاريخ يجب أن تكون YYYY-MM-DD'), { statusCode: 400 });
  }
  return str;
}

function pickNumber(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw Object.assign(new Error('قيمة رقمية غير صالحة'), { statusCode: 400 });
  }
  return num;
}

function loadEnrichedTransactions(db, todayStr) {
  const customers = new Map(
    db.prepare('SELECT id, name, phone FROM customers').all().map((c) => [c.id, c])
  );
  return db
    .prepare('SELECT * FROM transactions ORDER BY txn_date DESC, id DESC')
    .all()
    .map((t) => {
      const customer = t.customer_id ? customers.get(t.customer_id) : null;
      return Accounting.enrichTransaction(
        {
          ...t,
          party_name: customer ? customer.name : t.party_name,
          party_phone: customer ? customer.phone : t.party_phone,
        },
        todayStr
      );
    });
}

function financeSummary(db, todayStr) {
  return Accounting.summarize(
    loadEnrichedTransactions(db, todayStr),
    todayStr,
    todayStr.slice(0, 7)
  );
}

function parseTransactionInput(db, body, existing, todayStr) {
  const direction =
    body.direction !== undefined ? String(body.direction) : existing?.direction || 'receivable';
  if (!Accounting.DIRECTIONS.includes(direction)) {
    throw Object.assign(new Error('نوع العملية غير صالح'), { statusCode: 400 });
  }

  const partyNameRaw = body.party_name !== undefined ? body.party_name : existing?.party_name;
  const partyName = assertNonEmptyString(
    typeof partyNameRaw === 'string' ? partyNameRaw : String(partyNameRaw ?? ''),
    'اسم الزبون أو التاجر'
  );

  let customerId = null;
  if (direction === 'receivable') {
    const raw = body.customer_id !== undefined ? body.customer_id : existing?.customer_id;
    if (raw !== undefined && raw !== null && raw !== '') {
      customerId = Number.parseInt(raw, 10);
      const found =
        Number.isInteger(customerId) &&
        db.prepare('SELECT id FROM customers WHERE id = ?').get(customerId);
      if (!found) {
        throw Object.assign(new Error('الزبون المرتبط غير موجود'), { statusCode: 400 });
      }
    }
  }

  const txnDateRaw = body.txn_date !== undefined ? body.txn_date : existing?.txn_date;
  const txnDate = txnDateRaw ? normalizeOptionalDate(txnDateRaw) : todayStr;
  const dueDate = normalizeOptionalDate(
    body.due_date !== undefined ? body.due_date : existing ? existing.due_date : null
  );

  const amount = Accounting.round2(pickNumber(body.amount, existing?.amount ?? 0));
  if (!(amount > 0)) {
    throw Object.assign(new Error('مبلغ الفاتورة يجب أن يكون أكبر من صفر'), { statusCode: 400 });
  }

  const paidAmount = Accounting.round2(
    pickNumber(body.paid_amount, existing?.paid_amount ?? 0)
  );
  if (paidAmount < 0) {
    throw Object.assign(new Error('المبلغ المدفوع لا يمكن أن يكون سالباً'), { statusCode: 400 });
  }
  if (paidAmount > amount) {
    throw Object.assign(new Error('المبلغ المدفوع أكبر من إجمالي الفاتورة'), {
      statusCode: 400,
    });
  }

  const paymentMethod = Accounting.PAYMENT_METHODS.includes(body.payment_method)
    ? body.payment_method
    : existing?.payment_method || 'cash';

  return {
    direction,
    customer_id: customerId,
    party_name: partyName,
    party_phone:
      body.party_phone !== undefined
        ? String(body.party_phone).trim()
        : existing?.party_phone || '',
    service_type:
      body.service_type !== undefined
        ? String(body.service_type).trim()
        : existing?.service_type || '',
    txn_date: txnDate,
    due_date: dueDate,
    amount,
    paid_amount: paidAmount,
    payment_method: paymentMethod,
    notes: body.notes !== undefined ? String(body.notes).trim() : existing?.notes || '',
  };
}

async function handleApiRequest(req, res, db, { todayStr, fetchImpl } = {}) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  const method = req.method.toUpperCase();
  const effectiveToday = todayStr || formatLocalDate(new Date());

  try {
    // 1. Dashboard
    if (method === 'GET' && pathname === '/api/dashboard') {
      const settings = getSettingsMap(db);
      const customerCount = db.prepare('SELECT COUNT(*) AS cnt FROM customers').get().cnt;
      const vehicleCount = db.prepare('SELECT COUNT(*) AS cnt FROM vehicles').get().cnt;
      const maintenanceCount = db.prepare('SELECT COUNT(*) AS cnt FROM maintenance_records').get().cnt;
      const remindersSentCount = db
        .prepare("SELECT COUNT(*) AS cnt FROM reminders_log WHERE status IN ('sent', 'simulated')")
        .get().cnt;
      const transactionCount = db.prepare('SELECT COUNT(*) AS cnt FROM transactions').get().cnt;
      const finance = financeSummary(db, effectiveToday);

      const queue = listUpcomingAndDueVehicles(db, { todayStr: effectiveToday });
      const dueNow = queue.filter((v) => v.is_due_for_reminder && !v.already_reminded);
      const dueInWindow = queue.filter((v) => v.is_due_for_reminder);
      const overdue = queue.filter((v) => v.is_overdue);

      const recentMaintenance = db
        .prepare(`
          SELECT
            m.*,
            v.make, v.model, v.year, v.plate_number,
            c.name AS customer_name, c.phone AS customer_phone
          FROM maintenance_records m
          JOIN vehicles v ON v.id = m.vehicle_id
          JOIN customers c ON c.id = v.customer_id
          ORDER BY m.service_date DESC, m.id DESC
          LIMIT 6
        `)
        .all();

      const recentReminders = db
        .prepare(`
          SELECT
            r.*,
            c.name AS customer_name,
            v.make, v.model, v.plate_number
          FROM reminders_log r
          JOIN customers c ON c.id = r.customer_id
          JOIN vehicles v ON v.id = r.vehicle_id
          ORDER BY r.id DESC
          LIMIT 6
        `)
        .all();

      return sendJson(res, 200, {
        today: effectiveToday,
        lead_days: Number.parseInt(settings.reminder_days_before || '7', 10) || 7,
        stats: {
          customers: customerCount,
          vehicles: vehicleCount,
          maintenance_records: maintenanceCount,
          reminders_sent: remindersSentCount,
          transactions: transactionCount,
          due_pending_count: dueNow.length,
          due_window_count: dueInWindow.length,
          overdue_count: overdue.length,
          receivable_total: finance.receivable_total,
          receivable_count: finance.receivable_count,
          receivable_overdue_count: finance.receivable_overdue_count,
          payable_total: finance.payable_total,
          payable_count: finance.payable_count,
        },
        finance,
        due_now: dueNow,
        due_window: dueInWindow,
        overdue,
        upcoming_all: queue,
        recent_maintenance: recentMaintenance,
        recent_reminders: recentReminders,
      });
    }

    // 2. Customers
    if (method === 'GET' && pathname === '/api/customers') {
      const q = (url.searchParams.get('q') || '').trim();
      let customers;
      if (q) {
        const like = `%${q}%`;
        customers = db
          .prepare(`
            SELECT DISTINCT c.*
            FROM customers c
            LEFT JOIN vehicles v ON v.customer_id = c.id
            WHERE c.name LIKE ? OR c.phone LIKE ? OR c.email LIKE ?
               OR v.plate_number LIKE ? OR v.make LIKE ? OR v.model LIKE ?
            ORDER BY c.id DESC
          `)
          .all(like, like, like, like, like, like);
      } else {
        customers = db.prepare('SELECT * FROM customers ORDER BY id DESC').all();
      }

      const vehiclesByCustomer = new Map();
      const allVehicles = listUpcomingAndDueVehicles(db, { todayStr: effectiveToday });
      const unscheduledVehicles = db
        .prepare(`
          SELECT v.*, c.name AS customer_name, c.phone AS customer_phone, c.email AS customer_email, c.preferred_channel
          FROM vehicles v
          JOIN customers c ON c.id = v.customer_id
          WHERE v.next_maintenance_date IS NULL OR v.next_maintenance_date = ''
        `)
        .all();

      for (const v of [...allVehicles, ...unscheduledVehicles]) {
        if (!vehiclesByCustomer.has(v.customer_id)) {
          vehiclesByCustomer.set(v.customer_id, []);
        }
        vehiclesByCustomer.get(v.customer_id).push(v);
      }

      const debtRows = db
        .prepare(`
          SELECT customer_id, SUM(MAX(0, amount - paid_amount)) AS remaining
          FROM transactions
          WHERE direction = 'receivable' AND customer_id IS NOT NULL
          GROUP BY customer_id
        `)
        .all();
      const debtByCustomer = new Map(
        debtRows.map((row) => [row.customer_id, Accounting.round2(row.remaining || 0)])
      );

      const enriched = customers.map((c) => ({
        ...c,
        debt_remaining: debtByCustomer.get(c.id) || 0,
        vehicles: vehiclesByCustomer.get(c.id) || [],
      }));

      return sendJson(res, 200, { customers: enriched });
    }

    const customerIdMatch = pathname.match(/^\/api\/customers\/(\d+)$/);
    if (method === 'GET' && customerIdMatch) {
      const customerId = Number(customerIdMatch[1]);
      const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
      if (!customer) {
        return sendJson(res, 404, { error: 'الزبون غير موجود' });
      }
      const vehicles = db
        .prepare('SELECT * FROM vehicles WHERE customer_id = ? ORDER BY id DESC')
        .all(customerId);
      const records = db
        .prepare(`
          SELECT m.*, v.make, v.model, v.plate_number
          FROM maintenance_records m
          JOIN vehicles v ON v.id = m.vehicle_id
          WHERE v.customer_id = ?
          ORDER BY m.service_date DESC, m.id DESC
        `)
        .all(customerId);
      const reminders = db
        .prepare(`
          SELECT r.*, v.make, v.model, v.plate_number
          FROM reminders_log r
          JOIN vehicles v ON v.id = r.vehicle_id
          WHERE r.customer_id = ?
          ORDER BY r.id DESC
        `)
        .all(customerId);
      const transactions = db
        .prepare(
          'SELECT * FROM transactions WHERE customer_id = ? ORDER BY txn_date DESC, id DESC'
        )
        .all(customerId)
        .map((t) => Accounting.enrichTransaction(t, effectiveToday));
      return sendJson(res, 200, { customer, vehicles, records, reminders, transactions });
    }

    if (method === 'POST' && pathname === '/api/customers') {
      const body = await readJsonBody(req);
      const name = assertNonEmptyString(body.name, 'اسم الزبون');
      const phone = assertNonEmptyString(body.phone, 'رقم الجوال');
      const email = String(body.email || '').trim();
      const preferredChannel = ['whatsapp', 'sms', 'email'].includes(body.preferred_channel)
        ? body.preferred_channel
        : 'whatsapp';
      const notes = String(body.notes || '').trim();

      const info = db
        .prepare(`
          INSERT INTO customers (name, phone, email, preferred_channel, notes)
          VALUES (?, ?, ?, ?, ?)
        `)
        .run(name, phone, email, preferredChannel, notes);

      const created = db
        .prepare('SELECT * FROM customers WHERE id = ?')
        .get(Number(info.lastInsertRowid));
      return sendJson(res, 201, { customer: created });
    }

    if (method === 'PUT' && customerIdMatch) {
      const customerId = Number(customerIdMatch[1]);
      const existing = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
      if (!existing) {
        return sendJson(res, 404, { error: 'الزبون غير موجود' });
      }
      const body = await readJsonBody(req);
      const name =
        body.name !== undefined ? assertNonEmptyString(body.name, 'اسم الزبون') : existing.name;
      const phone =
        body.phone !== undefined ? assertNonEmptyString(body.phone, 'رقم الجوال') : existing.phone;
      const email = body.email !== undefined ? String(body.email).trim() : existing.email;
      const preferredChannel = ['whatsapp', 'sms', 'email'].includes(body.preferred_channel)
        ? body.preferred_channel
        : existing.preferred_channel;
      const notes = body.notes !== undefined ? String(body.notes).trim() : existing.notes;

      db.prepare(`
        UPDATE customers
        SET name = ?, phone = ?, email = ?, preferred_channel = ?, notes = ?,
            updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(name, phone, email, preferredChannel, notes, customerId);

      const updated = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
      return sendJson(res, 200, { customer: updated });
    }

    if (method === 'DELETE' && customerIdMatch) {
      const customerId = Number(customerIdMatch[1]);
      const info = db.prepare('DELETE FROM customers WHERE id = ?').run(customerId);
      if (info.changes === 0) {
        return sendJson(res, 404, { error: 'الزبون غير موجود' });
      }
      return sendJson(res, 200, { deleted: true });
    }

    // 3. Vehicles
    if (method === 'GET' && pathname === '/api/vehicles') {
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();
      const filter = url.searchParams.get('filter') || 'all';
      const scheduled = listUpcomingAndDueVehicles(db, { todayStr: effectiveToday });
      const unscheduled = db
        .prepare(`
          SELECT
            v.*,
            c.name AS customer_name,
            c.phone AS customer_phone,
            c.email AS customer_email,
            c.preferred_channel AS preferred_channel
          FROM vehicles v
          JOIN customers c ON c.id = v.customer_id
          WHERE v.next_maintenance_date IS NULL OR v.next_maintenance_date = ''
          ORDER BY v.id DESC
        `)
        .all()
        .map((v) => ({
          ...v,
          days_left: null,
          days_left_label: 'غير محدد',
          reminder_target_date: null,
          already_reminded: false,
          is_due_for_reminder: false,
          is_overdue: false,
          reminder_status: 'unscheduled',
          message_preview: '',
          whatsapp_url: null,
        }));

      let items = [...scheduled, ...unscheduled];
      if (filter === 'due') {
        items = items.filter((v) => v.is_due_for_reminder && !v.already_reminded);
      } else if (filter === 'due_window') {
        items = items.filter((v) => v.is_due_for_reminder);
      } else if (filter === 'overdue') {
        items = items.filter((v) => v.is_overdue);
      } else if (filter === 'reminded') {
        items = items.filter((v) => v.already_reminded);
      }

      if (q) {
        items = items.filter((v) =>
          [v.customer_name, v.customer_phone, v.make, v.model, v.plate_number, v.vin]
            .filter(Boolean)
            .some((field) => String(field).toLowerCase().includes(q))
        );
      }

      return sendJson(res, 200, { vehicles: items });
    }

    if (method === 'POST' && pathname === '/api/vehicles') {
      const body = await readJsonBody(req);
      const customerId = optionalInt(body.customer_id);
      if (!customerId) {
        return sendJson(res, 400, { error: 'يرجى اختيار الزبون' });
      }
      const customer = db.prepare('SELECT id FROM customers WHERE id = ?').get(customerId);
      if (!customer) {
        return sendJson(res, 404, { error: 'الزبون غير موجود' });
      }

      const make = assertNonEmptyString(body.make, 'الشركة المصنعة');
      const model = assertNonEmptyString(body.model, 'الموديل');
      const plateNumber = assertNonEmptyString(body.plate_number, 'رقم اللوحة');
      const year = optionalInt(body.year, null);
      const vin = String(body.vin || '').trim();
      const currentMileage = optionalInt(body.current_mileage, 0);
      const intervalDays = Math.max(1, optionalInt(body.default_interval_days, 90));
      const intervalKm = Math.max(100, optionalInt(body.default_interval_km, 5000));
      const nextDate = normalizeOptionalDate(body.next_maintenance_date);
      const nextMileage = optionalInt(
        body.next_maintenance_mileage,
        nextDate ? currentMileage + intervalKm : null
      );
      const nextType = String(body.next_maintenance_type || 'صيانة دورية شاملة').trim();

      const info = db
        .prepare(`
          INSERT INTO vehicles (
            customer_id, make, model, year, plate_number, vin, current_mileage,
            default_interval_days, default_interval_km, next_maintenance_date,
            next_maintenance_mileage, next_maintenance_type
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          customerId,
          make,
          model,
          year,
          plateNumber,
          vin,
          currentMileage,
          intervalDays,
          intervalKm,
          nextDate,
          nextMileage,
          nextType
        );

      const created = db
        .prepare('SELECT * FROM vehicles WHERE id = ?')
        .get(Number(info.lastInsertRowid));
      return sendJson(res, 201, { vehicle: created });
    }

    const vehicleIdMatch = pathname.match(/^\/api\/vehicles\/(\d+)$/);
    if (method === 'PUT' && vehicleIdMatch) {
      const vehicleId = Number(vehicleIdMatch[1]);
      const existing = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
      if (!existing) {
        return sendJson(res, 404, { error: 'المركبة غير موجودة' });
      }
      const body = await readJsonBody(req);
      const make = body.make !== undefined ? assertNonEmptyString(body.make, 'الشركة المصنعة') : existing.make;
      const model = body.model !== undefined ? assertNonEmptyString(body.model, 'الموديل') : existing.model;
      const plateNumber =
        body.plate_number !== undefined
          ? assertNonEmptyString(body.plate_number, 'رقم اللوحة')
          : existing.plate_number;
      const year = body.year !== undefined ? optionalInt(body.year, null) : existing.year;
      const vin = body.vin !== undefined ? String(body.vin).trim() : existing.vin;
      const currentMileage =
        body.current_mileage !== undefined
          ? optionalInt(body.current_mileage, existing.current_mileage)
          : existing.current_mileage;
      const intervalDays =
        body.default_interval_days !== undefined
          ? Math.max(1, optionalInt(body.default_interval_days, existing.default_interval_days))
          : existing.default_interval_days;
      const intervalKm =
        body.default_interval_km !== undefined
          ? Math.max(100, optionalInt(body.default_interval_km, existing.default_interval_km))
          : existing.default_interval_km;
      const nextDate =
        body.next_maintenance_date !== undefined
          ? normalizeOptionalDate(body.next_maintenance_date)
          : existing.next_maintenance_date;
      const nextMileage =
        body.next_maintenance_mileage !== undefined
          ? optionalInt(body.next_maintenance_mileage, null)
          : existing.next_maintenance_mileage;
      const nextType =
        body.next_maintenance_type !== undefined
          ? String(body.next_maintenance_type).trim()
          : existing.next_maintenance_type;

      const reminderSentForDate =
        nextDate !== existing.next_maintenance_date ? null : existing.reminder_sent_for_date;

      db.prepare(`
        UPDATE vehicles
        SET make = ?, model = ?, year = ?, plate_number = ?, vin = ?, current_mileage = ?,
            default_interval_days = ?, default_interval_km = ?, next_maintenance_date = ?,
            next_maintenance_mileage = ?, next_maintenance_type = ?, reminder_sent_for_date = ?,
            updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(
        make,
        model,
        year,
        plateNumber,
        vin,
        currentMileage,
        intervalDays,
        intervalKm,
        nextDate,
        nextMileage,
        nextType,
        reminderSentForDate,
        vehicleId
      );

      const updated = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
      return sendJson(res, 200, { vehicle: updated });
    }

    if (method === 'DELETE' && vehicleIdMatch) {
      const vehicleId = Number(vehicleIdMatch[1]);
      const info = db.prepare('DELETE FROM vehicles WHERE id = ?').run(vehicleId);
      if (info.changes === 0) {
        return sendJson(res, 404, { error: 'المركبة غير موجودة' });
      }
      return sendJson(res, 200, { deleted: true });
    }

    // 4. Maintenance records
    if (method === 'GET' && pathname === '/api/maintenance') {
      const vehicleId = optionalInt(url.searchParams.get('vehicle_id'));
      const q = (url.searchParams.get('q') || '').trim();
      let records;
      if (vehicleId) {
        records = db
          .prepare(`
            SELECT m.*, v.make, v.model, v.year, v.plate_number, c.name AS customer_name, c.phone AS customer_phone
            FROM maintenance_records m
            JOIN vehicles v ON v.id = m.vehicle_id
            JOIN customers c ON c.id = v.customer_id
            WHERE m.vehicle_id = ?
            ORDER BY m.service_date DESC, m.id DESC
          `)
          .all(vehicleId);
      } else if (q) {
        const like = `%${q}%`;
        records = db
          .prepare(`
            SELECT m.*, v.make, v.model, v.year, v.plate_number, c.name AS customer_name, c.phone AS customer_phone
            FROM maintenance_records m
            JOIN vehicles v ON v.id = m.vehicle_id
            JOIN customers c ON c.id = v.customer_id
            WHERE c.name LIKE ? OR c.phone LIKE ? OR v.plate_number LIKE ? OR m.service_type LIKE ?
            ORDER BY m.service_date DESC, m.id DESC
          `)
          .all(like, like, like, like);
      } else {
        records = db
          .prepare(`
            SELECT m.*, v.make, v.model, v.year, v.plate_number, c.name AS customer_name, c.phone AS customer_phone
            FROM maintenance_records m
            JOIN vehicles v ON v.id = m.vehicle_id
            JOIN customers c ON c.id = v.customer_id
            ORDER BY m.service_date DESC, m.id DESC
          `)
          .all();
      }
      return sendJson(res, 200, { records });
    }

    if (method === 'POST' && pathname === '/api/maintenance') {
      const body = await readJsonBody(req);
      const vehicleId = optionalInt(body.vehicle_id);
      if (!vehicleId) {
        return sendJson(res, 400, { error: 'يرجى اختيار المركبة' });
      }
      const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
      if (!vehicle) {
        return sendJson(res, 404, { error: 'المركبة غير موجودة' });
      }

      const serviceDate = normalizeOptionalDate(body.service_date) || effectiveToday;
      const serviceType = assertNonEmptyString(body.service_type, 'نوع الصيانة');
      const mileage = optionalInt(body.mileage, vehicle.current_mileage || 0);
      const cost = optionalFloat(body.cost, 0);
      const notes = String(body.notes || '').trim();

      const intervalDays = Math.max(
        1,
        optionalInt(body.interval_days, vehicle.default_interval_days || 90)
      );
      const intervalKm = Math.max(
        100,
        optionalInt(body.interval_km, vehicle.default_interval_km || 5000)
      );

      let nextDate = normalizeOptionalDate(body.next_maintenance_date);
      if (!nextDate && body.auto_schedule !== false) {
        nextDate = addDaysToDateStr(serviceDate, intervalDays);
      }
      const nextMileage =
        body.next_maintenance_mileage !== undefined && body.next_maintenance_mileage !== ''
          ? optionalInt(body.next_maintenance_mileage, null)
          : nextDate
            ? mileage + intervalKm
            : null;
      const nextType = String(body.next_maintenance_type || serviceType).trim();

      const info = db
        .prepare(`
          INSERT INTO maintenance_records (
            vehicle_id, service_date, service_type, mileage, cost, notes,
            next_maintenance_date, next_maintenance_mileage
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(vehicleId, serviceDate, serviceType, mileage, cost, notes, nextDate, nextMileage);

      const updatedMileage = Math.max(vehicle.current_mileage || 0, mileage);
      const newReminderSentForDate =
        nextDate !== vehicle.next_maintenance_date ? null : vehicle.reminder_sent_for_date;

      db.prepare(`
        UPDATE vehicles
        SET current_mileage = ?,
            next_maintenance_date = ?,
            next_maintenance_mileage = ?,
            next_maintenance_type = ?,
            reminder_sent_for_date = ?,
            updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(
        updatedMileage,
        nextDate,
        nextMileage,
        nextType,
        newReminderSentForDate,
        vehicleId
      );

      const created = db
        .prepare('SELECT * FROM maintenance_records WHERE id = ?')
        .get(Number(info.lastInsertRowid));
      return sendJson(res, 201, { record: created });
    }

    const maintenanceIdMatch = pathname.match(/^\/api\/maintenance\/(\d+)$/);
    if (method === 'DELETE' && maintenanceIdMatch) {
      const recordId = Number(maintenanceIdMatch[1]);
      const info = db.prepare('DELETE FROM maintenance_records WHERE id = ?').run(recordId);
      if (info.changes === 0) {
        return sendJson(res, 404, { error: 'سجل الصيانة غير موجود' });
      }
      return sendJson(res, 200, { deleted: true });
    }

    // 5. Reminders
    if (method === 'GET' && pathname === '/api/reminders') {
      const queue = listUpcomingAndDueVehicles(db, { todayStr: effectiveToday });
      const logs = db
        .prepare(`
          SELECT
            r.*,
            c.name AS customer_name,
            c.phone AS customer_phone,
            v.make, v.model, v.plate_number
          FROM reminders_log r
          JOIN customers c ON c.id = r.customer_id
          JOIN vehicles v ON v.id = r.vehicle_id
          ORDER BY r.id DESC
          LIMIT 100
        `)
        .all();
      return sendJson(res, 200, { today: effectiveToday, queue, logs });
    }

    if (method === 'POST' && pathname === '/api/reminders/run') {
      const body = await readJsonBody(req);
      const includeOverdue = Boolean(body.include_overdue);
      const summary = await runDueRemindersBatch(db, {
        triggerType: 'manual',
        includeOverdue,
        todayStr: effectiveToday,
        fetchImpl,
      });
      return sendJson(res, 200, summary);
    }

    const sendReminderMatch = pathname.match(/^\/api\/reminders\/send\/(\d+)$/);
    if (method === 'POST' && sendReminderMatch) {
      const vehicleId = Number(sendReminderMatch[1]);
      const body = await readJsonBody(req);
      const channelOverride = ['whatsapp', 'sms', 'email'].includes(body.channel)
        ? body.channel
        : null;
      const result = await sendVehicleReminder(db, vehicleId, {
        triggerType: 'manual',
        channelOverride,
        todayStr: effectiveToday,
        fetchImpl,
      });
      return sendJson(res, result.ok ? 200 : 502, result);
    }

    // 6. Accounting: customer invoices (receivable) and supplier debts (payable)
    if (method === 'GET' && pathname === '/api/accounting') {
      const direction = url.searchParams.get('direction') || 'all';
      const status = url.searchParams.get('status') || 'all';
      const customerId = optionalInt(url.searchParams.get('customer_id'), null);
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();

      let items = loadEnrichedTransactions(db, effectiveToday);
      if (direction !== 'all') items = items.filter((t) => t.direction === direction);
      if (customerId) items = items.filter((t) => t.customer_id === customerId);
      if (status === 'open') items = items.filter((t) => t.remaining > 0);
      else if (status !== 'all') items = items.filter((t) => t.status === status);
      if (q) {
        items = items.filter((t) =>
          [t.party_name, t.party_phone, t.service_type, t.notes].some((f) =>
            String(f || '').toLowerCase().includes(q)
          )
        );
      }

      return sendJson(res, 200, {
        today: effectiveToday,
        transactions: items,
        summary: financeSummary(db, effectiveToday),
      });
    }

    const paymentMatch = pathname.match(/^\/api\/accounting\/(\d+)\/payment$/);
    if (method === 'POST' && paymentMatch) {
      const id = Number(paymentMatch[1]);
      const existing = db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
      if (!existing) {
        return sendJson(res, 404, { error: 'الفاتورة غير موجودة' });
      }
      const body = await readJsonBody(req);
      const payment = Accounting.round2(pickNumber(body.amount, 0));
      if (!(payment > 0)) {
        return sendJson(res, 400, { error: 'مبلغ السداد يجب أن يكون أكبر من صفر' });
      }
      const current = Accounting.enrichTransaction(existing, effectiveToday);
      if (current.remaining <= 0) {
        return sendJson(res, 400, { error: 'هذه الفاتورة مسددة بالكامل' });
      }
      if (payment > current.remaining) {
        return sendJson(res, 400, { error: 'مبلغ السداد أكبر من المبلغ المتبقي' });
      }
      db.prepare(`
        UPDATE transactions
        SET paid_amount = ?, updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(Accounting.round2(current.paid_amount + payment), id);
      const updated = db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
      return sendJson(res, 200, {
        transaction: Accounting.enrichTransaction(updated, effectiveToday),
        summary: financeSummary(db, effectiveToday),
      });
    }

    const transactionIdMatch = pathname.match(/^\/api\/accounting\/(\d+)$/);
    if (method === 'POST' && pathname === '/api/accounting') {
      const body = await readJsonBody(req);
      const values = parseTransactionInput(db, body, null, effectiveToday);
      const info = db.prepare(`
        INSERT INTO transactions (
          direction, customer_id, party_name, party_phone, service_type,
          txn_date, due_date, amount, paid_amount, payment_method, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        values.direction,
        values.customer_id,
        values.party_name,
        values.party_phone,
        values.service_type,
        values.txn_date,
        values.due_date,
        values.amount,
        values.paid_amount,
        values.payment_method,
        values.notes
      );
      const created = db
        .prepare('SELECT * FROM transactions WHERE id = ?')
        .get(Number(info.lastInsertRowid));
      return sendJson(res, 201, {
        transaction: Accounting.enrichTransaction(created, effectiveToday),
        summary: financeSummary(db, effectiveToday),
      });
    }

    if (method === 'PUT' && transactionIdMatch) {
      const id = Number(transactionIdMatch[1]);
      const existing = db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
      if (!existing) {
        return sendJson(res, 404, { error: 'الفاتورة غير موجودة' });
      }
      const body = await readJsonBody(req);
      const values = parseTransactionInput(db, body, existing, effectiveToday);
      db.prepare(`
        UPDATE transactions
        SET direction = ?, customer_id = ?, party_name = ?, party_phone = ?,
            service_type = ?, txn_date = ?, due_date = ?, amount = ?, paid_amount = ?,
            payment_method = ?, notes = ?, updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(
        values.direction,
        values.customer_id,
        values.party_name,
        values.party_phone,
        values.service_type,
        values.txn_date,
        values.due_date,
        values.amount,
        values.paid_amount,
        values.payment_method,
        values.notes,
        id
      );
      const updated = db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
      return sendJson(res, 200, {
        transaction: Accounting.enrichTransaction(updated, effectiveToday),
        summary: financeSummary(db, effectiveToday),
      });
    }

    if (method === 'DELETE' && transactionIdMatch) {
      const id = Number(transactionIdMatch[1]);
      const info = db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
      if (info.changes === 0) {
        return sendJson(res, 404, { error: 'الفاتورة غير موجودة' });
      }
      return sendJson(res, 200, {
        deleted: true,
        summary: financeSummary(db, effectiveToday),
      });
    }

    // 7. Data management: permanently delete all operational data (settings are kept)
    if (method === 'DELETE' && pathname === '/api/data') {
      db.exec('BEGIN');
      try {
        db.exec(
          'DELETE FROM transactions; DELETE FROM reminders_log; DELETE FROM maintenance_records; DELETE FROM vehicles; DELETE FROM customers;'
        );
        db.exec(
          "DELETE FROM sqlite_sequence WHERE name IN ('customers','vehicles','maintenance_records','reminders_log','transactions')"
        );
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      return sendJson(res, 200, {
        deleted: true,
        message: 'تم حذف جميع بيانات الزبائن والمركبات والسجلات والديون نهائياً',
      });
    }

    // 8. WhatsApp connection test
    if (method === 'POST' && pathname === '/api/whatsapp/test') {
      const body = await readJsonBody(req);
      const result = await sendWhatsAppTestMessage(db, {
        to: body.to,
        fetchImpl,
        todayStr: effectiveToday,
      });
      return sendJson(res, result.ok ? 200 : 502, result);
    }

    // 9. Settings
    if (method === 'GET' && pathname === '/api/settings') {
      return sendJson(res, 200, { settings: getSettingsMap(db) });
    }

    if (method === 'PUT' && pathname === '/api/settings') {
      const body = await readJsonBody(req);
      const allowedKeys = [
        'workshop_name',
        'workshop_phone',
        'reminder_days_before',
        'auto_reminder_enabled',
        'delivery_mode',
        'webhook_url',
        'webhook_secret',
        'resend_api_key',
        'resend_from_email',
        'whatsapp_cloud_phone_number_id',
        'whatsapp_cloud_access_token',
        'whatsapp_cloud_template_name',
        'whatsapp_cloud_template_lang',
        'whatsapp_cloud_api_version',
        'whatsapp_cloud_template_params',
        'whatsapp_gateway_provider',
        'whatsapp_gateway_instance',
        'whatsapp_gateway_token',
        'whatsapp_gateway_url',
        'message_template',
      ];
      const upsert = db.prepare(`
        INSERT INTO settings (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `);

      for (const key of allowedKeys) {
        if (body[key] === undefined) continue;
        let val = String(body[key]);
        if (key === 'reminder_days_before') {
          const days = Number.parseInt(val, 10);
          if (Number.isNaN(days) || days < 1 || days > 60) {
            return sendJson(res, 400, { error: 'عدد أيام التذكير المسبق يجب أن يكون بين 1 و 60 يوماً' });
          }
          val = String(days);
        }
        if (key === 'auto_reminder_enabled') {
          val = val === 'true' || val === '1' ? 'true' : 'false';
        }
        if (
          key === 'delivery_mode' &&
          ![
            'simulation',
            'webhook',
            'resend_email',
            'whatsapp_cloud',
            'whatsapp_gateway',
          ].includes(val)
        ) {
          return sendJson(res, 400, { error: 'طريقة الإرسال غير صالحة' });
        }
        if (
          key === 'whatsapp_gateway_provider' &&
          !['ultramsg', 'greenapi', 'whapi', 'generic'].includes(val)
        ) {
          return sendJson(res, 400, { error: 'مزود بوابة الواتساب غير مدعوم' });
        }
        upsert.run(key, val);
      }

      return sendJson(res, 200, { settings: getSettingsMap(db) });
    }

    return sendJson(res, 404, { error: 'المسار المطلوب غير موجود' });
  } catch (err) {
    const status = err.statusCode || 500;
    return sendJson(res, status, { error: err.message || 'حدث خطأ غير متوقع في الخادم' });
  }
}

module.exports = {
  handleApiRequest,
};
