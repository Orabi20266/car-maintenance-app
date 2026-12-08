(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.LocalMaintenanceEngine = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const STORAGE_KEY = 'car_maintenance_standalone_v1';

  const WhatsAppDeliveryApi =
    typeof require === 'function'
      ? require('./whatsapp.js')
      : typeof globalThis !== 'undefined'
        ? globalThis.WhatsAppDelivery
        : null;

  const AccountingCore =
    typeof require === 'function'
      ? require('./accounting.js')
      : typeof globalThis !== 'undefined'
        ? globalThis.AccountingCore
        : null;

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

  function formatLocalDate(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  function formatLocalDateTime(date = new Date()) {
    const d = formatLocalDate(date);
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    const ss = String(date.getSeconds()).padStart(2, '0');
    return `${d} ${hh}:${mm}:${ss}`;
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

  function formatDaysLeftArabic(daysLeft) {
    if (daysLeft === 0) return 'اليوم';
    if (daysLeft === 1) return 'غداً (يوم واحد)';
    if (daysLeft === 2) return 'يومين';
    if (daysLeft === 7) return 'أسبوع واحد (7 أيام)';
    if (daysLeft > 2 && daysLeft <= 10) return `${daysLeft} أيام`;
    if (daysLeft > 10) return `${daysLeft} يوماً`;
    const overdue = Math.abs(daysLeft);
    if (overdue === 1) return 'متأخر بيوم واحد';
    if (overdue === 2) return 'متأخر بيومين';
    if (overdue <= 10) return `متأخر بـ ${overdue} أيام`;
    return `متأخر بـ ${overdue} يوماً`;
  }

  function normalizePhoneForWhatsApp(phone) {
    let digits = String(phone || '').replace(/[^\d]/g, '');
    if (digits.startsWith('00')) digits = digits.slice(2);
    if (digits.startsWith('05') && digits.length === 10) digits = `966${digits.slice(1)}`;
    return digits;
  }

  function buildWhatsAppUrl(phone, message) {
    const normalized = normalizePhoneForWhatsApp(phone);
    if (!normalized) return null;
    return `https://wa.me/${normalized}?text=${encodeURIComponent(message)}`;
  }

  function renderReminderMessage(template, item, settings, todayStr) {
    const daysLeft = diffDays(todayStr, item.next_maintenance_date);
    const carInfo = [item.make, item.model, item.year].filter(Boolean).join(' ');
    const replacements = {
      '{customer_name}': item.customer_name || '',
      '{car_info}': carInfo,
      '{plate_number}': item.plate_number || '',
      '{next_date}': item.next_maintenance_date || '',
      '{next_type}': item.next_maintenance_type || 'صيانة دورية',
      '{days_left}': String(daysLeft),
      '{days_left_label}': formatDaysLeftArabic(daysLeft),
      '{workshop_name}': settings.workshop_name || '',
      '{workshop_phone}': settings.workshop_phone || '',
    };
    let text = template || '';
    for (const [token, value] of Object.entries(replacements)) {
      text = text.split(token).join(value);
    }
    return text;
  }

  function createSeedState(todayStr) {
    const in7Days = addDaysToDateStr(todayStr, 7);
    const in3Days = addDaysToDateStr(todayStr, 3);
    const in25Days = addDaysToDateStr(todayStr, 25);
    const overdue2Days = addDaysToDateStr(todayStr, -2);
    const past90Days = addDaysToDateStr(todayStr, -83);

    return {
      seq: {
        customers: 4,
        vehicles: 4,
        maintenance_records: 4,
        reminders_log: 0,
        transactions: 4,
      },
      settings: { ...DEFAULT_SETTINGS },
      customers: [
        {
          id: 1,
          name: 'أحمد محمد العتيبي',
          phone: '966501234567',
          email: 'ahmed@example.com',
          preferred_channel: 'whatsapp',
          notes: 'عميل دائم - يفضل التواصل صباحاً',
        },
        {
          id: 2,
          name: 'سارة عبد الله القحطاني',
          phone: '966559876543',
          email: 'sara@example.com',
          preferred_channel: 'whatsapp',
          notes: 'تذكير عبر الواتساب',
        },
        {
          id: 3,
          name: 'خالد فهد الدوسري',
          phone: '966543218765',
          email: 'khaled@example.com',
          preferred_channel: 'sms',
          notes: '',
        },
        {
          id: 4,
          name: 'عمر ناصر الشهري',
          phone: '966561122334',
          email: 'omar@example.com',
          preferred_channel: 'email',
          notes: 'يفضل حجز موعد نهاية الأسبوع',
        },
      ],
      vehicles: [
        {
          id: 1,
          customer_id: 1,
          make: 'تويوتا',
          model: 'كامري',
          year: 2023,
          plate_number: 'أ ب ج 1234',
          vin: '4T1B11HK5PU001122',
          current_mileage: 45000,
          default_interval_days: 90,
          default_interval_km: 5000,
          next_maintenance_date: in7Days,
          next_maintenance_mileage: 50000,
          next_maintenance_type: 'تغيير زيت المحرك والفلتر + فحص دوري',
          reminder_sent_for_date: null,
        },
        {
          id: 2,
          customer_id: 2,
          make: 'هيونداي',
          model: 'توسان',
          year: 2022,
          plate_number: 'د هـ و 5678',
          vin: 'KM8J3CA46NU004455',
          current_mileage: 62000,
          default_interval_days: 120,
          default_interval_km: 10000,
          next_maintenance_date: in3Days,
          next_maintenance_mileage: 72000,
          next_maintenance_type: 'صيانة 60 ألف كم شاملة + فحص الفرامل',
          reminder_sent_for_date: null,
        },
        {
          id: 3,
          customer_id: 3,
          make: 'فورد',
          model: 'تورس',
          year: 2021,
          plate_number: 'ح ط ي 9012',
          vin: '1FA6P8CF0M5007788',
          current_mileage: 88000,
          default_interval_days: 90,
          default_interval_km: 5000,
          next_maintenance_date: in25Days,
          next_maintenance_mileage: 93000,
          next_maintenance_type: 'تغيير زيت وفلتر + تبديل إطارات',
          reminder_sent_for_date: null,
        },
        {
          id: 4,
          customer_id: 4,
          make: 'نيسان',
          model: 'باترول',
          year: 2020,
          plate_number: 'ك ل م 3456',
          vin: 'JN8AY2NY0L9009900',
          current_mileage: 115000,
          default_interval_days: 90,
          default_interval_km: 5000,
          next_maintenance_date: overdue2Days,
          next_maintenance_mileage: 120000,
          next_maintenance_type: 'صيانة دورية شاملة + فحص الدبل',
          reminder_sent_for_date: null,
        },
      ],
      maintenance_records: [
        {
          id: 1,
          vehicle_id: 1,
          service_date: past90Days,
          service_type: 'تغيير زيت المحرك والفلتر',
          mileage: 45000,
          cost: 280,
          notes: 'تم استخدام زيت تخليقي بالكامل 5W-30',
          next_maintenance_date: in7Days,
          next_maintenance_mileage: 50000,
        },
        {
          id: 2,
          vehicle_id: 2,
          service_date: addDaysToDateStr(todayStr, -117),
          service_type: 'فحص نظام التبريد وتغيير فلتر الهواء',
          mileage: 62000,
          cost: 450,
          notes: 'البطارية بحالة جيدة',
          next_maintenance_date: in3Days,
          next_maintenance_mileage: 72000,
        },
        {
          id: 3,
          vehicle_id: 3,
          service_date: addDaysToDateStr(todayStr, -65),
          service_type: 'صيانة دورية وتبديل فحمات أمامية',
          mileage: 88000,
          cost: 720,
          notes: 'تم تبديل الفحمات الأمامية الأصلية',
          next_maintenance_date: in25Days,
          next_maintenance_mileage: 93000,
        },
        {
          id: 4,
          vehicle_id: 4,
          service_date: addDaysToDateStr(todayStr, -92),
          service_type: 'تغيير زيت المحرك وفلتر المكيف',
          mileage: 115000,
          cost: 390,
          notes: 'ينصح بفحص زيت القير في الزيارة القادمة',
          next_maintenance_date: overdue2Days,
          next_maintenance_mileage: 120000,
        },
      ],
      transactions: [
        {
          id: 1,
          direction: 'receivable',
          customer_id: 1,
          party_name: 'أحمد محمد العتيبي',
          party_phone: '966501234567',
          service_type: 'تغيير زيت المحرك والفلتر',
          txn_date: past90Days,
          due_date: past90Days,
          amount: 280,
          paid_amount: 280,
          payment_method: 'cash',
          notes: '',
        },
        {
          id: 2,
          direction: 'receivable',
          customer_id: 2,
          party_name: 'سارة عبد الله القحطاني',
          party_phone: '966559876543',
          service_type: 'صيانة 60 ألف كم شاملة + فحص الفرامل',
          txn_date: addDaysToDateStr(todayStr, -10),
          due_date: addDaysToDateStr(todayStr, -3),
          amount: 1450,
          paid_amount: 700,
          payment_method: 'transfer',
          notes: 'دفعة أولى 700 شيكل',
        },
        {
          id: 3,
          direction: 'receivable',
          customer_id: 4,
          party_name: 'عمر ناصر الشهري',
          party_phone: '966561122334',
          service_type: 'فحص الدبل وتغيير زيت القير',
          txn_date: addDaysToDateStr(todayStr, -20),
          due_date: addDaysToDateStr(todayStr, 5),
          amount: 900,
          paid_amount: 0,
          payment_method: 'credit',
          notes: '',
        },
        {
          id: 4,
          direction: 'payable',
          customer_id: null,
          party_name: 'مؤسسة قطع الغيار الحديثة',
          party_phone: '966555001122',
          service_type: 'قطع غيار — فحمات وزيوت',
          txn_date: addDaysToDateStr(todayStr, -15),
          due_date: addDaysToDateStr(todayStr, 10),
          amount: 2200,
          paid_amount: 500,
          payment_method: 'transfer',
          notes: 'مورد قطع الغيار',
        },
      ],
      reminders_log: [],
    };
  }

  function createEngine({
    storage = null,
    seed = true,
    todayStr = null,
    notifyFn = null,
    fetchImpl = null,
  } = {}) {
    const getToday = () => todayStr || formatLocalDate(new Date());

    function loadStore() {
      if (storage) {
        const raw = storage.getItem(STORAGE_KEY);
        if (raw) {
          try {
            const parsed = JSON.parse(raw);
            parsed.settings = { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) };
            parsed.transactions = Array.isArray(parsed.transactions) ? parsed.transactions : [];
            parsed.reminders_log = Array.isArray(parsed.reminders_log) ? parsed.reminders_log : [];
            parsed.maintenance_records = Array.isArray(parsed.maintenance_records)
              ? parsed.maintenance_records
              : [];
            parsed.seq = {
              customers: 0,
              vehicles: 0,
              maintenance_records: 0,
              reminders_log: 0,
              transactions: 0,
              ...(parsed.seq || {}),
            };
            return parsed;
          } catch {
            // fall through to recreate
          }
        }
      }
      const initial = seed
        ? createSeedState(getToday())
        : {
            seq: {
              customers: 0,
              vehicles: 0,
              maintenance_records: 0,
              reminders_log: 0,
              transactions: 0,
            },
            settings: { ...DEFAULT_SETTINGS },
            customers: [],
            vehicles: [],
            maintenance_records: [],
            reminders_log: [],
            transactions: [],
          };
      if (storage) storage.setItem(STORAGE_KEY, JSON.stringify(initial));
      return initial;
    }

    let db = loadStore();

    function saveStore() {
      if (storage) {
        storage.setItem(STORAGE_KEY, JSON.stringify(db));
      }
    }

    function nextId(table) {
      db.seq[table] = (db.seq[table] || 0) + 1;
      return db.seq[table];
    }

    function enrichTransaction(t) {
      const customer = t.customer_id
        ? db.customers.find((c) => c.id === t.customer_id)
        : null;
      return AccountingCore.enrichTransaction(
        {
          ...t,
          party_name: customer ? customer.name : t.party_name,
          party_phone: customer ? customer.phone : t.party_phone,
        },
        getToday()
      );
    }

    function listTransactions() {
      return [...db.transactions]
        .map(enrichTransaction)
        .sort(
          (a, b) => String(b.txn_date).localeCompare(String(a.txn_date)) || b.id - a.id
        );
    }

    function financeSummary() {
      const today = getToday();
      return AccountingCore.summarize(listTransactions(), today, today.slice(0, 7));
    }

    function parseTransactionInput(body, existing = null) {
      const direction =
        body.direction !== undefined
          ? String(body.direction)
          : existing?.direction || 'receivable';
      if (!AccountingCore.DIRECTIONS.includes(direction)) {
        throw new Error('نوع العملية غير صالح');
      }

      const partyNameRaw =
        body.party_name !== undefined ? body.party_name : existing?.party_name;
      const partyName = String(partyNameRaw ?? '').trim();
      if (!partyName) throw new Error('اسم الزبون أو التاجر مطلوب');

      let customerId = null;
      if (direction === 'receivable') {
        const raw = body.customer_id !== undefined ? body.customer_id : existing?.customer_id;
        if (raw !== undefined && raw !== null && raw !== '') {
          customerId = Number.parseInt(raw, 10);
          if (!db.customers.some((c) => c.id === customerId)) {
            throw new Error('الزبون المرتبط غير موجود');
          }
        }
      }

      const txnDateRaw = body.txn_date !== undefined ? body.txn_date : existing?.txn_date;
      const txnDate = txnDateRaw ? String(txnDateRaw).trim() : getToday();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(txnDate)) {
        throw new Error('صيغة التاريخ يجب أن تكون YYYY-MM-DD');
      }
      const dueDateRaw =
        body.due_date !== undefined ? body.due_date : existing ? existing.due_date : null;
      const dueDate = dueDateRaw ? String(dueDateRaw).trim() : null;
      if (dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
        throw new Error('صيغة تاريخ الاستحقاق يجب أن تكون YYYY-MM-DD');
      }

      const amount = AccountingCore.round2(
        Number(body.amount !== undefined ? body.amount : existing?.amount ?? 0)
      );
      if (!Number.isFinite(amount) || !(amount > 0)) {
        throw new Error('مبلغ الفاتورة يجب أن يكون أكبر من صفر');
      }
      const paidAmount = AccountingCore.round2(
        Number(body.paid_amount !== undefined ? body.paid_amount : existing?.paid_amount ?? 0)
      );
      if (!Number.isFinite(paidAmount) || paidAmount < 0) {
        throw new Error('المبلغ المدفوع لا يمكن أن يكون سالباً');
      }
      if (paidAmount > amount) {
        throw new Error('المبلغ المدفوع أكبر من إجمالي الفاتورة');
      }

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
        payment_method: AccountingCore.PAYMENT_METHODS.includes(body.payment_method)
          ? body.payment_method
          : existing?.payment_method || 'cash',
        notes: body.notes !== undefined ? String(body.notes).trim() : existing?.notes || '',
      };
    }

    function enrichVehicle(v, effectiveToday) {
      const customer = db.customers.find((c) => c.id === v.customer_id) || {};
      const leadDays = Math.max(
        1,
        Number.parseInt(db.settings.reminder_days_before || '7', 10) || 7
      );
      if (!v.next_maintenance_date) {
        return {
          ...v,
          customer_name: customer.name || '',
          customer_phone: customer.phone || '',
          customer_email: customer.email || '',
          preferred_channel: customer.preferred_channel || 'whatsapp',
          days_left: null,
          days_left_label: 'غير محدد',
          reminder_target_date: null,
          already_reminded: false,
          is_due_for_reminder: false,
          is_overdue: false,
          reminder_status: 'unscheduled',
          message_preview: '',
          whatsapp_url: null,
        };
      }

      const daysLeft = diffDays(effectiveToday, v.next_maintenance_date);
      const reminderDate = addDaysToDateStr(v.next_maintenance_date, -leadDays);
      const alreadyReminded = v.reminder_sent_for_date === v.next_maintenance_date;
      const isDue = daysLeft >= 0 && daysLeft <= leadDays;
      const isOverdue = daysLeft < 0;

      let reminderStatus = 'scheduled';
      if (alreadyReminded) reminderStatus = 'reminded';
      else if (isOverdue) reminderStatus = 'overdue';
      else if (isDue) reminderStatus = 'due_now';

      const base = {
        ...v,
        customer_name: customer.name || '',
        customer_phone: customer.phone || '',
        customer_email: customer.email || '',
        preferred_channel: customer.preferred_channel || 'whatsapp',
      };
      const msg = renderReminderMessage(
        db.settings.message_template,
        base,
        db.settings,
        effectiveToday
      );

      return {
        ...base,
        days_left: daysLeft,
        days_left_label: formatDaysLeftArabic(daysLeft),
        reminder_target_date: reminderDate,
        already_reminded: alreadyReminded,
        is_due_for_reminder: isDue,
        is_overdue: isOverdue,
        reminder_status: reminderStatus,
        message_preview: msg,
        whatsapp_url: buildWhatsAppUrl(customer.phone, msg),
      };
    }

    function listUpcomingAndDue() {
      const effectiveToday = getToday();
      return db.vehicles
        .filter((v) => v.next_maintenance_date)
        .map((v) => enrichVehicle(v, effectiveToday))
        .sort((a, b) => a.next_maintenance_date.localeCompare(b.next_maintenance_date) || a.id - b.id);
    }

    async function deliverReminder(item, message, channel) {
      const mode = db.settings.delivery_mode || 'simulation';
      if (mode === 'whatsapp_cloud' || mode === 'whatsapp_gateway') {
        if (!WhatsAppDeliveryApi) {
          return {
            ok: false,
            status: 'failed',
            channel: 'whatsapp',
            recipient: item.customer_phone || '',
            error: 'وحدة إرسال واتساب غير محملة في التطبيق',
          };
        }
        return WhatsAppDeliveryApi.sendWhatsApp({
          settings: db.settings,
          item,
          message,
          phone: item.customer_phone,
          fetchImpl,
        });
      }

      if (mode === 'webhook' || mode === 'resend_email') {
        return {
          ok: false,
          status: 'failed',
          channel,
          recipient:
            channel === 'email' ? item.customer_email || item.customer_phone : item.customer_phone,
          error:
            'وضع Webhook والبريد الإلكتروني يعمل عبر خادم التطبيق فقط. اختر وضع واتساب التلقائي لإرسال التذكيرات من الهاتف.',
        };
      }

      return {
        ok: true,
        status: 'simulated',
        channel,
        recipient:
          channel === 'email' ? item.customer_email || item.customer_phone : item.customer_phone,
        error: '',
      };
    }

    async function sendVehicleReminder(
      vehicleId,
      { triggerType = 'manual', channelOverride = null } = {}
    ) {
      const item = listUpcomingAndDue().find((v) => v.id === Number(vehicleId));
      if (!item) {
        const err = new Error('المركبة غير موجودة أو لا تملك موعد صيانة قادم محدد');
        err.statusCode = 404;
        throw err;
      }

      const channel = channelOverride || item.preferred_channel || 'whatsapp';
      const message = item.message_preview;
      const delivery = await deliverReminder(item, message, channel);

      const logEntry = {
        id: nextId('reminders_log'),
        vehicle_id: item.id,
        customer_id: item.customer_id,
        scheduled_maintenance_date: item.next_maintenance_date,
        channel: delivery.channel || channel,
        recipient: delivery.recipient,
        message,
        status: delivery.status,
        trigger_type: triggerType,
        error_message: delivery.error || '',
        sent_at: formatLocalDateTime(new Date()),
      };
      db.reminders_log.unshift(logEntry);

      const rawVeh = db.vehicles.find((v) => v.id === item.id);
      if (rawVeh && delivery.ok) {
        rawVeh.reminder_sent_for_date = item.next_maintenance_date;
      }
      saveStore();

      if (delivery.ok && typeof notifyFn === 'function') {
        notifyFn(
          `تذكير صيانة: ${item.customer_name}`,
          `${item.make} ${item.model} (${item.plate_number}) — الموعد: ${item.next_maintenance_date}`
        );
      }

      return {
        log_id: logEntry.id,
        ok: delivery.ok,
        status: delivery.status,
        channel: delivery.channel || channel,
        recipient: delivery.recipient,
        message,
        error: delivery.error || '',
        whatsapp_url: item.whatsapp_url,
      };
    }

    async function runDueRemindersBatch({ triggerType = 'auto', includeOverdue = false } = {}) {
      if (triggerType === 'auto' && db.settings.auto_reminder_enabled === 'false') {
        return { checked: 0, due_count: 0, sent: 0, failed: 0, skipped: true, results: [] };
      }

      const items = listUpcomingAndDue();
      const targets = items.filter((item) => {
        if (item.already_reminded) return false;
        if (item.is_due_for_reminder) return true;
        if (includeOverdue && item.is_overdue) return true;
        return false;
      });

      const results = [];
      let sent = 0;
      let failed = 0;
      for (const t of targets) {
        const res = await sendVehicleReminder(t.id, { triggerType });
        if (res.ok) sent += 1;
        else failed += 1;
        results.push({
          vehicle_id: t.id,
          customer_name: t.customer_name,
          plate_number: t.plate_number,
          next_maintenance_date: t.next_maintenance_date,
          ...res,
        });
      }

      return {
        checked: items.length,
        due_count: targets.length,
        sent,
        failed,
        skipped: false,
        results,
      };
    }

    async function handleRequest(urlStr, options = {}) {
      const url = new URL(urlStr, 'http://localhost');
      const pathname = url.pathname;
      const method = String(options.method || 'GET').toUpperCase();
      const body = options.body ? JSON.parse(options.body) : {};
      const effectiveToday = getToday();

      if (method === 'GET' && pathname === '/api/dashboard') {
        const queue = listUpcomingAndDue();
        const dueNow = queue.filter((v) => v.is_due_for_reminder && !v.already_reminded);
        const dueWindow = queue.filter((v) => v.is_due_for_reminder);
        const overdue = queue.filter((v) => v.is_overdue);
        const leadDays = Number.parseInt(db.settings.reminder_days_before || '7', 10) || 7;

        const recentMaintenance = [...db.maintenance_records]
          .sort((a, b) => b.service_date.localeCompare(a.service_date) || b.id - a.id)
          .slice(0, 6)
          .map((m) => {
            const v = db.vehicles.find((x) => x.id === m.vehicle_id) || {};
            const c = db.customers.find((x) => x.id === v.customer_id) || {};
            return {
              ...m,
              make: v.make || '',
              model: v.model || '',
              year: v.year || null,
              plate_number: v.plate_number || '',
              customer_name: c.name || '',
              customer_phone: c.phone || '',
            };
          });

        const recentReminders = db.reminders_log.slice(0, 6).map((r) => {
          const v = db.vehicles.find((x) => x.id === r.vehicle_id) || {};
          const c = db.customers.find((x) => x.id === r.customer_id) || {};
          return {
            ...r,
            customer_name: c.name || '',
            make: v.make || '',
            model: v.model || '',
            plate_number: v.plate_number || '',
          };
        });

        const finance = financeSummary();

        return {
          today: effectiveToday,
          lead_days: leadDays,
          stats: {
            customers: db.customers.length,
            vehicles: db.vehicles.length,
            maintenance_records: db.maintenance_records.length,
            reminders_sent: db.reminders_log.filter((r) => r.status !== 'failed').length,
            transactions: db.transactions.length,
            due_pending_count: dueNow.length,
            due_window_count: dueWindow.length,
            overdue_count: overdue.length,
            receivable_total: finance.receivable_total,
            receivable_count: finance.receivable_count,
            receivable_overdue_count: finance.receivable_overdue_count,
            payable_total: finance.payable_total,
            payable_count: finance.payable_count,
          },
          finance,
          due_now: dueNow,
          due_window: dueWindow,
          overdue,
          upcoming_all: queue,
          recent_maintenance: recentMaintenance,
          recent_reminders: recentReminders,
        };
      }

      if (method === 'GET' && pathname === '/api/customers') {
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        const enrichedCustomers = [...db.customers]
          .sort((a, b) => b.id - a.id)
          .map((c) => ({
            ...c,
            debt_remaining: AccountingCore.round2(
              db.transactions
                .filter((t) => t.direction === 'receivable' && t.customer_id === c.id)
                .reduce(
                  (sum, t) =>
                    sum + Math.max(0, Number(t.amount || 0) - Number(t.paid_amount || 0)),
                  0
                )
            ),
            vehicles: db.vehicles
              .filter((v) => v.customer_id === c.id)
              .map((v) => enrichVehicle(v, effectiveToday)),
          }))
          .filter((c) => {
            if (!q) return true;
            const hitCust = [c.name, c.phone, c.email].some((f) =>
              String(f || '').toLowerCase().includes(q)
            );
            const hitVeh = c.vehicles.some((v) =>
              [v.plate_number, v.make, v.model].some((f) =>
                String(f || '').toLowerCase().includes(q)
              )
            );
            return hitCust || hitVeh;
          });
        return { customers: enrichedCustomers };
      }

      const custMatch = pathname.match(/^\/api\/customers\/(\d+)$/);
      if (method === 'GET' && custMatch) {
        const id = Number(custMatch[1]);
        const customer = db.customers.find((c) => c.id === id);
        if (!customer) throw new Error('الزبون غير موجود');
        const vehicles = db.vehicles.filter((v) => v.customer_id === id);
        const vehicleIds = new Set(vehicles.map((v) => v.id));
        const records = db.maintenance_records
          .filter((m) => vehicleIds.has(m.vehicle_id))
          .map((m) => {
            const v = vehicles.find((x) => x.id === m.vehicle_id) || {};
            return { ...m, make: v.make, model: v.model, plate_number: v.plate_number };
          });
        const reminders = db.reminders_log
          .filter((r) => r.customer_id === id)
          .map((r) => {
            const v = vehicles.find((x) => x.id === r.vehicle_id) || {};
            return { ...r, make: v.make, model: v.model, plate_number: v.plate_number };
          });
        const transactions = db.transactions
          .filter((t) => t.customer_id === id)
          .map(enrichTransaction)
          .sort(
            (a, b) => String(b.txn_date).localeCompare(String(a.txn_date)) || b.id - a.id
          );
        return { customer, vehicles, records, reminders, transactions };
      }

      if (method === 'POST' && pathname === '/api/customers') {
        const name = String(body.name || '').trim();
        const phone = String(body.phone || '').trim();
        if (!name || !phone) throw new Error('اسم الزبون ورقم الجوال مطلوبان');
        const created = {
          id: nextId('customers'),
          name,
          phone,
          email: String(body.email || '').trim(),
          preferred_channel: ['whatsapp', 'sms', 'email'].includes(body.preferred_channel)
            ? body.preferred_channel
            : 'whatsapp',
          notes: String(body.notes || '').trim(),
        };
        db.customers.push(created);
        saveStore();
        return { customer: created };
      }

      if (method === 'PUT' && custMatch) {
        const id = Number(custMatch[1]);
        const c = db.customers.find((x) => x.id === id);
        if (!c) throw new Error('الزبون غير موجود');
        if (body.name !== undefined) c.name = String(body.name).trim();
        if (body.phone !== undefined) c.phone = String(body.phone).trim();
        if (body.email !== undefined) c.email = String(body.email).trim();
        if (['whatsapp', 'sms', 'email'].includes(body.preferred_channel)) {
          c.preferred_channel = body.preferred_channel;
        }
        if (body.notes !== undefined) c.notes = String(body.notes).trim();
        saveStore();
        return { customer: c };
      }

      if (method === 'DELETE' && custMatch) {
        const id = Number(custMatch[1]);
        const removedVehicleIds = new Set(
          db.vehicles.filter((v) => v.customer_id === id).map((v) => v.id)
        );
        db.customers = db.customers.filter((c) => c.id !== id);
        db.vehicles = db.vehicles.filter((v) => v.customer_id !== id);
        db.maintenance_records = db.maintenance_records.filter(
          (m) => !removedVehicleIds.has(m.vehicle_id)
        );
        db.reminders_log = db.reminders_log.filter((r) => r.customer_id !== id);
        db.transactions.forEach((t) => {
          if (t.customer_id === id) t.customer_id = null;
        });
        saveStore();
        return { deleted: true };
      }

      if (method === 'GET' && pathname === '/api/vehicles') {
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        const filter = url.searchParams.get('filter') || 'all';
        let items = db.vehicles.map((v) => enrichVehicle(v, effectiveToday));
        if (filter === 'due') items = items.filter((v) => v.is_due_for_reminder && !v.already_reminded);
        if (filter === 'overdue') items = items.filter((v) => v.is_overdue);
        if (q) {
          items = items.filter((v) =>
            [v.customer_name, v.customer_phone, v.make, v.model, v.plate_number].some((f) =>
              String(f || '').toLowerCase().includes(q)
            )
          );
        }
        return { vehicles: items };
      }

      if (method === 'POST' && pathname === '/api/vehicles') {
        const customerId = Number(body.customer_id);
        if (!db.customers.some((c) => c.id === customerId)) {
          throw new Error('يرجى اختيار الزبون');
        }
        const make = String(body.make || '').trim();
        const model = String(body.model || '').trim();
        const plateNumber = String(body.plate_number || '').trim();
        if (!make || !model || !plateNumber) {
          throw new Error('بيانات المركبة الأساسية مطلوبة');
        }
        const currentMileage = Number.parseInt(body.current_mileage, 10) || 0;
        const intervalDays = Math.max(1, Number.parseInt(body.default_interval_days, 10) || 90);
        const intervalKm = Math.max(100, Number.parseInt(body.default_interval_km, 10) || 5000);
        const nextDate = body.next_maintenance_date ? String(body.next_maintenance_date).trim() : null;
        const created = {
          id: nextId('vehicles'),
          customer_id: customerId,
          make,
          model,
          year: body.year ? Number.parseInt(body.year, 10) : null,
          plate_number: plateNumber,
          vin: String(body.vin || '').trim(),
          current_mileage: currentMileage,
          default_interval_days: intervalDays,
          default_interval_km: intervalKm,
          next_maintenance_date: nextDate || null,
          next_maintenance_mileage: nextDate ? currentMileage + intervalKm : null,
          next_maintenance_type: String(body.next_maintenance_type || 'صيانة دورية شاملة').trim(),
          reminder_sent_for_date: null,
        };
        db.vehicles.push(created);
        saveStore();
        return { vehicle: created };
      }

      const vehMatch = pathname.match(/^\/api\/vehicles\/(\d+)$/);
      if (method === 'PUT' && vehMatch) {
        const id = Number(vehMatch[1]);
        const v = db.vehicles.find((x) => x.id === id);
        if (!v) throw new Error('المركبة غير موجودة');
        const prevDate = v.next_maintenance_date;
        if (body.make !== undefined) v.make = String(body.make).trim();
        if (body.model !== undefined) v.model = String(body.model).trim();
        if (body.year !== undefined) v.year = body.year ? Number.parseInt(body.year, 10) : null;
        if (body.plate_number !== undefined) v.plate_number = String(body.plate_number).trim();
        if (body.vin !== undefined) v.vin = String(body.vin).trim();
        if (body.current_mileage !== undefined) {
          v.current_mileage = Number.parseInt(body.current_mileage, 10) || 0;
        }
        if (body.default_interval_days !== undefined) {
          v.default_interval_days = Math.max(1, Number.parseInt(body.default_interval_days, 10) || 90);
        }
        if (body.default_interval_km !== undefined) {
          v.default_interval_km = Math.max(100, Number.parseInt(body.default_interval_km, 10) || 5000);
        }
        if (body.next_maintenance_date !== undefined) {
          v.next_maintenance_date = body.next_maintenance_date
            ? String(body.next_maintenance_date).trim()
            : null;
        }
        if (body.next_maintenance_type !== undefined) {
          v.next_maintenance_type = String(body.next_maintenance_type).trim();
        }
        if (v.next_maintenance_date !== prevDate) {
          v.reminder_sent_for_date = null;
        }
        saveStore();
        return { vehicle: v };
      }

      if (method === 'DELETE' && vehMatch) {
        const id = Number(vehMatch[1]);
        db.vehicles = db.vehicles.filter((v) => v.id !== id);
        db.maintenance_records = db.maintenance_records.filter((m) => m.vehicle_id !== id);
        db.reminders_log = db.reminders_log.filter((r) => r.vehicle_id !== id);
        saveStore();
        return { deleted: true };
      }

      if (method === 'GET' && pathname === '/api/maintenance') {
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        const records = [...db.maintenance_records]
          .sort((a, b) => b.service_date.localeCompare(a.service_date) || b.id - a.id)
          .map((m) => {
            const v = db.vehicles.find((x) => x.id === m.vehicle_id) || {};
            const c = db.customers.find((x) => x.id === v.customer_id) || {};
            return {
              ...m,
              make: v.make || '',
              model: v.model || '',
              year: v.year || null,
              plate_number: v.plate_number || '',
              customer_name: c.name || '',
              customer_phone: c.phone || '',
            };
          })
          .filter((m) => {
            if (!q) return true;
            return [m.customer_name, m.customer_phone, m.plate_number, m.service_type].some((f) =>
              String(f || '').toLowerCase().includes(q)
            );
          });
        return { records };
      }

      if (method === 'POST' && pathname === '/api/maintenance') {
        const vehicleId = Number(body.vehicle_id);
        const v = db.vehicles.find((x) => x.id === vehicleId);
        if (!v) throw new Error('المركبة غير موجودة');

        const serviceDate = body.service_date ? String(body.service_date).trim() : effectiveToday;
        const serviceType = String(body.service_type || '').trim();
        if (!serviceType) throw new Error('نوع الصيانة مطلوب');

        const mileage =
          body.mileage !== undefined && body.mileage !== ''
            ? Number.parseInt(body.mileage, 10) || 0
            : v.current_mileage || 0;
        const cost = Number.parseFloat(body.cost) || 0;
        const nextDate = body.next_maintenance_date
          ? String(body.next_maintenance_date).trim()
          : addDaysToDateStr(serviceDate, v.default_interval_days || 90);
        const nextMileage =
          body.next_maintenance_mileage !== undefined && body.next_maintenance_mileage !== ''
            ? Number.parseInt(body.next_maintenance_mileage, 10)
            : mileage + (v.default_interval_km || 5000);

        const rec = {
          id: nextId('maintenance_records'),
          vehicle_id: vehicleId,
          service_date: serviceDate,
          service_type: serviceType,
          mileage,
          cost,
          notes: String(body.notes || '').trim(),
          next_maintenance_date: nextDate,
          next_maintenance_mileage: nextMileage,
        };
        db.maintenance_records.push(rec);

        if (nextDate !== v.next_maintenance_date) {
          v.reminder_sent_for_date = null;
        }
        v.current_mileage = Math.max(v.current_mileage || 0, mileage);
        v.next_maintenance_date = nextDate;
        v.next_maintenance_mileage = nextMileage;
        if (body.next_maintenance_type) {
          v.next_maintenance_type = String(body.next_maintenance_type).trim();
        }
        saveStore();
        return { record: rec };
      }

      const maintMatch = pathname.match(/^\/api\/maintenance\/(\d+)$/);
      if (method === 'DELETE' && maintMatch) {
        const id = Number(maintMatch[1]);
        db.maintenance_records = db.maintenance_records.filter((m) => m.id !== id);
        saveStore();
        return { deleted: true };
      }

      if (method === 'GET' && pathname === '/api/reminders') {
        const queue = listUpcomingAndDue();
        const logs = db.reminders_log.slice(0, 100).map((r) => {
          const v = db.vehicles.find((x) => x.id === r.vehicle_id) || {};
          const c = db.customers.find((x) => x.id === r.customer_id) || {};
          return {
            ...r,
            customer_name: c.name || '',
            customer_phone: c.phone || '',
            make: v.make || '',
            model: v.model || '',
            plate_number: v.plate_number || '',
          };
        });
        return { today: effectiveToday, queue, logs };
      }

      if (method === 'POST' && pathname === '/api/reminders/run') {
        return runDueRemindersBatch({
          triggerType: 'manual',
          includeOverdue: Boolean(body.include_overdue),
        });
      }

      const sendMatch = pathname.match(/^\/api\/reminders\/send\/(\d+)$/);
      if (method === 'POST' && sendMatch) {
        return sendVehicleReminder(Number(sendMatch[1]), {
          triggerType: 'manual',
          channelOverride: body.channel || null,
        });
      }

      // Accounting: customer invoices (receivable) and supplier debts (payable)
      if (method === 'GET' && pathname === '/api/accounting') {
        const direction = url.searchParams.get('direction') || 'all';
        const status = url.searchParams.get('status') || 'all';
        const customerId = Number.parseInt(url.searchParams.get('customer_id'), 10);
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();

        let items = listTransactions();
        if (direction !== 'all') items = items.filter((t) => t.direction === direction);
        if (Number.isInteger(customerId)) {
          items = items.filter((t) => t.customer_id === customerId);
        }
        if (status === 'open') items = items.filter((t) => t.remaining > 0);
        else if (status !== 'all') items = items.filter((t) => t.status === status);
        if (q) {
          items = items.filter((t) =>
            [t.party_name, t.party_phone, t.service_type, t.notes].some((f) =>
              String(f || '').toLowerCase().includes(q)
            )
          );
        }

        return {
          today: effectiveToday,
          transactions: items,
          summary: financeSummary(),
        };
      }

      const paymentMatch = pathname.match(/^\/api\/accounting\/(\d+)\/payment$/);
      if (method === 'POST' && paymentMatch) {
        const id = Number(paymentMatch[1]);
        const tx = db.transactions.find((t) => t.id === id);
        if (!tx) throw new Error('الفاتورة غير موجودة');
        const payment = AccountingCore.round2(Number(body.amount));
        if (!Number.isFinite(payment) || !(payment > 0)) {
          throw new Error('مبلغ السداد يجب أن يكون أكبر من صفر');
        }
        const current = enrichTransaction(tx);
        if (current.remaining <= 0) throw new Error('هذه الفاتورة مسددة بالكامل');
        if (payment > current.remaining) {
          throw new Error('مبلغ السداد أكبر من المبلغ المتبقي');
        }
        tx.paid_amount = AccountingCore.round2(current.paid_amount + payment);
        saveStore();
        return {
          transaction: enrichTransaction(tx),
          summary: financeSummary(),
        };
      }

      const transactionMatch = pathname.match(/^\/api\/accounting\/(\d+)$/);
      if (method === 'POST' && pathname === '/api/accounting') {
        const values = parseTransactionInput(body);
        const created = {
          id: nextId('transactions'),
          ...values,
          created_at: formatLocalDateTime(new Date()),
          updated_at: formatLocalDateTime(new Date()),
        };
        db.transactions.push(created);
        saveStore();
        return {
          transaction: enrichTransaction(created),
          summary: financeSummary(),
        };
      }

      if (method === 'PUT' && transactionMatch) {
        const id = Number(transactionMatch[1]);
        const tx = db.transactions.find((t) => t.id === id);
        if (!tx) throw new Error('الفاتورة غير موجودة');
        const values = parseTransactionInput(body, tx);
        Object.assign(tx, values, { updated_at: formatLocalDateTime(new Date()) });
        saveStore();
        return {
          transaction: enrichTransaction(tx),
          summary: financeSummary(),
        };
      }

      if (method === 'DELETE' && transactionMatch) {
        const id = Number(transactionMatch[1]);
        const before = db.transactions.length;
        db.transactions = db.transactions.filter((t) => t.id !== id);
        if (db.transactions.length === before) throw new Error('الفاتورة غير موجودة');
        saveStore();
        return { deleted: true, summary: financeSummary() };
      }

      if (method === 'POST' && pathname === '/api/whatsapp/test') {
        const mode = db.settings.delivery_mode;
        if (!['whatsapp_cloud', 'whatsapp_gateway'].includes(mode)) {
          return {
            ok: false,
            status: 'failed',
            channel: 'whatsapp',
            recipient: String(body.to || '').trim(),
            error: 'اختر وضع إرسال واتساب التلقائي أولاً من إعدادات قناة الإرسال',
          };
        }
        const phone = String(body.to || db.settings.workshop_phone || '').trim();
        const sampleItem = {
          customer_name: 'عميل تجريبي',
          customer_phone: phone,
          customer_email: '',
          make: 'تويوتا',
          model: 'كامري',
          year: 2024,
          plate_number: 'أ ب ج 1234',
          next_maintenance_date: addDaysToDateStr(effectiveToday, 7),
          next_maintenance_type: 'صيانة دورية',
          days_left: 7,
          days_left_label: formatDaysLeftArabic(7),
        };
        const message = renderReminderMessage(
          db.settings.message_template,
          sampleItem,
          db.settings,
          effectiveToday
        );
        return WhatsAppDeliveryApi.sendWhatsApp({
          settings: db.settings,
          item: sampleItem,
          message,
          phone,
          fetchImpl,
        });
      }

      // Permanently delete all operational data (settings are kept)
      if (method === 'DELETE' && pathname === '/api/data') {
        db.customers = [];
        db.vehicles = [];
        db.maintenance_records = [];
        db.reminders_log = [];
        db.transactions = [];
        db.seq = {
          customers: 0,
          vehicles: 0,
          maintenance_records: 0,
          reminders_log: 0,
          transactions: 0,
        };
        saveStore();
        return {
          deleted: true,
          message: 'تم حذف جميع بيانات الزبائن والمركبات والسجلات والديون نهائياً',
        };
      }

      if (method === 'GET' && pathname === '/api/settings') {
        return { settings: { ...db.settings } };
      }

      if (method === 'PUT' && pathname === '/api/settings') {
        if (body.reminder_days_before !== undefined) {
          const days = Number.parseInt(body.reminder_days_before, 10);
          if (Number.isNaN(days) || days < 1 || days > 60) {
            throw new Error('عدد أيام التذكير المسبق يجب أن يكون بين 1 و 60 يوماً');
          }
          db.settings.reminder_days_before = String(days);
        }
        for (const k of [
          'workshop_name',
          'workshop_phone',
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
        ]) {
          if (body[k] !== undefined) db.settings[k] = String(body[k]);
        }
        saveStore();
        return { settings: { ...db.settings } };
      }

      throw new Error('المسار غير مدعوم');
    }

    return {
      handleRequest,
      runDueRemindersBatch,
      exportBackup: () => JSON.stringify(db, null, 2),
      importBackup: (rawJson) => {
        const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
        if (!Array.isArray(parsed.customers) || !Array.isArray(parsed.vehicles)) {
          throw new Error('ملف النسخة الاحتياطية غير صالح');
        }
        db = {
          seq: {
            customers: 100,
            vehicles: 100,
            maintenance_records: 100,
            reminders_log: 100,
            transactions: 100,
            ...(parsed.seq || {}),
          },
          settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
          customers: parsed.customers,
          vehicles: parsed.vehicles,
          maintenance_records: parsed.maintenance_records || [],
          reminders_log: parsed.reminders_log || [],
          transactions: Array.isArray(parsed.transactions) ? parsed.transactions : [],
        };
        saveStore();
        return true;
      },
    };
  }

  return { createEngine, DEFAULT_SETTINGS };
});
