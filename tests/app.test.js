const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { initDatabase, addDaysToDateStr, diffDays } = require('../src/db');
const { handleApiRequest } = require('../src/router');
const { runDueRemindersBatch, listUpcomingAndDueVehicles } = require('../src/reminderService');
const { createEngine } = require('../public/localEngine');

function createTestContext({ todayStr = '2026-12-06', seed = false, fetchImpl } = {}) {
  const db = initDatabase(':memory:', { seed });
  return {
    db,
    todayStr,
    fetchImpl,
    close: () => db.close(),
  };
}

async function reqJson(ctx, path, { method = 'GET', body } = {}) {
  const req = new EventEmitter();
  req.url = path;
  req.method = method;

  let statusCode = 200;
  let rawBody = '';
  const headers = {};
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const res = {
    writeHead(code, hdrs = {}) {
      statusCode = code;
      Object.assign(headers, hdrs);
    },
    end(chunk) {
      if (chunk) rawBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      resolveDone();
    },
  };

  const handlerPromise = handleApiRequest(req, res, ctx.db, {
    todayStr: ctx.todayStr,
    fetchImpl: ctx.fetchImpl,
  });

  if (body !== undefined) {
    req.emit('data', Buffer.from(body, 'utf8'));
  }
  req.emit('end');

  await handlerPromise;
  await done;
  return { status: statusCode, body: JSON.parse(rawBody || '{}') };
}

test('date helpers compute exact UTC-day differences without timezone drift', () => {
  assert.equal(addDaysToDateStr('2026-12-06', 7), '2026-12-13');
  assert.equal(addDaysToDateStr('2026-12-13', -7), '2026-12-06');
  assert.equal(diffDays('2026-12-06', '2026-12-13'), 7);
  assert.equal(diffDays('2026-12-06', '2026-12-04'), -2);
});

test('CRUD workflow: customer, vehicle, maintenance auto-scheduling, and search', async () => {
  const ctx = createTestContext({ todayStr: '2026-12-06', seed: false });
  try {
    const cRes = await reqJson(ctx, '/api/customers', {
      method: 'POST',
      body: JSON.stringify({
        name: 'فهد السالم',
        phone: '966501112233',
        email: 'fahad@example.com',
        preferred_channel: 'whatsapp',
      }),
    });
    assert.equal(cRes.status, 201);
    const customerId = cRes.body.customer.id;

    const vRes = await reqJson(ctx, '/api/vehicles', {
      method: 'POST',
      body: JSON.stringify({
        customer_id: customerId,
        make: 'تويوتا',
        model: 'كورولا',
        year: 2022,
        plate_number: 'س ع د 7788',
        current_mileage: 30000,
        default_interval_days: 90,
        default_interval_km: 5000,
      }),
    });
    assert.equal(vRes.status, 201);
    const vehicleId = vRes.body.vehicle.id;

    const mRes = await reqJson(ctx, '/api/maintenance', {
      method: 'POST',
      body: JSON.stringify({
        vehicle_id: vehicleId,
        service_date: '2026-12-06',
        service_type: 'تغيير زيت وفلتر',
        mileage: 35000,
        cost: 250,
      }),
    });
    assert.equal(mRes.status, 201);
    assert.equal(mRes.body.record.next_maintenance_date, '2027-03-06');
    assert.equal(mRes.body.record.next_maintenance_mileage, 40000);

    const searchRes = await reqJson(ctx, '/api/customers?q=7788');
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.body.customers.length, 1);
    assert.equal(searchRes.body.customers[0].vehicles[0].current_mileage, 35000);
    assert.equal(searchRes.body.customers[0].vehicles[0].next_maintenance_date, '2027-03-06');
  } finally {
    ctx.close();
  }
});

test('7-day reminder window detection, deduplication, and reset on reschedule', async () => {
  const ctx = createTestContext({ todayStr: '2026-12-06', seed: false });
  try {
    const cRes = await reqJson(ctx, '/api/customers', {
      method: 'POST',
      body: JSON.stringify({ name: 'ماجد الحربي', phone: '0509988776' }),
    });
    const customerId = cRes.body.customer.id;

    const v7 = await reqJson(ctx, '/api/vehicles', {
      method: 'POST',
      body: JSON.stringify({
        customer_id: customerId,
        make: 'هوندا',
        model: 'أكورد',
        plate_number: 'أ أ أ 1001',
        next_maintenance_date: '2026-12-13',
      }),
    });

    const v8 = await reqJson(ctx, '/api/vehicles', {
      method: 'POST',
      body: JSON.stringify({
        customer_id: customerId,
        make: 'كيا',
        model: 'K5',
        plate_number: 'ب ب ب 2002',
        next_maintenance_date: '2026-12-14',
      }),
    });

    const vOverdue = await reqJson(ctx, '/api/vehicles', {
      method: 'POST',
      body: JSON.stringify({
        customer_id: customerId,
        make: 'مازدا',
        model: '6',
        plate_number: 'ج ج ج 3003',
        next_maintenance_date: '2026-12-04',
      }),
    });

    const queue = listUpcomingAndDueVehicles(ctx.db, { todayStr: '2026-12-06' });
    const item7 = queue.find((v) => v.id === v7.body.vehicle.id);
    const item8 = queue.find((v) => v.id === v8.body.vehicle.id);
    const itemOver = queue.find((v) => v.id === vOverdue.body.vehicle.id);

    assert.equal(item7.is_due_for_reminder, true);
    assert.equal(item7.reminder_target_date, '2026-12-06');
    assert.ok(item7.whatsapp_url.startsWith('https://wa.me/966509988776?text='));

    assert.equal(item8.is_due_for_reminder, false);
    assert.equal(item8.reminder_target_date, '2026-12-07');

    assert.equal(itemOver.is_overdue, true);
    assert.equal(itemOver.is_due_for_reminder, false);

    const run1 = await reqJson(ctx, '/api/reminders/run', {
      method: 'POST',
      body: JSON.stringify({ include_overdue: false }),
    });
    assert.equal(run1.status, 200);
    assert.equal(run1.body.sent, 1);
    assert.equal(run1.body.results[0].vehicle_id, v7.body.vehicle.id);

    const run2 = await reqJson(ctx, '/api/reminders/run', {
      method: 'POST',
      body: JSON.stringify({ include_overdue: false }),
    });
    assert.equal(run2.body.sent, 0);

    await reqJson(ctx, `/api/vehicles/${v7.body.vehicle.id}`, {
      method: 'PUT',
      body: JSON.stringify({ next_maintenance_date: '2026-12-12' }),
    });

    const run3 = await runDueRemindersBatch(ctx.db, {
      triggerType: 'auto',
      todayStr: '2026-12-06',
    });
    assert.equal(run3.sent, 1);
  } finally {
    ctx.close();
  }
});

test('webhook delivery mode sends payload and handles failures without marking reminded', async () => {
  const calls = [];
  let shouldFail = true;
  const mockFetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    if (shouldFail) {
      return { ok: false, status: 503, text: async () => 'Service Unavailable' };
    }
    return { ok: true, status: 200, text: async () => 'ok' };
  };

  const ctx = createTestContext({
    todayStr: '2026-12-06',
    seed: false,
    fetchImpl: mockFetch,
  });

  try {
    await reqJson(ctx, '/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        delivery_mode: 'webhook',
        webhook_url: 'https://hooks.example.test/car',
        webhook_secret: 'secret-token-123',
      }),
    });

    const cRes = await reqJson(ctx, '/api/customers', {
      method: 'POST',
      body: JSON.stringify({ name: 'سلطان', phone: '966500001111' }),
    });
    await reqJson(ctx, '/api/vehicles', {
      method: 'POST',
      body: JSON.stringify({
        customer_id: cRes.body.customer.id,
        make: 'لكزس',
        model: 'ES350',
        plate_number: 'و هـ ي 4455',
        next_maintenance_date: '2026-12-11',
      }),
    });

    const failRun = await reqJson(ctx, '/api/reminders/run', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(failRun.body.sent, 0);
    assert.equal(failRun.body.failed, 1);

    shouldFail = false;
    const okRun = await reqJson(ctx, '/api/reminders/run', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(okRun.body.sent, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, 'https://hooks.example.test/car');
    assert.equal(calls[1].init.headers.Authorization, 'Bearer secret-token-123');
    assert.equal(calls[1].body.event, 'maintenance_reminder');
    assert.equal(calls[1].body.vehicle.plate_number, 'و هـ ي 4455');
  } finally {
    ctx.close();
  }
});

test('settings validation rejects out-of-range reminder_days_before', async () => {
  const ctx = createTestContext({ todayStr: '2026-12-06', seed: false });
  try {
    const res = await reqJson(ctx, '/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ reminder_days_before: '0' }),
    });
    assert.equal(res.status, 400);
  } finally {
    ctx.close();
  }
});

test('standalone offline engine supports CRUD, 7-day reminders, notifications, and backup restore', async () => {
  const mem = new Map();
  const mockStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, v),
  };
  const notifications = [];
  const engine = createEngine({
    storage: mockStorage,
    seed: false,
    todayStr: '2026-12-06',
    notifyFn: (title, body) => notifications.push({ title, body }),
  });

  const c = await engine.handleRequest('/api/customers', {
    method: 'POST',
    body: JSON.stringify({ name: 'طلال الشمري', phone: '0551122334' }),
  });
  const v = await engine.handleRequest('/api/vehicles', {
    method: 'POST',
    body: JSON.stringify({
      customer_id: c.customer.id,
      make: 'جي إم سي',
      model: 'يوكن',
      plate_number: 'ر ك ب 8899',
      next_maintenance_date: '2026-12-13',
    }),
  });
  assert.equal(v.vehicle.plate_number, 'ر ك ب 8899');

  const batch1 = await engine.runDueRemindersBatch({ triggerType: 'auto' });
  assert.equal(batch1.sent, 1);
  assert.equal(notifications.length, 1);
  assert.ok(notifications[0].title.includes('طلال الشمري'));

  // Deduplication prevents repeating same reminder
  const batch2 = await engine.runDueRemindersBatch({ triggerType: 'auto' });
  assert.equal(batch2.sent, 0);

  // Export & restore into a fresh engine
  const backupJson = engine.exportBackup();
  const mem2 = new Map();
  const engine2 = createEngine({
    storage: {
      getItem: (k) => (mem2.has(k) ? mem2.get(k) : null),
      setItem: (k, v) => mem2.set(k, v),
    },
    seed: false,
    todayStr: '2026-12-06',
  });
  engine2.importBackup(backupJson);
  const dash = await engine2.handleRequest('/api/dashboard');
  assert.equal(dash.stats.customers, 1);
  assert.equal(dash.stats.vehicles, 1);
  assert.equal(dash.stats.reminders_sent, 1);
});

test('WhatsApp Cloud API mode sends an approved template automatically', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ messages: [{ id: 'wamid.test' }] }),
    };
  };
  const ctx = createTestContext({ todayStr: '2026-12-06', seed: false, fetchImpl: mockFetch });
  try {
    await reqJson(ctx, '/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        delivery_mode: 'whatsapp_cloud',
        whatsapp_cloud_phone_number_id: '1234567890',
        whatsapp_cloud_access_token: 'EAAG-test-token',
        whatsapp_cloud_template_name: 'maintenance_reminder',
        whatsapp_cloud_template_lang: 'ar',
        whatsapp_cloud_api_version: 'v21.0',
      }),
    });
    const c = await reqJson(ctx, '/api/customers', {
      method: 'POST',
      body: JSON.stringify({ name: 'نورة العتيبي', phone: '0551122334' }),
    });
    await reqJson(ctx, '/api/vehicles', {
      method: 'POST',
      body: JSON.stringify({
        customer_id: c.body.customer.id,
        make: 'تويوتا',
        model: 'كورولا',
        plate_number: 'ن و ر 1122',
        next_maintenance_date: '2026-12-13',
      }),
    });

    const run = await reqJson(ctx, '/api/reminders/run', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(run.status, 200);
    assert.equal(run.body.sent, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://graph.facebook.com/v21.0/1234567890/messages');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer EAAG-test-token');
    assert.equal(calls[0].body.to, '966551122334');
    assert.equal(calls[0].body.type, 'template');
    assert.equal(calls[0].body.template.name, 'maintenance_reminder');
    assert.equal(calls[0].body.template.language.code, 'ar');
    assert.equal(calls[0].body.template.components[0].parameters.length, 4);
  } finally {
    ctx.close();
  }
});

test('WhatsApp external gateway (UltraMsg) sends to the configured instance', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => '{"sent":"true"}' };
  };
  const ctx = createTestContext({ todayStr: '2026-12-06', seed: false, fetchImpl: mockFetch });
  try {
    await reqJson(ctx, '/api/settings', {
      method: 'PUT',
      body: JSON.stringify({
        delivery_mode: 'whatsapp_gateway',
        whatsapp_gateway_provider: 'ultramsg',
        whatsapp_gateway_instance: 'instance123',
        whatsapp_gateway_token: 'gateway-token',
      }),
    });
    const c = await reqJson(ctx, '/api/customers', {
      method: 'POST',
      body: JSON.stringify({ name: 'ماجد الحربي', phone: '966500000001' }),
    });
    await reqJson(ctx, '/api/vehicles', {
      method: 'POST',
      body: JSON.stringify({
        customer_id: c.body.customer.id,
        make: 'هونداي',
        model: 'أكسنت',
        plate_number: 'م ج د 4455',
        next_maintenance_date: '2026-12-08',
      }),
    });

    const run = await reqJson(ctx, '/api/reminders/run', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    assert.equal(run.body.sent, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.ultramsg.com/instance123/messages/chat');
    assert.equal(calls[0].body.token, 'gateway-token');
    assert.equal(calls[0].body.to, '966500000001');
    assert.ok(calls[0].body.body.includes('ماجد الحربي'));
  } finally {
    ctx.close();
  }
});

test('permanently deletes all operational data but keeps settings', async () => {
  const ctx = createTestContext({ todayStr: '2026-12-06', seed: true });
  try {
    const before = await reqJson(ctx, '/api/dashboard');
    assert.ok(before.body.stats.customers > 0);
    assert.ok(before.body.stats.vehicles > 0);

    const del = await reqJson(ctx, '/api/data', { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.equal(del.body.deleted, true);

    const after = await reqJson(ctx, '/api/dashboard');
    assert.equal(after.body.stats.customers, 0);
    assert.equal(after.body.stats.vehicles, 0);
    assert.equal(after.body.stats.maintenance_records, 0);

    const settings = await reqJson(ctx, '/api/settings');
    assert.equal(settings.body.settings.reminder_days_before, '7');
    assert.ok(settings.body.settings.workshop_name.length > 0);
  } finally {
    ctx.close();
  }
});

test('standalone engine saves locally and clears all data after deletion request', async () => {
  const mem = new Map();
  const storage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, v),
  };
  const engine = createEngine({ storage, seed: true, todayStr: '2026-12-06' });

  const before = await engine.handleRequest('/api/dashboard');
  assert.ok(before.stats.customers > 0);
  assert.ok(mem.get('car_maintenance_standalone_v1'));

  const del = await engine.handleRequest('/api/data', { method: 'DELETE' });
  assert.equal(del.deleted, true);

  const after = await engine.handleRequest('/api/dashboard');
  assert.equal(after.stats.customers, 0);
  assert.equal(after.stats.vehicles, 0);
  assert.equal(after.stats.maintenance_records, 0);

  const settings = await engine.handleRequest('/api/settings');
  assert.ok(settings.settings.workshop_name.length > 0);
});

test('standalone engine sends WhatsApp reminders with an injected native fetch', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => '{"messages":[{"id":"wamid.local"}]}' };
  };
  const mem = new Map();
  const engine = createEngine({
    storage: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, v),
    },
    seed: false,
    todayStr: '2026-12-06',
    fetchImpl: mockFetch,
  });

  await engine.handleRequest('/api/settings', {
    method: 'PUT',
    body: JSON.stringify({
      delivery_mode: 'whatsapp_cloud',
      whatsapp_cloud_phone_number_id: '99887766',
      whatsapp_cloud_access_token: 'EAAG-local',
      whatsapp_cloud_template_name: '',
    }),
  });
  const c = await engine.handleRequest('/api/customers', {
    method: 'POST',
    body: JSON.stringify({ name: 'ريم القحطاني', phone: '0554445566' }),
  });
  await engine.handleRequest('/api/vehicles', {
    method: 'POST',
    body: JSON.stringify({
      customer_id: c.customer.id,
      make: 'نيسان',
      model: 'صني',
      plate_number: 'ر ي م 7788',
      next_maintenance_date: '2026-12-10',
    }),
  });

  const batch = await engine.runDueRemindersBatch({ triggerType: 'auto' });
  assert.equal(batch.sent, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.type, 'text');
  assert.equal(calls[0].body.to, '966554445566');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer EAAG-local');

  const dash = await engine.handleRequest('/api/dashboard');
  assert.equal(dash.stats.reminders_sent, 1);
});

test('accounting: invoices, partial payments, supplier debts, and dashboard finance stats', async () => {
  const ctx = createTestContext({ todayStr: '2026-12-06', seed: false });
  try {
    const c = await reqJson(ctx, '/api/customers', {
      method: 'POST',
      body: JSON.stringify({ name: 'ماجد الحربي', phone: '966500001111' }),
    });
    assert.equal(c.status, 201);

    const created = await reqJson(ctx, '/api/accounting', {
      method: 'POST',
      body: JSON.stringify({
        direction: 'receivable',
        customer_id: c.body.customer.id,
        party_name: 'ماجد الحربي',
        party_phone: '966500001111',
        service_type: 'صيانة 40 ألف كم',
        txn_date: '2026-12-02',
        due_date: '2026-12-04',
        amount: 1000,
        paid_amount: 200,
        payment_method: 'transfer',
      }),
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.transaction.remaining, 800);
    assert.equal(created.body.transaction.status, 'overdue');

    // paid_amount cannot exceed amount
    const invalid = await reqJson(ctx, '/api/accounting', {
      method: 'POST',
      body: JSON.stringify({
        direction: 'receivable',
        party_name: 'ماجد الحربي',
        amount: 100,
        paid_amount: 200,
      }),
    });
    assert.equal(invalid.status, 400);

    const pay = await reqJson(ctx, `/api/accounting/${created.body.transaction.id}/payment`, {
      method: 'POST',
      body: JSON.stringify({ amount: 300 }),
    });
    assert.equal(pay.status, 200);
    assert.equal(pay.body.transaction.paid_amount, 500);
    assert.equal(pay.body.transaction.remaining, 500);
    assert.equal(pay.body.transaction.status, 'overdue');

    const overpay = await reqJson(ctx, `/api/accounting/${created.body.transaction.id}/payment`, {
      method: 'POST',
      body: JSON.stringify({ amount: 900 }),
    });
    assert.equal(overpay.status, 400);

    await reqJson(ctx, '/api/accounting', {
      method: 'POST',
      body: JSON.stringify({
        direction: 'payable',
        party_name: 'مؤسسة الإطارات',
        txn_date: '2026-12-05',
        due_date: '2026-12-20',
        amount: 400,
        paid_amount: 0,
        payment_method: 'credit',
      }),
    });

    const list = await reqJson(ctx, '/api/accounting');
    assert.equal(list.status, 200);
    assert.equal(list.body.transactions.length, 2);
    assert.equal(list.body.summary.receivable_total, 500);
    assert.equal(list.body.summary.payable_total, 400);
    assert.equal(list.body.summary.net_balance, 100);
    assert.equal(list.body.summary.paid_this_month, 500);

    const filtered = await reqJson(ctx, '/api/accounting?direction=payable&status=open');
    assert.equal(filtered.body.transactions.length, 1);
    assert.equal(filtered.body.transactions[0].party_name, 'مؤسسة الإطارات');

    const customers = await reqJson(ctx, '/api/customers');
    const linked = customers.body.customers.find((x) => x.id === c.body.customer.id);
    assert.equal(linked.debt_remaining, 500);

    const profile = await reqJson(ctx, `/api/customers/${c.body.customer.id}`);
    assert.equal(profile.body.transactions.length, 1);

    const dash = await reqJson(ctx, '/api/dashboard');
    assert.equal(dash.body.stats.transactions, 2);
    assert.equal(dash.body.stats.receivable_total, 500);
    assert.equal(dash.body.stats.payable_total, 400);
    assert.equal(dash.body.finance.net_balance, 100);
  } finally {
    ctx.close();
  }
});

test('accounting: clear-all removes transactions while keeping settings', async () => {
  const ctx = createTestContext({ todayStr: '2026-12-06', seed: true });
  try {
    const before = await reqJson(ctx, '/api/accounting');
    assert.ok(before.body.transactions.length > 0);
    const clear = await reqJson(ctx, '/api/data', { method: 'DELETE' });
    assert.equal(clear.status, 200);
    const after = await reqJson(ctx, '/api/accounting');
    assert.equal(after.body.transactions.length, 0);
    const settings = await reqJson(ctx, '/api/settings');
    assert.ok(settings.body.settings);
  } finally {
    ctx.close();
  }
});

test('standalone accounting mirrors CRUD, payment, debt badges, and clear-all', async () => {
  const mem = new Map();
  const engine = createEngine({
    storage: {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, v),
    },
    seed: false,
    todayStr: '2026-12-06',
  });

  const c = await engine.handleRequest('/api/customers', {
    method: 'POST',
    body: JSON.stringify({ name: 'ريم القحطاني', phone: '966555556666' }),
  });
  const tx = await engine.handleRequest('/api/accounting', {
    method: 'POST',
    body: JSON.stringify({
      direction: 'receivable',
      customer_id: c.customer.id,
      party_name: 'ريم القحطاني',
      party_phone: '966555556666',
      service_type: 'فحص شامل',
      txn_date: '2026-12-01',
      due_date: '2026-12-05',
      amount: 600,
      paid_amount: 100,
      payment_method: 'cash',
    }),
  });
  assert.equal(tx.transaction.remaining, 500);
  assert.equal(tx.transaction.status, 'overdue');
  assert.equal(tx.summary.receivable_total, 500);

  const paid = await engine.handleRequest(`/api/accounting/${tx.transaction.id}/payment`, {
    method: 'POST',
    body: JSON.stringify({ amount: 500 }),
  });
  assert.equal(paid.transaction.remaining, 0);
  assert.equal(paid.transaction.status, 'paid');

  const second = await engine.handleRequest('/api/accounting', {
    method: 'POST',
    body: JSON.stringify({
      direction: 'payable',
      party_name: 'مورد الزيوت',
      txn_date: '2026-12-06',
      amount: 250,
      payment_method: 'transfer',
    }),
  });
  assert.equal(second.summary.payable_total, 250);

  await engine.handleRequest('/api/accounting', {
    method: 'POST',
    body: JSON.stringify({
      direction: 'receivable',
      customer_id: c.customer.id,
      party_name: 'ريم القحطاني',
      txn_date: '2026-12-06',
      amount: 300,
    }),
  });
  const list = await engine.handleRequest('/api/customers');
  const withDebt = list.customers.find((x) => x.id === c.customer.id);
  assert.equal(withDebt.debt_remaining, 300);

  const profile = await engine.handleRequest(`/api/customers/${c.customer.id}`);
  assert.equal(profile.transactions.length, 2);

  const updated = await engine.handleRequest(`/api/accounting/${tx.transaction.id}`, {
    method: 'PUT',
    body: JSON.stringify({ notes: 'سددت نقداً', service_type: 'فحص شامل + غسيل' }),
  });
  assert.equal(updated.transaction.notes, 'سددت نقداً');

  await engine.handleRequest('/api/data', { method: 'DELETE' });
  const after = await engine.handleRequest('/api/accounting');
  assert.equal(after.transactions.length, 0);
  const dash = await engine.handleRequest('/api/dashboard');
  assert.equal(dash.stats.transactions, 0);
  assert.equal(dash.finance.receivable_total, 0);

  // Customers can be deleted while their transactions remain detached
  const c2 = await engine.handleRequest('/api/customers', {
    method: 'POST',
    body: JSON.stringify({ name: 'زبون مؤقت', phone: '966500009999' }),
  });
  const tx2 = await engine.handleRequest('/api/accounting', {
    method: 'POST',
    body: JSON.stringify({
      direction: 'receivable',
      customer_id: c2.customer.id,
      party_name: 'زبون مؤقت',
      txn_date: '2026-12-06',
      amount: 120,
    }),
  });
  await engine.handleRequest(`/api/customers/${c2.customer.id}`, { method: 'DELETE' });
  const all = await engine.handleRequest('/api/accounting');
  const detached = all.transactions.find((t) => t.id === tx2.transaction.id);
  assert.ok(detached);
  assert.equal(detached.customer_id, null);
});
