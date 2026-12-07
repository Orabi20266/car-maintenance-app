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

  const batch1 = engine.runDueRemindersBatch({ triggerType: 'auto' });
  assert.equal(batch1.sent, 1);
  assert.equal(notifications.length, 1);
  assert.ok(notifications[0].title.includes('طلال الشمري'));

  // Deduplication prevents repeating same reminder
  const batch2 = engine.runDueRemindersBatch({ triggerType: 'auto' });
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
