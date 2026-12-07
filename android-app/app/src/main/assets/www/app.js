const state = {
  view: 'dashboard',
  reminderTab: 'due',
  dashboard: null,
  customers: [],
  vehicles: [],
  maintenance: [],
  reminders: { queue: [], logs: [] },
  settings: {},
};

const VIEW_META = {
  dashboard: {
    title: 'لوحة التحكم',
    subtitle: 'متابعة مواعيد الصيانة الدورية والتنبيهات المستحقة قبل أسبوع',
  },
  customers: {
    title: 'الزبائن والمركبات',
    subtitle: 'حفظ سجلات الزبائن وسياراتهم وتحديد مواعيد الصيانة القادمة',
  },
  maintenance: {
    title: 'سجل الصيانة والمواعيد',
    subtitle: 'توثيق عمليات الصيانة الدورية واحتساب الموعد القادم تلقائياً',
  },
  reminders: {
    title: 'مركز التذكيرات (قبل أسبوع)',
    subtitle: 'متابعة وإرسال تذكيرات الصيانة قبل الموعد بـ 7 أيام عبر الواتساب أو البريد أو Webhook',
  },
  settings: {
    title: 'إعدادات التذكير والمركز',
    subtitle: 'ضبط بيانات المركز، مدة التذكير المسبق، وقوالب الرسائل',
  },
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDateBadge(str) {
  if (!str) return '—';
  return `<span class="ltr-nowrap" dir="ltr">${escapeHtml(str)}</span>`;
}

function addDaysISO(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function todayISO() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

const IS_STANDALONE =
  window.location.protocol === 'file:' ||
  Boolean(window.AndroidBridge) ||
  window.location.hostname === 'appassets.androidplatform.net' ||
  new URLSearchParams(window.location.search).get('standalone') === '1';

function nativePostJson(url, headers, body) {
  return new Promise((resolve, reject) => {
    const callbackId = `__nativeHttpCb_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    window.__nativeHttpResult =
      window.__nativeHttpResult ||
      ((id, payload) => {
        const fn = window[id];
        if (typeof fn === 'function') {
          delete window[id];
          fn(payload);
        }
      });
    window[callbackId] = (payload) => {
      delete window[callbackId];
      try {
        const data = typeof payload === 'string' ? JSON.parse(payload) : payload;
        if (!data) {
          reject(new Error('استجابة غير صالحة من الشبكة'));
          return;
        }
        if (data.error && !data.status) {
          reject(new Error(data.error));
          return;
        }
        resolve({
          ok: Boolean(data.ok),
          status: Number(data.status) || 0,
          text: async () => data.body || '',
          json: async () => JSON.parse(data.body || '{}'),
        });
      } catch (err) {
        reject(err);
      }
    };
    try {
      window.AndroidBridge.httpPost(
        url,
        JSON.stringify(headers || {}),
        body === undefined || body === null ? '' : body,
        callbackId
      );
    } catch (err) {
      delete window[callbackId];
      reject(err);
    }
  });
}

const nativeFetchImpl =
  window.AndroidBridge && typeof window.AndroidBridge.httpPost === 'function'
    ? (url, init = {}) =>
        nativePostJson(url, init.headers || {}, init.body === undefined ? '' : init.body)
    : null;

const localEngine =
  IS_STANDALONE && window.LocalMaintenanceEngine
    ? window.LocalMaintenanceEngine.createEngine({
        storage: window.localStorage,
        seed: true,
        fetchImpl: nativeFetchImpl,
        notifyFn: (title, body) => {
          if (window.AndroidBridge && typeof window.AndroidBridge.showReminderNotification === 'function') {
            window.AndroidBridge.showReminderNotification(title, body);
          }
        },
      })
    : null;

async function api(url, options = {}) {
  if (localEngine) {
    return localEngine.handleRequest(url, options);
  }
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `خطأ في الخادم (${res.status})`);
  }
  return data;
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

function openModal(title, html) {
  document.getElementById('modalTitle').textContent = title;
  document.getElementById('modalBody').innerHTML = html;
  document.getElementById('modalBackdrop').classList.remove('hidden');
}

function closeModal() {
  document.getElementById('modalBackdrop').classList.add('hidden');
  document.getElementById('modalBody').innerHTML = '';
}

function channelLabel(ch) {
  if (ch === 'whatsapp') return 'واتساب';
  if (ch === 'sms') return 'رسالة نصية SMS';
  if (ch === 'email') return 'بريد إلكتروني';
  return ch || 'واتساب';
}

function statusBadge(vehicle) {
  if (!vehicle.next_maintenance_date) {
    return '<span class="badge badge-neutral">بدون موعد محدد</span>';
  }
  if (vehicle.already_reminded) {
    return `<span class="badge badge-success">تم التذكير (${escapeHtml(vehicle.days_left_label)})</span>`;
  }
  if (vehicle.is_overdue) {
    return `<span class="badge badge-danger">${escapeHtml(vehicle.days_left_label)}</span>`;
  }
  if (vehicle.is_due_for_reminder) {
    return `<span class="badge badge-warning">مستحق للتذكير • ${escapeHtml(vehicle.days_left_label)}</span>`;
  }
  return `<span class="badge badge-primary">مجدول • ${escapeHtml(vehicle.days_left_label)}</span>`;
}

function switchView(viewName) {
  state.view = viewName;
  document.querySelectorAll('.nav-item, .mobile-nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  const meta = VIEW_META[viewName] || VIEW_META.dashboard;
  document.getElementById('pageTitle').textContent = meta.title;
  document.getElementById('pageSubtitle').textContent = meta.subtitle;
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebarBackdrop').classList.add('hidden');

  if (viewName === 'dashboard') loadDashboard();
  if (viewName === 'customers') loadCustomers();
  if (viewName === 'maintenance') loadMaintenance();
  if (viewName === 'reminders') loadReminders();
  if (viewName === 'settings') loadSettings();
}

function updateDueBadges(count) {
  ['navDueBadge', 'mobileDueBadge'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = String(count);
    el.classList.toggle('hidden', count === 0);
  });
}

function phoneLinkHtml(phone) {
  if (!phone) return '';
  const clean = String(phone).replace(/[^\d+]/g, '');
  return `<a class="phone-link ltr-nowrap" href="tel:${escapeHtml(clean)}" dir="ltr">${escapeHtml(phone)}</a>`;
}

async function refreshGlobalIndicators() {
  try {
    const [dash, settingsRes] = await Promise.all([
      api('/api/dashboard'),
      api('/api/settings'),
    ]);
    state.dashboard = dash;
    state.settings = settingsRes.settings;

    const duePending = dash.stats.due_pending_count;
    updateDueBadges(duePending);

    document.getElementById('sidebarWorkshopName').textContent =
      state.settings.workshop_name || 'إدارة صيانة السيارات';

    const leadDays = state.settings.reminder_days_before || '7';
    document.getElementById('leadDaysText').textContent = leadDays;
    const pill = document.getElementById('schedulerStatusPill');
    const enabled = state.settings.auto_reminder_enabled !== 'false';
    pill.classList.toggle('disabled', !enabled);
    pill.querySelector('span:last-child').textContent = enabled
      ? `الفحص التلقائي مفعل (قبل ${leadDays} أيام)`
      : 'الفحص التلقائي متوقف (إرسال يدوي)';
  } catch (err) {
    console.error(err);
  }
}

async function loadDashboard() {
  const dash = await api('/api/dashboard');
  state.dashboard = dash;

  updateDueBadges(dash.stats.due_pending_count);

  document.getElementById('dashboardKpis').innerHTML = `
    <div class="kpi-card primary">
      <div class="kpi-label">إجمالي الزبائن والمركبات</div>
      <div class="kpi-value">${dash.stats.customers} <span style="font-size:1rem;font-weight:500;color:var(--text-muted)">/ ${dash.stats.vehicles} سيارة</span></div>
      <div class="kpi-note">سجل كامل للعملاء ومركباتهم</div>
    </div>
    <div class="kpi-card warning">
      <div class="kpi-label">مواعيد خلال ${dash.lead_days} أيام (أسبوع)</div>
      <div class="kpi-value">${dash.stats.due_window_count}</div>
      <div class="kpi-note">بانتظار الإرسال الآن: ${dash.stats.due_pending_count}</div>
    </div>
    <div class="kpi-card danger">
      <div class="kpi-label">صيانات متأخرة</div>
      <div class="kpi-value">${dash.stats.overdue_count}</div>
      <div class="kpi-note">تجاوزت تاريخ الصيانة المحدد</div>
    </div>
    <div class="kpi-card success">
      <div class="kpi-label">تذكيرات مرسلة / مسجلة</div>
      <div class="kpi-value">${dash.stats.reminders_sent}</div>
      <div class="kpi-note">إجمالي عمليات الصيانة: ${dash.stats.maintenance_records}</div>
    </div>
  `;

  const dueEl = document.getElementById('dashboardDueList');
  if (dash.due_window.length === 0) {
    dueEl.innerHTML = '<div class="empty-state">لا توجد سيارات مستحقة للتذكير خلال الأيام السبعة القادمة.</div>';
  } else {
    dueEl.innerHTML = `<div class="mini-list">${dash.due_window
      .map(
        (v) => `
      <div class="mini-item">
        <div class="mini-item-main">
          <div class="mini-item-title">${escapeHtml(v.customer_name)} — ${escapeHtml(v.make)} ${escapeHtml(v.model)} (${escapeHtml(v.plate_number)})</div>
          <div class="mini-item-meta">
            الموعد القادم: <strong>${formatDateBadge(v.next_maintenance_date)}</strong> • ${statusBadge(v)}
          </div>
        </div>
        <div class="mini-item-actions">
          ${
            v.whatsapp_url
              ? `<a class="btn btn-sm btn-whatsapp" href="${escapeHtml(v.whatsapp_url)}" target="_blank" rel="noopener">واتساب</a>`
              : ''
          }
          <button class="btn btn-sm btn-outline" data-send-reminder="${v.id}">
            ${v.already_reminded ? 'إعادة إرسال' : 'إرسال تذكير'}
          </button>
        </div>
      </div>`
      )
      .join('')}</div>`;
  }

  const overdueEl = document.getElementById('dashboardOverdueList');
  if (dash.overdue.length === 0) {
    overdueEl.innerHTML = '<div class="empty-state">ممتاز! لا توجد صيانات متأخرة حالياً.</div>';
  } else {
    overdueEl.innerHTML = `<div class="mini-list">${dash.overdue
      .map(
        (v) => `
      <div class="mini-item">
        <div class="mini-item-main">
          <div class="mini-item-title">${escapeHtml(v.customer_name)} — ${escapeHtml(v.make)} ${escapeHtml(v.model)}</div>
          <div class="mini-item-meta">
            كان الموعد: <strong>${formatDateBadge(v.next_maintenance_date)}</strong> • ${statusBadge(v)}
          </div>
        </div>
        <div class="mini-item-actions">
          <button class="btn btn-sm btn-primary" data-record-vehicle="${v.id}">تسجيل الصيانة</button>
          <button class="btn btn-sm btn-outline" data-send-reminder="${v.id}">تذكير</button>
        </div>
      </div>`
      )
      .join('')}</div>`;
  }

  const recMaintEl = document.getElementById('dashboardRecentMaintenance');
  if (dash.recent_maintenance.length === 0) {
    recMaintEl.innerHTML = '<div class="empty-state">لا توجد عمليات صيانة مسجلة بعد.</div>';
  } else {
    recMaintEl.innerHTML = `<div class="mini-list">${dash.recent_maintenance
      .map(
        (m) => `
      <div class="mini-item">
        <div class="mini-item-main">
          <div class="mini-item-title">${escapeHtml(m.service_type)}</div>
          <div class="mini-item-meta">
            ${escapeHtml(m.customer_name)} • ${escapeHtml(m.make)} ${escapeHtml(m.model)} (${escapeHtml(m.plate_number)}) • بتاريخ ${formatDateBadge(m.service_date)}
          </div>
        </div>
        <span class="badge badge-neutral">${Number(m.mileage || 0).toLocaleString()} كم</span>
      </div>`
      )
      .join('')}</div>`;
  }

  const recRemEl = document.getElementById('dashboardRecentReminders');
  if (dash.recent_reminders.length === 0) {
    recRemEl.innerHTML = '<div class="empty-state">لم يتم إرسال أي تذكيرات حتى الآن.</div>';
  } else {
    recRemEl.innerHTML = `<div class="mini-list">${dash.recent_reminders
      .map(
        (r) => `
      <div class="mini-item">
        <div class="mini-item-main">
          <div class="mini-item-title">${escapeHtml(r.customer_name)} — ${escapeHtml(r.plate_number)}</div>
          <div class="mini-item-meta">
            موعد الصيانة: ${formatDateBadge(r.scheduled_maintenance_date)} • القناة: ${channelLabel(r.channel)} • ${formatDateBadge(r.sent_at)}
          </div>
        </div>
        <span class="badge ${r.status === 'failed' ? 'badge-danger' : 'badge-success'}">
          ${r.status === 'sent' ? 'مرسل' : r.status === 'simulated' ? 'مسجل (محاكاة)' : 'فشل'}
        </span>
      </div>`
      )
      .join('')}</div>`;
  }
}

async function loadCustomers() {
  const q = document.getElementById('customerSearchInput').value.trim();
  const data = await api(`/api/customers${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  state.customers = data.customers;

  const container = document.getElementById('customersList');
  if (state.customers.length === 0) {
    container.innerHTML =
      '<div class="card empty-state" style="grid-column:1/-1">لا يوجد زبائن مطابقون للبحث. أضف زبوناً جديداً للبدء.</div>';
    return;
  }

  container.innerHTML = state.customers
    .map((c) => {
      const vehiclesHtml =
        c.vehicles.length === 0
          ? '<div class="muted">لا توجد مركبات مسجلة لهذا الزبون بعد.</div>'
          : `<div class="vehicle-chip-list">${c.vehicles
              .map(
                (v) => `
            <div class="vehicle-box">
              <div class="vehicle-box-head">
                <span class="vehicle-title">${escapeHtml(v.make)} ${escapeHtml(v.model)} ${v.year ? escapeHtml(v.year) : ''} — <span dir="ltr">${escapeHtml(v.plate_number)}</span></span>
                ${statusBadge(v)}
              </div>
              <div class="vehicle-sub">
                <span>العداد: ${Number(v.current_mileage || 0).toLocaleString()} كم</span>
                <span>القادمة: <strong>${v.next_maintenance_date ? formatDateBadge(v.next_maintenance_date) : 'غير محدد'}</strong></span>
                ${v.reminder_target_date ? `<span>تاريخ التذكير: ${formatDateBadge(v.reminder_target_date)}</span>` : ''}
              </div>
              <div class="mini-item-actions" style="margin-top:8px;">
                <button class="btn btn-sm btn-primary" data-record-vehicle="${v.id}">+ صيانة</button>
                <button class="btn btn-sm btn-outline" data-edit-vehicle="${v.id}">تعديل الموعد</button>
                ${
                  v.next_maintenance_date
                    ? `<button class="btn btn-sm btn-outline" data-send-reminder="${v.id}">تذكير</button>`
                    : ''
                }
                <button class="btn btn-sm btn-danger-outline" data-delete-vehicle="${v.id}">حذف</button>
              </div>
            </div>`
              )
              .join('')}</div>`;

      return `
      <article class="customer-card">
        <div class="customer-top">
          <div>
            <h3 class="customer-name">${escapeHtml(c.name)}</h3>
            <div class="customer-contact">
              ${phoneLinkHtml(c.phone)}
              ${c.email ? ` • <span dir="ltr">${escapeHtml(c.email)}</span>` : ''}
            </div>
            <div class="customer-contact">التواصل المفضل: ${channelLabel(c.preferred_channel)}</div>
          </div>
          <button class="btn btn-sm btn-outline" data-view-customer="${c.id}">السجل الكامل</button>
        </div>
        ${c.notes ? `<div class="muted">${escapeHtml(c.notes)}</div>` : ''}
        ${vehiclesHtml}
        <div class="customer-actions">
          <button class="btn btn-sm btn-outline" data-add-vehicle-for="${c.id}">+ إضافة مركبة</button>
          <button class="btn btn-sm btn-outline" data-edit-customer="${c.id}">تعديل الزبون</button>
          <button class="btn btn-sm btn-danger-outline" data-delete-customer="${c.id}">حذف الزبون</button>
        </div>
      </article>`;
    })
    .join('');
}

async function loadMaintenance() {
  const q = document.getElementById('maintenanceSearchInput').value.trim();
  const data = await api(`/api/maintenance${q ? `?q=${encodeURIComponent(q)}` : ''}`);
  state.maintenance = data.records;

  const wrap = document.getElementById('maintenanceTableWrap');
  if (state.maintenance.length === 0) {
    wrap.innerHTML = '<div class="empty-state">لا توجد سجلات صيانة مسجلة حالياً.</div>';
    return;
  }

  wrap.innerHTML = `
    <table class="responsive-table">
      <thead>
        <tr>
          <th>تاريخ الصيانة</th>
          <th>الزبون</th>
          <th>المركبة واللوحة</th>
          <th>نوع الصيانة</th>
          <th>العداد</th>
          <th>التكلفة</th>
          <th>الموعد القادم</th>
          <th>ملاحظات</th>
          <th>إجراء</th>
        </tr>
      </thead>
      <tbody>
        ${state.maintenance
          .map(
            (m) => `
          <tr>
            <td data-label="تاريخ الصيانة">${formatDateBadge(m.service_date)}</td>
            <td data-label="الزبون">
              <div>
                <strong>${escapeHtml(m.customer_name)}</strong><br/>
                <span class="muted">${phoneLinkHtml(m.customer_phone)}</span>
              </div>
            </td>
            <td data-label="المركبة">${escapeHtml(m.make)} ${escapeHtml(m.model)} <span class="muted">(${escapeHtml(m.plate_number)})</span></td>
            <td data-label="نوع الصيانة">${escapeHtml(m.service_type)}</td>
            <td data-label="العداد">${Number(m.mileage || 0).toLocaleString()} كم</td>
            <td data-label="التكلفة">${Number(m.cost || 0).toFixed(0)}</td>
            <td data-label="الموعد القادم">
              <div>
                ${m.next_maintenance_date ? `<strong>${formatDateBadge(m.next_maintenance_date)}</strong>` : '—'}
                ${m.next_maintenance_mileage ? `<br/><span class="muted">${Number(m.next_maintenance_mileage).toLocaleString()} كم</span>` : ''}
              </div>
            </td>
            <td data-label="ملاحظات">${escapeHtml(m.notes || '—')}</td>
            <td data-label="إجراء">
              <button class="btn btn-sm btn-danger-outline" data-delete-maintenance="${m.id}">حذف</button>
            </td>
          </tr>`
          )
          .join('')}
      </tbody>
    </table>`;
}

async function loadReminders() {
  const data = await api('/api/reminders');
  state.reminders = data;
  renderRemindersTab();
}

function renderRemindersTab() {
  const tab = state.reminderTab;
  document.querySelectorAll('#reminderTabs .tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.rtab === tab);
  });

  const container = document.getElementById('remindersContent');
  const queue = state.reminders.queue || [];
  const logs = state.reminders.logs || [];

  if (tab === 'logs') {
    if (logs.length === 0) {
      container.innerHTML = '<div class="empty-state">سجل التذكيرات فارغ حالياً.</div>';
      return;
    }
    container.innerHTML = `
      <div class="table-wrap">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>وقت الإرسال</th>
              <th>الزبون والمركبة</th>
              <th>موعد الصيانة</th>
              <th>القناة والنوع</th>
              <th>الحالة</th>
              <th>نص الرسالة</th>
            </tr>
          </thead>
          <tbody>
            ${logs
              .map(
                (r) => `
              <tr>
                <td data-label="وقت الإرسال">${formatDateBadge(r.sent_at)}</td>
                <td data-label="الزبون والمركبة">
                  <div>
                    <strong>${escapeHtml(r.customer_name)}</strong><br/>
                    <span class="muted">${escapeHtml(r.make)} ${escapeHtml(r.model)} (${escapeHtml(r.plate_number)})</span>
                  </div>
                </td>
                <td data-label="موعد الصيانة">${formatDateBadge(r.scheduled_maintenance_date)}</td>
                <td data-label="القناة والنوع">
                  <div>
                    ${channelLabel(r.channel)} • <span class="muted">${r.trigger_type === 'auto' ? 'تلقائي' : 'يدوي'}</span>
                  </div>
                </td>
                <td data-label="الحالة">
                  <div>
                    <span class="badge ${r.status === 'failed' ? 'badge-danger' : 'badge-success'}">
                      ${r.status === 'sent' ? 'تم الإرسال' : r.status === 'simulated' ? 'محاكاة / مسجل' : 'فشل'}
                    </span>
                    ${r.error_message ? `<div class="muted" style="color:var(--danger)">${escapeHtml(r.error_message)}</div>` : ''}
                  </div>
                </td>
                <td data-label="نص الرسالة" class="td-stack" style="max-width:340px;"><div class="message-preview-box">${escapeHtml(r.message)}</div></td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>`;
    return;
  }

  let items = [];
  if (tab === 'due') items = queue.filter((v) => v.is_due_for_reminder);
  if (tab === 'overdue') items = queue.filter((v) => v.is_overdue);
  if (tab === 'upcoming') items = queue.filter((v) => !v.is_due_for_reminder && !v.is_overdue);

  if (items.length === 0) {
    container.innerHTML = '<div class="empty-state">لا توجد مركبات في هذه الفئة حالياً.</div>';
    return;
  }

  container.innerHTML = `
    <div class="table-wrap">
      <table class="responsive-table">
        <thead>
          <tr>
            <th>الزبون</th>
            <th>المركبة</th>
            <th>موعد الصيانة</th>
            <th>تاريخ التذكير (قبل أسبوع)</th>
            <th>الحالة</th>
            <th>معاينة الرسالة</th>
            <th>إرسال</th>
          </tr>
        </thead>
        <tbody>
          ${items
            .map(
              (v) => `
            <tr>
              <td data-label="الزبون">
                <div>
                  <strong>${escapeHtml(v.customer_name)}</strong><br/>
                  <span class="muted">${phoneLinkHtml(v.customer_phone)}</span>
                </div>
              </td>
              <td data-label="المركبة">
                <div>
                  ${escapeHtml(v.make)} ${escapeHtml(v.model)}<br/>
                  <span class="muted">${escapeHtml(v.plate_number)} • ${escapeHtml(v.next_maintenance_type || '')}</span>
                </div>
              </td>
              <td data-label="موعد الصيانة"><strong>${formatDateBadge(v.next_maintenance_date)}</strong></td>
              <td data-label="تاريخ التذكير">${formatDateBadge(v.reminder_target_date)}</td>
              <td data-label="الحالة">${statusBadge(v)}</td>
              <td data-label="معاينة الرسالة" class="td-stack" style="max-width:300px;"><div class="message-preview-box">${escapeHtml(v.message_preview)}</div></td>
              <td data-label="إرسال">
                <div class="mini-item-actions">
                  <button class="btn btn-sm btn-primary" data-send-reminder="${v.id}">
                    ${v.already_reminded ? 'إعادة إرسال' : 'إرسال الآن'}
                  </button>
                  ${
                    v.whatsapp_url
                      ? `<a class="btn btn-sm btn-whatsapp" href="${escapeHtml(v.whatsapp_url)}" target="_blank" rel="noopener">واتساب</a>`
                      : ''
                  }
                </div>
              </td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
}

async function loadSettings() {
  const { settings } = await api('/api/settings');
  state.settings = settings;
  document.getElementById('setWorkshopName').value = settings.workshop_name || '';
  document.getElementById('setWorkshopPhone').value = settings.workshop_phone || '';
  document.getElementById('setReminderDays').value = settings.reminder_days_before || '7';
  document.getElementById('setAutoEnabled').value = settings.auto_reminder_enabled || 'true';
  document.getElementById('setDeliveryMode').value = settings.delivery_mode || 'simulation';
  document.getElementById('setWebhookUrl').value = settings.webhook_url || '';
  document.getElementById('setWebhookSecret').value = settings.webhook_secret || '';
  document.getElementById('setResendKey').value = settings.resend_api_key || '';
  document.getElementById('setResendFrom').value = settings.resend_from_email || '';
  document.getElementById('setWaCloudPhoneId').value =
    settings.whatsapp_cloud_phone_number_id || '';
  document.getElementById('setWaCloudToken').value = settings.whatsapp_cloud_access_token || '';
  document.getElementById('setWaCloudTemplate').value =
    settings.whatsapp_cloud_template_name || '';
  document.getElementById('setWaCloudLang').value = settings.whatsapp_cloud_template_lang || 'ar';
  document.getElementById('setWaCloudVersion').value =
    settings.whatsapp_cloud_api_version || 'v21.0';
  document.getElementById('setWaCloudParams').value =
    settings.whatsapp_cloud_template_params || '';
  document.getElementById('setWaGatewayProvider').value =
    settings.whatsapp_gateway_provider || 'ultramsg';
  document.getElementById('setWaGatewayInstance').value =
    settings.whatsapp_gateway_instance || '';
  document.getElementById('setWaGatewayToken').value = settings.whatsapp_gateway_token || '';
  document.getElementById('setWaGatewayUrl').value = settings.whatsapp_gateway_url || '';
  document.getElementById('setTemplate').value = settings.message_template || '';
  toggleConditionalSettings();
  updateDataStats();
}

function toggleConditionalSettings() {
  const mode = document.getElementById('setDeliveryMode').value;
  document.querySelectorAll('.conditional-field').forEach((el) => {
    const modes = String(el.dataset.mode || '').split(/\s+/).filter(Boolean);
    el.classList.toggle('hidden', !modes.includes(mode));
  });
}

async function updateDataStats() {
  const statsEl = document.getElementById('dataStats');
  const badgeEl = document.getElementById('dataStorageBadge');
  if (!statsEl) return;
  if (badgeEl) {
    badgeEl.textContent = localEngine ? 'محفوظة على هذا الجهاز' : 'قاعدة بيانات الخادم';
    badgeEl.classList.remove('badge-success', 'badge-warning');
    badgeEl.classList.add(localEngine ? 'badge-success' : 'badge-warning');
  }
  try {
    const dash = await api('/api/dashboard');
    const values = [
      dash.stats.customers,
      dash.stats.vehicles,
      dash.stats.maintenance_records,
      dash.stats.reminders_sent,
    ];
    const cards = statsEl.querySelectorAll('.data-stat strong');
    cards.forEach((el, i) => {
      el.textContent = String(values[i] ?? 0);
    });
  } catch {
    // ignore stats errors
  }
}

// Modals & Forms
function openCustomerModal(customer = null) {
  const isEdit = Boolean(customer);
  openModal(
    isEdit ? 'تعديل بيانات الزبون' : 'إضافة زبون جديد',
    `<form id="customerForm" class="form-grid">
      <div class="form-group">
        <label>اسم الزبون *</label>
        <input type="text" name="name" required value="${escapeHtml(customer?.name || '')}" />
      </div>
      <div class="form-group">
        <label>رقم الجوال (يفضل بالصيغة الدولية للواتساب) *</label>
        <input type="text" name="phone" dir="ltr" required placeholder="966501234567" value="${escapeHtml(customer?.phone || '')}" />
      </div>
      <div class="form-group">
        <label>البريد الإلكتروني</label>
        <input type="email" name="email" dir="ltr" value="${escapeHtml(customer?.email || '')}" />
      </div>
      <div class="form-group">
        <label>قناة التذكير المفضلة</label>
        <select name="preferred_channel">
          <option value="whatsapp" ${customer?.preferred_channel === 'whatsapp' ? 'selected' : ''}>واتساب</option>
          <option value="sms" ${customer?.preferred_channel === 'sms' ? 'selected' : ''}>رسالة نصية SMS</option>
          <option value="email" ${customer?.preferred_channel === 'email' ? 'selected' : ''}>بريد إلكتروني</option>
        </select>
      </div>
      <div class="form-group full-width">
        <label>ملاحظات</label>
        <textarea name="notes" rows="2">${escapeHtml(customer?.notes || '')}</textarea>
      </div>
      <div class="form-actions">
        <button type="button" class="btn btn-outline" onclick="closeModal()">إلغاء</button>
        <button type="submit" class="btn btn-primary">${isEdit ? 'حفظ التعديلات' : 'إضافة الزبون'}</button>
      </div>
    </form>`
  );

  document.getElementById('customerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    try {
      if (isEdit) {
        await api(`/api/customers/${customer.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        showToast('تم تحديث بيانات الزبون', 'success');
      } else {
        await api('/api/customers', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        showToast('تمت إضافة الزبون بنجاح', 'success');
      }
      closeModal();
      await Promise.all([loadCustomers(), refreshGlobalIndicators()]);
      if (state.view === 'dashboard') loadDashboard();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

async function openVehicleModal({ customerId = null, vehicle = null } = {}) {
  const isEdit = Boolean(vehicle);
  const { customers } = await api('/api/customers');
  if (!isEdit && customers.length === 0) {
    showToast('يرجى إضافة زبون أولاً قبل إضافة مركبة', 'error');
    openCustomerModal();
    return;
  }

  const defaultNextDate = vehicle?.next_maintenance_date || addDaysISO(todayISO(), 90);
  openModal(
    isEdit ? 'تعديل بيانات المركبة وموعد الصيانة القادم' : 'إضافة مركبة وتحديد موعد الصيانة القادم',
    `<form id="vehicleForm" class="form-grid">
      ${
        !isEdit
          ? `<div class="form-group full-width">
              <label>الزبون *</label>
              <select name="customer_id" required>
                ${customers
                  .map(
                    (c) =>
                      `<option value="${c.id}" ${Number(customerId) === c.id ? 'selected' : ''}>${escapeHtml(c.name)} (${escapeHtml(c.phone)})</option>`
                  )
                  .join('')}
              </select>
            </div>`
          : ''
      }
      <div class="form-group">
        <label>الشركة المصنعة *</label>
        <input type="text" name="make" required placeholder="مثال: تويوتا" value="${escapeHtml(vehicle?.make || '')}" />
      </div>
      <div class="form-group">
        <label>الموديل *</label>
        <input type="text" name="model" required placeholder="مثال: كامري" value="${escapeHtml(vehicle?.model || '')}" />
      </div>
      <div class="form-group">
        <label>سنة الصنع</label>
        <input type="number" name="year" placeholder="2023" value="${escapeHtml(vehicle?.year || '')}" />
      </div>
      <div class="form-group">
        <label>رقم اللوحة *</label>
        <input type="text" name="plate_number" required placeholder="أ ب ج 1234" value="${escapeHtml(vehicle?.plate_number || '')}" />
      </div>
      <div class="form-group">
        <label>رقم الهيكل VIN (اختياري)</label>
        <input type="text" name="vin" dir="ltr" value="${escapeHtml(vehicle?.vin || '')}" />
      </div>
      <div class="form-group">
        <label>قراءة العداد الحالية (كم)</label>
        <input type="number" name="current_mileage" value="${escapeHtml(vehicle?.current_mileage ?? 0)}" />
      </div>
      <div class="form-group">
        <label>دورية الصيانة الافتراضية (أيام)</label>
        <input type="number" name="default_interval_days" value="${escapeHtml(vehicle?.default_interval_days ?? 90)}" />
      </div>
      <div class="form-group">
        <label>دورية الصيانة الافتراضية (كم)</label>
        <input type="number" name="default_interval_km" value="${escapeHtml(vehicle?.default_interval_km ?? 5000)}" />
      </div>
      <div class="form-group">
        <label>تاريخ الصيانة القادمة</label>
        <input type="date" id="vehNextDateInput" name="next_maintenance_date" value="${escapeHtml(defaultNextDate)}" />
        <div class="preset-row">
          <button type="button" class="preset-btn" data-preset-days="7">+7 أيام (أسبوع)</button>
          <button type="button" class="preset-btn" data-preset-days="90">+3 أشهر</button>
          <button type="button" class="preset-btn" data-preset-days="180">+6 أشهر</button>
        </div>
      </div>
      <div class="form-group">
        <label>نوع الصيانة القادمة</label>
        <input type="text" name="next_maintenance_type" value="${escapeHtml(vehicle?.next_maintenance_type || 'صيانة دورية شاملة')}" />
      </div>
      <div class="form-actions">
        <button type="button" class="btn btn-outline" onclick="closeModal()">إلغاء</button>
        <button type="submit" class="btn btn-primary">${isEdit ? 'حفظ التعديلات' : 'حفظ المركبة'}</button>
      </div>
    </form>`
  );

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const days = Number(btn.dataset.presetDays);
      document.getElementById('vehNextDateInput').value = addDaysISO(todayISO(), days);
    });
  });

  document.getElementById('vehicleForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    try {
      if (isEdit) {
        await api(`/api/vehicles/${vehicle.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        showToast('تم تحديث بيانات المركبة والموعد القادم', 'success');
      } else {
        await api('/api/vehicles', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        showToast('تمت إضافة المركبة وتحديد موعدها القادم', 'success');
      }
      closeModal();
      await Promise.all([refreshGlobalIndicators()]);
      if (state.view === 'customers') loadCustomers();
      if (state.view === 'dashboard') loadDashboard();
      if (state.view === 'reminders') loadReminders();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

async function openMaintenanceModal(preselectedVehicleId = null) {
  const { vehicles } = await api('/api/vehicles');
  if (vehicles.length === 0) {
    showToast('يرجى إضافة زبون ومركبة أولاً', 'error');
    openCustomerModal();
    return;
  }

  const initialVehicle =
    vehicles.find((v) => v.id === Number(preselectedVehicleId)) || vehicles[0];
  const today = todayISO();
  const initialNextDate = addDaysISO(today, initialVehicle.default_interval_days || 90);
  const initialNextKm =
    (initialVehicle.current_mileage || 0) + (initialVehicle.default_interval_km || 5000);

  openModal(
    'تسجيل عملية صيانة وتحديد الموعد القادم',
    `<form id="maintenanceForm" class="form-grid">
      <div class="form-group full-width">
        <label>المركبة والزبون *</label>
        <select id="maintVehicleSelect" name="vehicle_id" required>
          ${vehicles
            .map(
              (v) =>
                `<option value="${v.id}" data-mileage="${v.current_mileage || 0}" data-days="${v.default_interval_days || 90}" data-km="${v.default_interval_km || 5000}" ${v.id === initialVehicle.id ? 'selected' : ''}>${escapeHtml(v.customer_name)} — ${escapeHtml(v.make)} ${escapeHtml(v.model)} (${escapeHtml(v.plate_number)})</option>`
            )
            .join('')}
        </select>
      </div>
      <div class="form-group">
        <label>تاريخ تنفيذ الصيانة *</label>
        <input type="date" id="maintServiceDate" name="service_date" required value="${today}" />
      </div>
      <div class="form-group">
        <label>نوع الصيانة المنفذة *</label>
        <input type="text" name="service_type" required value="تغيير زيت المحرك والفلتر + فحص دوري" />
      </div>
      <div class="form-group">
        <label>قراءة العداد الحالية (كم)</label>
        <input type="number" id="maintMileage" name="mileage" value="${initialVehicle.current_mileage || 0}" />
      </div>
      <div class="form-group">
        <label>التكلفة</label>
        <input type="number" name="cost" step="0.01" value="0" />
      </div>
      <div class="form-group">
        <label>تاريخ الصيانة القادمة *</label>
        <input type="date" id="maintNextDate" name="next_maintenance_date" value="${initialNextDate}" />
        <div class="preset-row">
          <button type="button" class="preset-btn" data-m-days="7">+7 أيام</button>
          <button type="button" class="preset-btn" data-m-days="90">+3 أشهر</button>
          <button type="button" class="preset-btn" data-m-days="180">+6 أشهر</button>
          <button type="button" class="preset-btn" data-m-days="365">+سنة</button>
        </div>
      </div>
      <div class="form-group">
        <label>العداد القادم المستهدف (كم)</label>
        <input type="number" id="maintNextKm" name="next_maintenance_mileage" value="${initialNextKm}" />
      </div>
      <div class="form-group full-width">
        <label>وصف الصيانة القادمة</label>
        <input type="text" name="next_maintenance_type" value="صيانة دورية شاملة" />
      </div>
      <div class="form-group full-width">
        <label>ملاحظات فنية</label>
        <textarea name="notes" rows="2" placeholder="قطع غيار مبدلة أو توصيات للفحص القادم..."></textarea>
      </div>
      <div class="form-actions">
        <button type="button" class="btn btn-outline" onclick="closeModal()">إلغاء</button>
        <button type="submit" class="btn btn-primary">حفظ الصيانة وجدولة الموعد القادم</button>
      </div>
    </form>`
  );

  const sel = document.getElementById('maintVehicleSelect');
  const recalcNext = () => {
    const opt = sel.options[sel.selectedIndex];
    const baseDate = document.getElementById('maintServiceDate').value || todayISO();
    const intervalDays = Number(opt.dataset.days || 90);
    const intervalKm = Number(opt.dataset.km || 5000);
    const mileage = Number(document.getElementById('maintMileage').value || 0);
    document.getElementById('maintNextDate').value = addDaysISO(baseDate, intervalDays);
    document.getElementById('maintNextKm').value = mileage + intervalKm;
  };

  sel.addEventListener('change', () => {
    const opt = sel.options[sel.selectedIndex];
    document.getElementById('maintMileage').value = opt.dataset.mileage || 0;
    recalcNext();
  });

  document.getElementById('maintServiceDate').addEventListener('change', recalcNext);
  document.querySelectorAll('[data-m-days]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const baseDate = document.getElementById('maintServiceDate').value || todayISO();
      document.getElementById('maintNextDate').value = addDaysISO(
        baseDate,
        Number(btn.dataset.mDays)
      );
    });
  });

  document.getElementById('maintenanceForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    try {
      await api('/api/maintenance', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      showToast('تم حفظ الصيانة وتحديد الموعد القادم بنجاح', 'success');
      closeModal();
      await refreshGlobalIndicators();
      if (state.view === 'dashboard') loadDashboard();
      if (state.view === 'maintenance') loadMaintenance();
      if (state.view === 'customers') loadCustomers();
      if (state.view === 'reminders') loadReminders();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

async function openCustomerProfileModal(customerId) {
  const data = await api(`/api/customers/${customerId}`);
  const { customer, vehicles, records, reminders } = data;
  openModal(
    `سجل الزبون: ${customer.name}`,
    `
    <div style="display:flex;flex-direction:column;gap:16px;">
      <div class="vehicle-box">
        <div><strong>الهاتف:</strong> <span dir="ltr">${escapeHtml(customer.phone)}</span></div>
        ${customer.email ? `<div><strong>البريد:</strong> <span dir="ltr">${escapeHtml(customer.email)}</span></div>` : ''}
        <div><strong>قناة التذكير:</strong> ${channelLabel(customer.preferred_channel)}</div>
        ${customer.notes ? `<div><strong>ملاحظات:</strong> ${escapeHtml(customer.notes)}</div>` : ''}
      </div>

      <div>
        <h4 style="margin:0 0 8px;">المركبات (${vehicles.length})</h4>
        ${
          vehicles.length === 0
            ? '<div class="muted">لا توجد مركبات</div>'
            : vehicles
                .map(
                  (v) => `
          <div class="vehicle-box" style="margin-bottom:8px;">
            <strong>${escapeHtml(v.make)} ${escapeHtml(v.model)} ${escapeHtml(v.year || '')}</strong> (${escapeHtml(v.plate_number)})
            <div class="muted">العداد: ${Number(v.current_mileage || 0).toLocaleString()} كم • الموعد القادم: ${escapeHtml(v.next_maintenance_date || 'غير محدد')}</div>
          </div>`
                )
                .join('')
        }
      </div>

      <div>
        <h4 style="margin:0 0 8px;">سجل الصيانات السابقة (${records.length})</h4>
        ${
          records.length === 0
            ? '<div class="muted">لا توجد صيانات مسجلة</div>'
            : records
                .map(
                  (r) => `
          <div class="vehicle-box" style="margin-bottom:8px;">
            <div><strong>${escapeHtml(r.service_date)}</strong> — ${escapeHtml(r.service_type)}</div>
            <div class="muted">${escapeHtml(r.make)} ${escapeHtml(r.model)} (${escapeHtml(r.plate_number)}) • العداد: ${Number(r.mileage || 0).toLocaleString()} كم • التكلفة: ${Number(r.cost || 0)}</div>
          </div>`
                )
                .join('')
        }
      </div>

      <div>
        <h4 style="margin:0 0 8px;">سجل التذكيرات المرسلة (${reminders.length})</h4>
        ${
          reminders.length === 0
            ? '<div class="muted">لم يتم إرسال تذكيرات لهذا الزبون بعد</div>'
            : reminders
                .map(
                  (rem) => `
          <div class="vehicle-box" style="margin-bottom:8px;">
            <div><strong>${escapeHtml(rem.sent_at)}</strong> (${channelLabel(rem.channel)} - ${rem.status})</div>
            <div class="muted">${escapeHtml(rem.message)}</div>
          </div>`
                )
                .join('')
        }
      </div>
    </div>`
  );
}

async function triggerSingleReminder(vehicleId) {
  try {
    const res = await api(`/api/reminders/send/${vehicleId}`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    showToast(
      res.status === 'sent'
        ? 'تم إرسال التذكير للزبون بنجاح'
        : 'تم تسجيل التذكير بنجاح (وضع المحاكاة المحلي)',
      'success'
    );
    await refreshGlobalIndicators();
    if (state.view === 'dashboard') loadDashboard();
    if (state.view === 'customers') loadCustomers();
    if (state.view === 'reminders') loadReminders();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function runBatchReminders(includeOverdue = false) {
  try {
    const res = await api('/api/reminders/run', {
      method: 'POST',
      body: JSON.stringify({ include_overdue: includeOverdue }),
    });
    if (res.due_count === 0) {
      showToast('تم الفحص: لا توجد تذكيرات جديدة مستحقة حالياً.', 'info');
    } else {
      showToast(
        `تم فحص ${res.checked} مركبة: إرسال/تسجيل ${res.sent} تذكير${res.failed ? ` (فشل ${res.failed})` : ''}.`,
        res.failed ? 'error' : 'success'
      );
    }
    await refreshGlobalIndicators();
    if (state.view === 'dashboard') loadDashboard();
    if (state.view === 'reminders') loadReminders();
    if (state.view === 'customers') loadCustomers();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function openClearAllDataModal() {
  openModal(
    'تحذير: حذف جميع البيانات نهائياً',
    `<div class="warning-box">
      <strong>تنبيه هام قبل الحذف</strong>
      <p>سيتم حذف جميع بيانات الزبائن والمركبات وسجلات الصيانة وسجل التذكيرات من هذا الجهاز نهائياً.</p>
      <p>لا يمكن التراجع عن هذه العملية مطلقاً. يُفضّل حفظ نسخة احتياطية أولاً من زر «حفظ نسخة احتياطية على الجهاز».</p>
      <p>تبقى إعدادات المركز وقنوات الإرسال كما هي.</p>
    </div>
    <div class="form-group">
      <label>للمتابعة اكتب كلمة <strong>حذف</strong> في الحقل التالي:</label>
      <input type="text" id="clearAllConfirmInput" autocomplete="off" placeholder="حذف" />
    </div>
    <div class="form-actions">
      <button type="button" class="btn btn-outline" onclick="closeModal()">إلغاء</button>
      <button type="button" class="btn btn-danger" id="clearAllConfirmBtn" disabled>حذف نهائي</button>
    </div>`
  );

  const input = document.getElementById('clearAllConfirmInput');
  const confirmBtn = document.getElementById('clearAllConfirmBtn');
  input.focus();
  input.addEventListener('input', () => {
    confirmBtn.disabled = input.value.trim() !== 'حذف';
  });
  confirmBtn.addEventListener('click', async () => {
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'جارٍ الحذف...';
    try {
      await api('/api/data', { method: 'DELETE' });
      closeModal();
      showToast('تم حذف جميع البيانات نهائياً', 'success');
      await refreshGlobalIndicators();
      await loadSettings();
      await loadDashboard();
    } catch (err) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'حذف نهائي';
      showToast(err.message, 'error');
    }
  });
}

function openWhatsAppTestModal() {
  const defaultPhone = state.settings.workshop_phone || '';
  openModal(
    'إرسال رسالة واتساب تجريبية',
    `<p class="hint" style="margin-bottom:12px;">
      احفظ الإعدادات أولاً، ثم أدخل رقم واتساب بالصيغة الدولية (مثال: 966501234567)
      لاختبار الربط. سيتم إرسال رسالة تجريبية واحدة فقط.
    </p>
    <div class="form-group">
      <label>رقم واتساب للاختبار</label>
      <input type="text" id="waTestPhone" dir="ltr" placeholder="966501234567" value="${escapeHtml(defaultPhone)}" />
    </div>
    <div id="waTestResult" class="test-result"></div>
    <div class="form-actions">
      <button type="button" class="btn btn-outline" onclick="closeModal()">إغلاق</button>
      <button type="button" class="btn btn-primary" id="waTestSendBtn">إرسال التجربة</button>
    </div>`
  );

  const sendBtn = document.getElementById('waTestSendBtn');
  sendBtn.addEventListener('click', async () => {
    const to = document.getElementById('waTestPhone').value.trim();
    const resultEl = document.getElementById('waTestResult');
    if (!to) {
      showToast('أدخل رقم واتساب للاختبار', 'error');
      return;
    }
    sendBtn.disabled = true;
    sendBtn.textContent = 'جارٍ الإرسال...';
    resultEl.className = 'test-result';
    resultEl.textContent = 'يتم الاتصال بخدمة واتساب...';
    try {
      const res = await api('/api/whatsapp/test', {
        method: 'POST',
        body: JSON.stringify({ to }),
      });
      if (!res.ok) throw new Error(res.error || 'فشل إرسال الرسالة التجريبية');
      resultEl.className = 'test-result ok';
      resultEl.textContent = `تم إرسال الرسالة التجريبية بنجاح إلى ${res.recipient || to}.`;
      showToast('تم إرسال رسالة واتساب التجريبية', 'success');
    } catch (err) {
      resultEl.className = 'test-result fail';
      resultEl.textContent = err.message || 'تعذر إرسال الرسالة التجريبية';
      showToast(err.message || 'تعذر إرسال الرسالة', 'error');
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = 'إرسال التجربة';
    }
  });
}

// Event Listeners
document.addEventListener('DOMContentLoaded', async () => {
  document.querySelectorAll('.nav-item, .mobile-nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  document.getElementById('menuToggle').addEventListener('click', () => {
    const isOpen = document.getElementById('sidebar').classList.toggle('open');
    document.getElementById('sidebarBackdrop').classList.toggle('hidden', !isOpen);
  });

  document.getElementById('sidebarBackdrop').addEventListener('click', () => {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebarBackdrop').classList.add('hidden');
  });

  document.getElementById('modalCloseBtn').addEventListener('click', closeModal);
  document.getElementById('modalBackdrop').addEventListener('click', (e) => {
    if (e.target.id === 'modalBackdrop') closeModal();
  });

  document.getElementById('btnQuickAddMaintenance').addEventListener('click', () =>
    openMaintenanceModal()
  );
  document.getElementById('btnNewMaintenanceView').addEventListener('click', () =>
    openMaintenanceModal()
  );
  document.getElementById('btnQuickRunReminders').addEventListener('click', () =>
    runBatchReminders(false)
  );
  document.getElementById('btnRunRemindersNow').addEventListener('click', () => {
    const includeOverdue = document.getElementById('includeOverdueCheckbox').checked;
    runBatchReminders(includeOverdue);
  });

  document.getElementById('btnAddCustomer').addEventListener('click', () => openCustomerModal());
  document.getElementById('btnAddVehicleStandalone').addEventListener('click', () =>
    openVehicleModal()
  );

  let custTimer = null;
  document.getElementById('customerSearchInput').addEventListener('input', () => {
    clearTimeout(custTimer);
    custTimer = setTimeout(loadCustomers, 220);
  });

  let maintTimer = null;
  document.getElementById('maintenanceSearchInput').addEventListener('input', () => {
    clearTimeout(maintTimer);
    maintTimer = setTimeout(loadMaintenance, 220);
  });

  document.querySelectorAll('#reminderTabs .tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.reminderTab = btn.dataset.rtab;
      renderRemindersTab();
    });
  });

  document.getElementById('setDeliveryMode').addEventListener('change', toggleConditionalSettings);

  document.getElementById('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = Object.fromEntries(fd.entries());
    try {
      await api('/api/settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      showToast('تم حفظ الإعدادات بنجاح', 'success');
      await refreshGlobalIndicators();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const storageNote = document.getElementById('storageModeNote');
  if (storageNote) {
    storageNote.textContent = localEngine
      ? 'يعمل التطبيق في الوضع المستقل على الهاتف (التخزين محفوظ محلياً داخل الجهاز)'
      : 'متصل بقاعدة بيانات الخادم (يمكنك تصدير نسخة احتياطية لنقلها للهاتف)';
  }

  async function collectBackupJson() {
    if (localEngine) return localEngine.exportBackup();
    const [cust, veh, maint, rem, set] = await Promise.all([
      api('/api/customers'),
      api('/api/vehicles'),
      api('/api/maintenance'),
      api('/api/reminders'),
      api('/api/settings'),
    ]);
    return JSON.stringify(
      {
        customers: cust.customers.map(({ vehicles, ...c }) => c),
        vehicles: veh.vehicles,
        maintenance_records: maint.records,
        reminders_log: rem.logs,
        settings: set.settings,
      },
      null,
      2
    );
  }

  async function performBackup(action) {
    try {
      const jsonStr = await collectBackupJson();
      const fileName = `car-maintenance-backup-${todayISO()}.json`;

      if (
        action === 'save' &&
        window.AndroidBridge &&
        typeof window.AndroidBridge.saveBackupJson === 'function'
      ) {
        const message = window.AndroidBridge.saveBackupJson(fileName, jsonStr);
        const failed = /تعذر|فشل|خطأ/.test(String(message || ''));
        showToast(message || 'تم حفظ النسخة الاحتياطية على الجهاز', failed ? 'error' : 'success');
        return;
      }

      if (window.AndroidBridge && typeof window.AndroidBridge.shareBackupJson === 'function') {
        window.AndroidBridge.shareBackupJson(jsonStr);
        return;
      }

      if (action === 'share' && navigator.share && window.File) {
        const file = new File([jsonStr], fileName, { type: 'application/json' });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: 'نسخة احتياطية - صيانة السيارات' });
          return;
        }
      }

      const blob = new Blob([jsonStr], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = fileName;
      a.click();
      URL.revokeObjectURL(a.href);
      showToast('تم تنزيل ملف النسخة الاحتياطية', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  document
    .getElementById('btnExportBackup')
    ?.addEventListener('click', () => performBackup('save'));
  document
    .getElementById('btnShareBackup')
    ?.addEventListener('click', () => performBackup('share'));

  document.getElementById('inputImportBackup')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      if (localEngine) {
        localEngine.importBackup(text);
        showToast('تم استيراد النسخة الاحتياطية بنجاح', 'success');
        await refreshGlobalIndicators();
        if (state.view === 'settings') await loadSettings();
        else await loadDashboard();
      } else {
        showToast('استيراد النسخة متاح في وضع التطبيق المستقل على الهاتف', 'info');
      }
    } catch (err) {
      showToast(err.message || 'ملف غير صالح', 'error');
    } finally {
      e.target.value = '';
    }
  });

  document
    .getElementById('btnClearAllData')
    ?.addEventListener('click', () => openClearAllDataModal());
  document
    .getElementById('btnTestWhatsApp')
    ?.addEventListener('click', () => openWhatsAppTestModal());

  // Global action delegation
  document.body.addEventListener('click', async (e) => {
    const gotoBtn = e.target.closest('[data-goto]');
    if (gotoBtn) {
      switchView(gotoBtn.dataset.goto);
      return;
    }

    const sendBtn = e.target.closest('[data-send-reminder]');
    if (sendBtn) {
      triggerSingleReminder(Number(sendBtn.dataset.sendReminder));
      return;
    }

    const recBtn = e.target.closest('[data-record-vehicle]');
    if (recBtn) {
      openMaintenanceModal(Number(recBtn.dataset.recordVehicle));
      return;
    }

    const addVehBtn = e.target.closest('[data-add-vehicle-for]');
    if (addVehBtn) {
      openVehicleModal({ customerId: Number(addVehBtn.dataset.addVehicleFor) });
      return;
    }

    const editVehBtn = e.target.closest('[data-edit-vehicle]');
    if (editVehBtn) {
      const vid = Number(editVehBtn.dataset.editVehicle);
      const { vehicles } = await api('/api/vehicles');
      const v = vehicles.find((item) => item.id === vid);
      if (v) openVehicleModal({ vehicle: v });
      return;
    }

    const delVehBtn = e.target.closest('[data-delete-vehicle]');
    if (delVehBtn) {
      if (!confirm('هل أنت متأكد من حذف هذه المركبة وسجل صياناتها؟')) return;
      try {
        await api(`/api/vehicles/${delVehBtn.dataset.deleteVehicle}`, { method: 'DELETE' });
        showToast('تم حذف المركبة', 'success');
        await refreshGlobalIndicators();
        loadCustomers();
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const viewCustBtn = e.target.closest('[data-view-customer]');
    if (viewCustBtn) {
      openCustomerProfileModal(Number(viewCustBtn.dataset.viewCustomer));
      return;
    }

    const editCustBtn = e.target.closest('[data-edit-customer]');
    if (editCustBtn) {
      const cid = Number(editCustBtn.dataset.editCustomer);
      const c = state.customers.find((item) => item.id === cid);
      if (c) openCustomerModal(c);
      return;
    }

    const delCustBtn = e.target.closest('[data-delete-customer]');
    if (delCustBtn) {
      if (!confirm('هل أنت متأكد من حذف الزبون وكافة مركباته وسجلاته؟')) return;
      try {
        await api(`/api/customers/${delCustBtn.dataset.deleteCustomer}`, { method: 'DELETE' });
        showToast('تم حذف الزبون', 'success');
        await refreshGlobalIndicators();
        loadCustomers();
      } catch (err) {
        showToast(err.message, 'error');
      }
      return;
    }

    const delMaintBtn = e.target.closest('[data-delete-maintenance]');
    if (delMaintBtn) {
      if (!confirm('هل تريد حذف سجل الصيانة هذا؟')) return;
      try {
        await api(`/api/maintenance/${delMaintBtn.dataset.deleteMaintenance}`, {
          method: 'DELETE',
        });
        showToast('تم حذف السجل', 'success');
        await refreshGlobalIndicators();
        loadMaintenance();
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  });

  if (localEngine) {
    const runAutoCheck = async () => {
      try {
        const res = await localEngine.runDueRemindersBatch({ triggerType: 'auto' });
        if (res && res.sent > 0) {
          await refreshGlobalIndicators();
          if (state.view === 'reminders') loadReminders();
          if (state.view === 'dashboard') loadDashboard();
        }
      } catch (err) {
        console.error('Auto reminder check failed:', err);
      }
    };

    await runAutoCheck();
    // Re-check hourly while the app is open, and whenever it returns to the foreground.
    setInterval(runAutoCheck, 60 * 60 * 1000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') runAutoCheck();
    });
  }
  await refreshGlobalIndicators();
  await loadDashboard();
});
