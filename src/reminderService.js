const { formatLocalDate, addDaysToDateStr, diffDays } = require('./db');
const WhatsAppDelivery = require('../public/whatsapp');

function getSettingsMap(db) {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const map = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return map;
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
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  if (digits.startsWith('05') && digits.length === 10) {
    digits = `966${digits.slice(1)}`;
  }
  return digits;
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

function buildWhatsAppUrl(phone, message) {
  const normalized = normalizePhoneForWhatsApp(phone);
  if (!normalized) return null;
  return `https://wa.me/${normalized}?text=${encodeURIComponent(message)}`;
}

function listUpcomingAndDueVehicles(db, { todayStr = formatLocalDate(new Date()) } = {}) {
  const settings = getSettingsMap(db);
  const leadDays = Math.max(1, Number.parseInt(settings.reminder_days_before || '7', 10) || 7);

  const rows = db
    .prepare(`
      SELECT
        v.*,
        c.name AS customer_name,
        c.phone AS customer_phone,
        c.email AS customer_email,
        c.preferred_channel AS preferred_channel
      FROM vehicles v
      JOIN customers c ON c.id = v.customer_id
      WHERE v.next_maintenance_date IS NOT NULL
        AND v.next_maintenance_date != ''
      ORDER BY v.next_maintenance_date ASC, v.id ASC
    `)
    .all();

  return rows.map((row) => {
    const daysLeft = diffDays(todayStr, row.next_maintenance_date);
    const reminderDate = addDaysToDateStr(row.next_maintenance_date, -leadDays);
    const alreadyReminded = row.reminder_sent_for_date === row.next_maintenance_date;
    const isDueForReminder = daysLeft >= 0 && daysLeft <= leadDays;
    const isOverdue = daysLeft < 0;

    let reminderStatus = 'scheduled';
    if (alreadyReminded) {
      reminderStatus = 'reminded';
    } else if (isOverdue) {
      reminderStatus = 'overdue';
    } else if (isDueForReminder) {
      reminderStatus = 'due_now';
    }

    const messagePreview = renderReminderMessage(
      settings.message_template,
      row,
      settings,
      todayStr
    );

    return {
      ...row,
      days_left: daysLeft,
      days_left_label: formatDaysLeftArabic(daysLeft),
      reminder_target_date: reminderDate,
      already_reminded: alreadyReminded,
      is_due_for_reminder: isDueForReminder,
      is_overdue: isOverdue,
      reminder_status: reminderStatus,
      message_preview: messagePreview,
      whatsapp_url: buildWhatsAppUrl(row.customer_phone, messagePreview),
    };
  });
}

async function deliverMessage({ settings, item, message, channel, fetchImpl = fetch }) {
  const mode = settings.delivery_mode || 'simulation';
  const recipient =
    channel === 'email' ? item.customer_email || item.customer_phone : item.customer_phone;

  if (mode === 'whatsapp_cloud' || mode === 'whatsapp_gateway') {
    return WhatsAppDelivery.sendWhatsApp({
      settings,
      item,
      message,
      phone: item.customer_phone,
      fetchImpl,
    });
  }

  if (mode === 'webhook') {
    if (!settings.webhook_url) {
      return {
        ok: false,
        status: 'failed',
        channel,
        recipient,
        error: 'لم يتم تحديد رابط Webhook في الإعدادات',
      };
    }
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (settings.webhook_secret) {
        headers.Authorization = `Bearer ${settings.webhook_secret}`;
      }
      const res = await fetchImpl(settings.webhook_url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          event: 'maintenance_reminder',
          channel,
          recipient,
          customer: {
            id: item.customer_id,
            name: item.customer_name,
            phone: item.customer_phone,
            email: item.customer_email,
          },
          vehicle: {
            id: item.id,
            make: item.make,
            model: item.model,
            year: item.year,
            plate_number: item.plate_number,
            next_maintenance_date: item.next_maintenance_date,
            next_maintenance_type: item.next_maintenance_type,
          },
          message,
        }),
      });
      if (!res.ok) {
        return {
          ok: false,
          status: 'failed',
          channel,
          recipient,
          error: `استجابة Webhook غير صالحة: HTTP ${res.status}`,
        };
      }
      return { ok: true, status: 'sent', channel, recipient, error: '' };
    } catch (err) {
      return {
        ok: false,
        status: 'failed',
        channel,
        recipient,
        error: err.message || 'تعذر الاتصال بخادم Webhook',
      };
    }
  }

  if (mode === 'resend_email') {
    if (!settings.resend_api_key || !settings.resend_from_email) {
      return {
        ok: false,
        status: 'failed',
        channel: 'email',
        recipient: item.customer_email || '',
        error: 'بيانات Resend API أو بريد المرسل غير مكتملة في الإعدادات',
      };
    }
    if (!item.customer_email) {
      return {
        ok: false,
        status: 'failed',
        channel: 'email',
        recipient: '',
        error: 'لا يوجد بريد إلكتروني مسجل لهذا الزبون',
      };
    }
    try {
      const res = await fetchImpl('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${settings.resend_api_key}`,
        },
        body: JSON.stringify({
          from: settings.resend_from_email,
          to: [item.customer_email],
          subject: `تذكير بموعد صيانة السيارة - ${item.plate_number}`,
          text: message,
        }),
      });
      if (!res.ok) {
        const bodyText = await res.text();
        return {
          ok: false,
          status: 'failed',
          channel: 'email',
          recipient: item.customer_email,
          error: `فشل إرسال البريد: HTTP ${res.status} ${bodyText.slice(0, 120)}`,
        };
      }
      return {
        ok: true,
        status: 'sent',
        channel: 'email',
        recipient: item.customer_email,
        error: '',
      };
    } catch (err) {
      return {
        ok: false,
        status: 'failed',
        channel: 'email',
        recipient: item.customer_email,
        error: err.message || 'تعذر إرسال البريد الإلكتروني',
      };
    }
  }

  // Default: simulation / local outbox mode (records exact message & opens WhatsApp link manually if desired)
  return {
    ok: true,
    status: 'simulated',
    channel,
    recipient,
    error: '',
  };
}

async function sendVehicleReminder(
  db,
  vehicleId,
  {
    triggerType = 'manual',
    channelOverride = null,
    todayStr = formatLocalDate(new Date()),
    fetchImpl = fetch,
  } = {}
) {
  const settings = getSettingsMap(db);
  const items = listUpcomingAndDueVehicles(db, { todayStr });
  const item = items.find((v) => v.id === Number(vehicleId));
  if (!item) {
    throw Object.assign(new Error('المركبة غير موجودة أو لا تملك موعد صيانة قادم محدد'), {
      statusCode: 404,
    });
  }

  const channel = channelOverride || item.preferred_channel || 'whatsapp';
  const message = renderReminderMessage(settings.message_template, item, settings, todayStr);
  const result = await deliverMessage({ settings, item, message, channel, fetchImpl });

  const insertLog = db.prepare(`
    INSERT INTO reminders_log (
      vehicle_id, customer_id, scheduled_maintenance_date,
      channel, recipient, message, status, trigger_type, error_message
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const info = insertLog.run(
    item.id,
    item.customer_id,
    item.next_maintenance_date,
    result.channel,
    result.recipient,
    message,
    result.status,
    triggerType,
    result.error
  );

  if (result.ok) {
    db.prepare(
      `UPDATE vehicles SET reminder_sent_for_date = ?, updated_at = datetime('now', 'localtime') WHERE id = ?`
    ).run(item.next_maintenance_date, item.id);
  }

  return {
    log_id: Number(info.lastInsertRowid),
    ok: result.ok,
    status: result.status,
    channel: result.channel,
    recipient: result.recipient,
    message,
    error: result.error,
    whatsapp_url: buildWhatsAppUrl(item.customer_phone, message),
  };
}

async function runDueRemindersBatch(
  db,
  {
    triggerType = 'auto',
    includeOverdue = false,
    todayStr = formatLocalDate(new Date()),
    fetchImpl = fetch,
  } = {}
) {
  const settings = getSettingsMap(db);
  if (triggerType === 'auto' && settings.auto_reminder_enabled === 'false') {
    return { checked: 0, sent: 0, failed: 0, skipped: true, results: [] };
  }

  const items = listUpcomingAndDueVehicles(db, { todayStr });
  const targets = items.filter((item) => {
    if (item.already_reminded) return false;
    if (item.is_due_for_reminder) return true;
    if (includeOverdue && item.is_overdue) return true;
    return false;
  });

  const results = [];
  let sent = 0;
  let failed = 0;

  for (const target of targets) {
    const res = await sendVehicleReminder(db, target.id, {
      triggerType,
      todayStr,
      fetchImpl,
    });
    if (res.ok) sent += 1;
    else failed += 1;
    results.push({
      vehicle_id: target.id,
      customer_name: target.customer_name,
      plate_number: target.plate_number,
      next_maintenance_date: target.next_maintenance_date,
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

async function sendWhatsAppTestMessage(
  db,
  { to, fetchImpl = fetch, todayStr = formatLocalDate(new Date()) } = {}
) {
  const settings = getSettingsMap(db);
  if (!['whatsapp_cloud', 'whatsapp_gateway'].includes(settings.delivery_mode)) {
    return {
      ok: false,
      status: 'failed',
      channel: 'whatsapp',
      recipient: String(to || '').trim(),
      error: 'اختر وضع إرسال واتساب التلقائي أولاً من إعدادات قناة الإرسال',
    };
  }

  const phone = String(to || settings.workshop_phone || '').trim();
  const sampleItem = {
    customer_name: 'عميل تجريبي',
    customer_phone: phone,
    customer_email: '',
    make: 'تويوتا',
    model: 'كامري',
    year: 2024,
    plate_number: 'أ ب ج 1234',
    next_maintenance_date: addDaysToDateStr(todayStr, 7),
    next_maintenance_type: 'صيانة دورية',
    days_left: 7,
    days_left_label: formatDaysLeftArabic(7),
  };
  const message = renderReminderMessage(settings.message_template, sampleItem, settings, todayStr);
  return WhatsAppDelivery.sendWhatsApp({ settings, item: sampleItem, message, phone, fetchImpl });
}

module.exports = {
  getSettingsMap,
  formatDaysLeftArabic,
  normalizePhoneForWhatsApp,
  renderReminderMessage,
  buildWhatsAppUrl,
  listUpcomingAndDueVehicles,
  sendVehicleReminder,
  runDueRemindersBatch,
  sendWhatsAppTestMessage,
};
