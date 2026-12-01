import crypto from 'node:crypto';
import http from 'node:http';
import app, { validateGatewayUrl } from '../server/app.js';
import { closePool, query } from '../server/db.js';
import { decryptSecret, encryptSecret } from '../server/crypto.js';

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function startMockZentroServer() {
  let mode = 'ok';
  const requests = [];
  const createdOrders = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: bodyText });

    if (mode === 'timeout') {
      return;
    }
    if (mode === 'html-200') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><title>SwiftDrop</title><body>SPA</body></html>');
      return;
    }
    if (mode === 'bad-json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hello: 'not-orders' }));
      return;
    }
    if (mode === 'problem-503') {
      res.writeHead(503, { 'Content-Type': 'application/problem+json' });
      res.end(
        JSON.stringify({
          type: 'about:blank',
          title: 'Service Unavailable',
          status: 503,
          detail: 'Merchant authentication is temporarily unavailable.',
          instance: '/api/v1/merchant/orders',
        })
      );
      return;
    }
    if (req.headers['x-api-key'] !== 'zn_live_mock_valid_key_123') {
      res.writeHead(401, { 'Content-Type': 'application/problem+json' });
      res.end(
        JSON.stringify({
          type: 'about:blank',
          title: 'Unauthorized',
          status: 401,
          detail: 'Invalid merchant API key.',
        })
      );
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/merchant/orders')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (mode === 'empty-array') {
        res.end(JSON.stringify([]));
        return;
      }
      res.end(
        JSON.stringify(
          createdOrders.length > 0
            ? createdOrders
            : [{ id: 'mock-1', trackingRef: 'SW-001', status: 'CREATED' }]
        )
      );
      return;
    }
    if (req.method === 'POST' && req.url === '/api/v1/merchant/orders') {
      if (mode === 'fail-order') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Upstream courier unavailable' }));
        return;
      }
      const parsed = JSON.parse(bodyText);
      const created = {
        id: `zentro-${parsed.externalOrderRef}`,
        externalOrderRef: parsed.externalOrderRef,
        trackingRef: `SW-${parsed.externalOrderRef.slice(-6).toUpperCase()}`,
        status: 'CREATED',
        fee: parsed.isExpress ? 950 : 450,
        estimatedDays: parsed.isExpress ? 1 : 3,
      };
      createdOrders.push(created);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(created));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    setMode: (m) => {
      mode = m;
    },
    seedOrder: (o) => createdOrders.push(o),
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function runSmokeTests() {
  process.env.ALLOW_TEST_LOCAL_GATEWAY = 'true';
  const mockZentro = await startMockZentroServer();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const testOrderRef = `TM-SMOKE-${crypto.randomUUID().slice(0, 8)}`;
  const reconcileRef = `TM-RECON-${crypto.randomUUID().slice(0, 8)}`;
  const failedOrderRef = `TM-FAIL-${crypto.randomUUID().slice(0, 8)}`;
  const testOrderToken = crypto.randomUUID();
  const reconcileToken = crypto.randomUUID();
  const failedOrderToken = crypto.randomUUID();
  const testEvent1 = `evt-smoke-1-${crypto.randomUUID().slice(0, 8)}`;
  const testEventOld = `evt-smoke-old-${crypto.randomUUID().slice(0, 8)}`;
  const testWebhookSecret = 'whsec_smoke_test_secret_1234567890';

  const savedSettingsBackup = await query('SELECT key, value, is_encrypted FROM merchant_settings');
  const phoneStockBefore = (await query("SELECT stock FROM products WHERE id = 'phone'")).rows[0]?.stock;

  try {
    // 1. Health & strict TLS database connectivity
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert(healthRes.status === 200, `Expected /api/health 200, got ${healthRes.status}`);
    assert((await healthRes.json()).ok === true, 'Health check ok should be true');
    console.log('✓ GET /api/health passed (strict Supabase TLS verified)');

    // 2. Expanded catalog check (24+ products)
    const prodRes = await fetch(`${baseUrl}/api/products`);
    assert(prodRes.status === 200, `Expected /api/products 200, got ${prodRes.status}`);
    const products = await prodRes.json();
    assert(Array.isArray(products) && products.length >= 24, `Expected >= 24 products, got ${products.length}`);
    assert(products.every((p) => p.description && p.stock >= 0 && p.image), 'Products missing description/stock/image');
    console.log(`✓ GET /api/products passed (${products.length} products)`);

    // 3. Encryption round-trip
    const cipher = encryptSecret('zn_live_sample_secret');
    assert(cipher.startsWith('enc:v1:'), 'Encrypted value must use enc:v1 prefix');
    assert(decryptSecret(cipher) === 'zn_live_sample_secret', 'Decrypted value must match');
    console.log('✓ AES-256-GCM encryption verified');

    // 4. SSRF protection checks
    for (const blocked of [
      'http://localhost:8080',
      'https://localhost/api',
      'https://127.0.0.1/api',
      'https://192.168.1.10/api',
      'https://10.0.0.5/api',
      'https://169.254.169.254/latest/meta-data',
    ]) {
      let rejected = false;
      try {
        process.env.ALLOW_TEST_LOCAL_GATEWAY = 'false';
        await validateGatewayUrl(blocked);
      } catch {
        rejected = true;
      } finally {
        process.env.ALLOW_TEST_LOCAL_GATEWAY = 'true';
      }
      assert(rejected, `SSRF URL should be rejected: ${blocked}`);
    }
    console.log('✓ SSRF outbound URL protections verified');

    // 5. Unauthorized access & Admin login
    const unauthSettings = await fetch(`${baseUrl}/api/admin/settings`);
    assert(unauthSettings.status === 401, 'Unauthorized /api/admin/settings must return 401');

    const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password-123' }),
    });
    assert(badLogin.status === 401, `Expected 401 for wrong password, got ${badLogin.status}`);

    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }),
    });
    assert(loginRes.status === 200, `Expected 200 on admin login, got ${loginRes.status}`);
    const { token: adminToken } = await loginRes.json();
    const authHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminToken}`,
    };
    console.log('✓ Admin login & unauthorized access guards verified');

    // 6. Test HTML-200 rejection, bad JSON, HTTP 503 problem+json surfacing, invalid key & unreachable URL
    mockZentro.setMode('html-200');
    const htmlTest = await fetch(`${baseUrl}/api/admin/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ baseUrl: mockZentro.url, key: 'zn_live_mock_valid_key_123' }),
    });
    assert(htmlTest.status === 502, `HTML 200 must be rejected as 502, got ${htmlTest.status}`);
    assert((await htmlTest.json()).verified === false, 'HTML 200 must never set verified=true');

    mockZentro.setMode('problem-503');
    const err503Test = await fetch(`${baseUrl}/api/admin/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ baseUrl: mockZentro.url, key: 'zn_live_mock_valid_key_123' }),
    });
    assert(err503Test.status === 503, `Expected 503 surfaced directly, got ${err503Test.status}`);
    const err503Json = await err503Test.json();
    assert(err503Json.verified === false, '503 must set verified=false');
    assert(
      err503Json.message.includes('Merchant authentication is temporarily unavailable.'),
      `Expected RFC 7807 detail message, got: ${err503Json.message}`
    );

    mockZentro.setMode('bad-json');
    const badJsonTest = await fetch(`${baseUrl}/api/admin/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ baseUrl: mockZentro.url, key: 'zn_live_mock_valid_key_123' }),
    });
    assert(badJsonTest.status === 502, 'Unexpected JSON structure must return 502');

    mockZentro.setMode('ok');
    const invalidKeyTest = await fetch(`${baseUrl}/api/admin/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ baseUrl: mockZentro.url, key: 'zn_live_wrong_key' }),
    });
    assert(invalidKeyTest.status === 401, `Invalid API key must return 401, got ${invalidKeyTest.status}`);
    assert((await invalidKeyTest.json()).verified === false, 'Invalid API key must report verified=false');

    const badUrlTest = await fetch(`${baseUrl}/api/admin/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ baseUrl: 'https://nonexistent.invalid.example', key: 'zn_live_x' }),
    });
    assert(badUrlTest.status === 502, `Unreachable URL must return 502, got ${badUrlTest.status}`);
    console.log('✓ HTML-as-200, HTTP 503 RFC 7807 detail, invalid key, bad JSON & unreachable URL verified');

    // 7. Save mock gateway settings & test empty array [] response (documented Zentro contract)
    const saveRes = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        baseUrl: mockZentro.url,
        key: 'zn_live_mock_valid_key_123',
        secret: testWebhookSecret,
      }),
    });
    assert(saveRes.status === 200, 'Saving valid settings should succeed');
    const saveJson = await saveRes.json();
    assert(saveJson.settings.connectionStatus === 'unverified', 'Saving settings must reset connectionStatus to unverified');
    assert(saveJson.settings.webhookStatus !== 'Verified', 'Saving secret must not mark webhook Verified');

    // Verify stored key & secret are encrypted in DB
    const dbCreds = await query(
      "SELECT key, value, is_encrypted FROM merchant_settings WHERE key IN ('ZENTRO_API_KEY', 'ZENTRO_WEBHOOK_SECRET')"
    );
    assert(dbCreds.rows.every((r) => r.is_encrypted && r.value.startsWith('enc:v1:')), 'Stored secrets must be encrypted');

    // Empty array [] must succeed
    mockZentro.setMode('empty-array');
    const emptyArrayTest = await fetch(`${baseUrl}/api/admin/test`, { headers: authHeaders });
    assert(emptyArrayTest.status === 200, `Empty JSON array [] must succeed, got ${emptyArrayTest.status}`);
    const emptyJson = await emptyArrayTest.json();
    assert(emptyJson.verified === true && emptyJson.sampleCount === 0, 'Empty array should verify with sampleCount=0');

    mockZentro.setMode('ok');
    const validTest = await fetch(`${baseUrl}/api/admin/test`, { headers: authHeaders });
    assert(validTest.status === 200, `Valid mock Merchant API test failed: ${validTest.status}`);
    assert((await validTest.json()).verified === true, 'Valid Merchant API should set verified=true');
    console.log('✓ Settings encryption, empty JSON array [] support, and valid API verification passed');

    // 8. Checkout validation, failure handling, real order creation, PENDING reconciliation & idempotency
    const badPhoneRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ref: 'TM-BAD-PHONE',
        token: crypto.randomUUID(),
        items: [{ id: 'phone', qty: 1 }],
        name: 'Test User',
        phone: '12345',
        address: '123 Main Street',
        city: 'Colombo',
        destinationType: 'SAME_CITY',
      }),
    });
    assert(badPhoneRes.status === 400, 'Invalid phone should return 400');

    mockZentro.setMode('fail-order');
    const failOrderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ref: failedOrderRef,
        token: failedOrderToken,
        items: [{ id: 'phone', qty: 1 }],
        name: 'Kamal Perera',
        phone: '0771234567',
        address: '45 Galle Road, Colombo 03',
        city: 'Colombo',
        destinationType: 'SAME_CITY',
        isExpress: false,
        notes: 'Ring bell',
      }),
    });
    assert(failOrderRes.status === 502, `Failed Zentro order must return 502, got ${failOrderRes.status}`);

    // Successful order placement
    mockZentro.setMode('ok');
    const orderPayload = {
      ref: testOrderRef,
      token: testOrderToken,
      items: [{ id: 'phone', qty: 1 }, { id: 'anker-gan', qty: 2 }],
      name: 'Nimal Silva',
      phone: '0779876543',
      address: '88 Kandy Road, Peradeniya',
      city: 'Kandy',
      destinationType: 'OTHER_DISTRICT',
      isExpress: true,
      notes: 'Deliver before 5pm',
    };
    const createOrderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(orderPayload),
    });
    assert(createOrderRes.status === 201, `Expected 201 order created, got ${createOrderRes.status}`);
    const createdOrder = await createOrderRes.json();
    assert(createdOrder.tracking === `SW-${testOrderRef.slice(-6).toUpperCase()}`, 'Tracking mismatch');
    assert(createdOrder.fee === 950 && createdOrder.days === 1, 'Expected real fee=950 and days=1');
    assert(createdOrder.total === 329900 + 2 * 22900, 'Backend subtotal calculation mismatch');

    // Duplicate retry with identical payload -> idempotent 200, no extra Zentro POST
    const callsBeforeRetry = mockZentro.requests.length;
    const retryRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(orderPayload),
    });
    assert(retryRes.status === 200, `Duplicate retry should return 200, got ${retryRes.status}`);
    assert(mockZentro.requests.length === callsBeforeRetry, 'Retry must not re-call Zentro once completed');

    // Ambiguous PENDING retry reconciled via GET /api/v1/merchant/orders?limit=50
    mockZentro.setMode('fail-order');
    const pendingPayload = {
      ref: reconcileRef,
      token: reconcileToken,
      items: [{ id: 'anker-gan', qty: 1 }],
      name: 'Ruwan Dias',
      phone: '0775551234',
      address: '12 Temple Road, Negombo',
      city: 'Negombo',
      destinationType: 'OTHER_DISTRICT',
      isExpress: false,
      notes: '',
    };
    const firstTry = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pendingPayload),
    });
    assert(firstTry.status === 502, 'Initial attempt should stay PENDING on 502');
    // Simulate Zentro actually having created it and returning it in GET /api/v1/merchant/orders
    mockZentro.setMode('ok');
    mockZentro.seedOrder({
      id: `zentro-${reconcileRef}`,
      externalOrderRef: reconcileRef,
      trackingRef: 'SW-RECON-1',
      status: 'CREATED',
      fee: 450,
      estimatedDays: 3,
    });
    const reconciledRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pendingPayload),
    });
    assert(reconciledRes.status === 200, `Expected 200 reconciled order, got ${reconciledRes.status}`);
    const reconciledJson = await reconciledRes.json();
    assert(reconciledJson.tracking === 'SW-RECON-1', 'Expected reconciled trackingRef SW-RECON-1');

    // Conflict with same ref but altered cart
    const conflictRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...orderPayload, items: [{ id: 'phone', qty: 2 }] }),
    });
    assert(conflictRes.status === 409, `Conflicting ref should return 409, got ${conflictRes.status}`);

    const unauthTrack = await fetch(`${baseUrl}/api/orders/${testOrderRef}`);
    assert(unauthTrack.status === 404, 'Missing order token must return 404');
    const authTrack = await fetch(`${baseUrl}/api/orders/${testOrderRef}`, {
      headers: { 'X-Order-Token': testOrderToken },
    });
    assert(authTrack.status === 200, 'Valid order token must return 200');
    assert((await authTrack.json()).items?.length === 2, 'Order items should be persisted and returned');
    console.log('✓ Checkout, PENDING reconciliation, idempotency, conflict guard & order persistence passed');

    // 9. Webhook verification, replay protection, duplicate & out-of-order protection
    const remoteId = `zentro-${testOrderRef}`;
    const newerIso = new Date().toISOString();
    const olderIso = new Date(Date.now() - 120000).toISOString();

    const signAndSend = async (eventId, occurredAt, status, tsOffsetSec = 0) => {
      const ts = String(Math.floor(Date.now() / 1000) + tsOffsetSec);
      const body = JSON.stringify({
        eventId,
        eventType: 'parcel.status.updated',
        aggregateId: remoteId,
        occurredAt,
        payload: { status },
      });
      const sig =
        'sha256=' +
        crypto.createHmac('sha256', testWebhookSecret).update(`${ts}.${body}`).digest('hex');
      return fetch(`${baseUrl}/api/webhooks/swiftdrop`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-SwiftDrop-Timestamp': ts,
          'X-SwiftDrop-Signature': sig,
          'X-SwiftDrop-Event-Id': eventId,
          'X-SwiftDrop-Event-Type': 'parcel.status.updated',
        },
        body,
      });
    };

    assert((await signAndSend('evt-stale', newerIso, 'IN_TRANSIT', -600)).status === 401, 'Stale timestamp must 401');

    const malformedSigHook = await fetch(`${baseUrl}/api/webhooks/swiftdrop`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SwiftDrop-Timestamp': String(Math.floor(Date.now() / 1000)),
        'X-SwiftDrop-Signature': 'sha256=0000',
        'X-SwiftDrop-Event-Id': 'evt-badsig-fmt',
        'X-SwiftDrop-Event-Type': 'parcel.status.updated',
      },
      body: JSON.stringify({
        eventId: 'evt-badsig-fmt',
        eventType: 'parcel.status.updated',
        aggregateId: remoteId,
        occurredAt: newerIso,
        payload: { status: 'IN_TRANSIT' },
      }),
    });
    assert(malformedSigHook.status === 400, 'Malformed signature must 400');

    const badSigHook = await fetch(`${baseUrl}/api/webhooks/swiftdrop`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SwiftDrop-Timestamp': String(Math.floor(Date.now() / 1000)),
        'X-SwiftDrop-Signature': 'sha256=' + '0'.repeat(64),
        'X-SwiftDrop-Event-Id': 'evt-badsig',
        'X-SwiftDrop-Event-Type': 'parcel.status.updated',
      },
      body: JSON.stringify({
        eventId: 'evt-badsig',
        eventType: 'parcel.status.updated',
        aggregateId: remoteId,
        occurredAt: newerIso,
        payload: { status: 'IN_TRANSIT' },
      }),
    });
    assert(badSigHook.status === 401, 'Invalid signature must 401');

    const validHook = await signAndSend(testEvent1, newerIso, 'OUT_FOR_DELIVERY');
    assert(validHook.status === 200, 'Valid signed webhook must 200');
    assert((await validHook.json()).liveVerified === false, 'Local simulated webhook must NOT mark production Verified');

    assert((await signAndSend(testEvent1, newerIso, 'DELIVERED')).status === 200, 'Duplicate event must 200');
    assert((await signAndSend(testEventOld, olderIso, 'PICKED_UP')).status === 200, 'Older event must 200');

    const afterHookOrder = await (
      await fetch(`${baseUrl}/api/orders/${testOrderRef}`, {
        headers: { 'X-Order-Token': testOrderToken },
      })
    ).json();
    assert(afterHookOrder.status === 'OUT_FOR_DELIVERY', `Expected OUT_FOR_DELIVERY, got ${afterHookOrder.status}`);

    const postHookSettings = await (
      await fetch(`${baseUrl}/api/admin/settings`, { headers: authHeaders })
    ).json();
    assert(postHookSettings.webhookStatus !== 'Verified', 'Local webhook must not mark webhookStatus Verified');
    console.log('✓ Webhook signature, replay, duplicate, out-of-order, and local verification guard passed');

    // 10. Logout invalidates session
    await fetch(`${baseUrl}/api/admin/logout`, { method: 'POST', headers: authHeaders });
    assert((await fetch(`${baseUrl}/api/admin/settings`, { headers: authHeaders })).status === 401, 'Token must 401 after logout');
    console.log('✓ Admin logout session invalidation passed');
  } finally {
    await query('DELETE FROM webhook_events WHERE id IN ($1, $2)', [testEvent1, testEventOld]).catch(() => {});
    await query('DELETE FROM orders WHERE ref IN ($1, $2, $3)', [testOrderRef, reconcileRef, failedOrderRef]).catch(() => {});
    if (typeof phoneStockBefore === 'number') {
      await query("UPDATE products SET stock = $1 WHERE id = 'phone'", [phoneStockBefore]).catch(() => {});
    }
    await query("UPDATE products SET stock = 45 WHERE id = 'anker-gan'").catch(() => {});
    await query('DELETE FROM merchant_settings').catch(() => {});
    for (const row of savedSettingsBackup.rows) {
      await query(
        'INSERT INTO merchant_settings (key, value, is_encrypted, updated_at) VALUES ($1, $2, $3, NOW())',
        [row.key, row.value, row.is_encrypted]
      ).catch(() => {});
    }
    await mockZentro.close();
    server.close();
    await closePool();
  }
}

runSmokeTests()
  .then(() => {
    console.log('ALL EXTENDED BACKEND TESTS PASSED');
  })
  .catch((err) => {
    console.error('SMOKE TEST FAILED:', err);
    process.exit(1);
  });
