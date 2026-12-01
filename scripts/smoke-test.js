import crypto from 'node:crypto';
import http from 'node:http';
import app from '../server/app.js';
import { closePool, query } from '../server/db.js';
import { decryptSecret, encryptSecret } from '../server/crypto.js';

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

async function runSmokeTests() {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const testOrderRef = `TM-SMOKE-${crypto.randomUUID().slice(0, 8)}`;
  const testOrderToken = crypto.randomUUID();
  const testRemoteId = `remote-smoke-${crypto.randomUUID().slice(0, 8)}`;
  const testEventId = `evt-smoke-${crypto.randomUUID().slice(0, 8)}`;
  const testWebhookSecret = 'whsec_smoke_test_secret_1234567890';
  let prevWebhookSecretRow = null;

  try {
    // 1. Health check
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert(healthRes.status === 200, `Expected /api/health 200, got ${healthRes.status}`);
    const healthJson = await healthRes.json();
    assert(healthJson.ok === true, 'Health check ok should be true');
    console.log('✓ GET /api/health passed');

    // 2. Products check
    const prodRes = await fetch(`${baseUrl}/api/products`);
    assert(prodRes.status === 200, `Expected /api/products 200, got ${prodRes.status}`);
    const products = await prodRes.json();
    assert(Array.isArray(products) && products.length >= 4, 'Expected at least 4 seeded products');
    console.log(`✓ GET /api/products passed (${products.length} products)`);

    // 3. Encryption round-trip
    const cipher = encryptSecret('zn_live_sample_secret');
    assert(cipher.startsWith('enc:v1:'), 'Encrypted value must use enc:v1 prefix');
    assert(decryptSecret(cipher) === 'zn_live_sample_secret', 'Decrypted value must match');
    console.log('✓ AES-256-GCM encrypt/decrypt verified');

    // 4. Admin login & DB-backed session verification
    const adminPass = process.env.ADMIN_PASSWORD;
    assert(adminPass, 'ADMIN_PASSWORD must be set for smoke test');
    const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password-123' }),
    });
    assert(badLogin.status === 401, `Expected 401 for wrong password, got ${badLogin.status}`);

    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: adminPass }),
    });
    assert(loginRes.status === 200, `Expected 200 on admin login, got ${loginRes.status}`);
    const { token: adminToken } = await loginRes.json();
    assert(typeof adminToken === 'string' && adminToken.length === 64, 'Expected 64-char hex admin token');

    const settingsRes = await fetch(`${baseUrl}/api/admin/settings`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert(settingsRes.status === 200, `Expected 200 on /api/admin/settings, got ${settingsRes.status}`);
    const settingsJson = await settingsRes.json();
    assert(settingsJson.webhookUrl.endsWith('/api/webhooks/swiftdrop'), 'Expected webhookUrl to end with /api/webhooks/swiftdrop');
    console.log('✓ Admin login, DB session, and Merchant Settings verified');

    // 5. Validation check on /api/orders
    const badOrderRes = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ref: 'bad', token: 'not-uuid', items: [] }),
    });
    assert(badOrderRes.status === 400, `Expected 400 on invalid order, got ${badOrderRes.status}`);

    // 6. Seed synthetic order + order_items in DB & test tracking lookup + webhook verification
    const existingSecret = await query(
      'SELECT value, is_encrypted FROM merchant_settings WHERE key = $1',
      ['ZENTRO_WEBHOOK_SECRET']
    );
    if (existingSecret.rows.length > 0) {
      prevWebhookSecretRow = existingSecret.rows[0];
    }
    await query(
      `INSERT INTO merchant_settings (key, value, is_encrypted, updated_at)
       VALUES ($1, $2, TRUE, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, is_encrypted = TRUE`,
      ['ZENTRO_WEBHOOK_SECRET', encryptSecret(testWebhookSecret)]
    );

    const insertedOrder = await query(
      `INSERT INTO orders (
         ref, token, body,
         recipient_name, recipient_phone, recipient_address, recipient_city,
         destination_type, is_express, total, weight_kg,
         remote_id, tracking, status
       )
       VALUES ($1, $2, '{}', 'Smoke Test', '0771234567', '123 Test Street', 'Colombo', 'SAME_CITY', FALSE, 329900, 0.50, $3, 'TRK-SMOKE', 'CREATED')
       RETURNING id`,
      [testOrderRef, testOrderToken, testRemoteId]
    );
    await query(
      `INSERT INTO order_items (order_id, product_id, product_name, unit_price, unit_weight, quantity, line_total)
       VALUES ($1, 'phone', 'iPhone 16 Pro', 329900, 0.50, 1, 329900)`,
      [insertedOrder.rows[0].id]
    );

    const trackRes = await fetch(`${baseUrl}/api/orders/${testOrderRef}`, {
      headers: { 'X-Order-Token': testOrderToken },
    });
    assert(trackRes.status === 200, `Expected 200 on order tracking, got ${trackRes.status}`);
    const tracked = await trackRes.json();
    assert(tracked.status === 'CREATED', 'Initial order status should be CREATED');
    console.log('✓ Order tracking & token guard verified');

    // 7. Webhook replay rejection + valid HMAC signature + duplicate idempotency + order status update
    const staleTs = String(Math.floor(Date.now() / 1000) - 600);
    const payload = JSON.stringify({
      eventId: testEventId,
      eventType: 'parcel.status.updated',
      aggregateId: testRemoteId,
      occurredAt: new Date().toISOString(),
      payload: { status: 'IN_TRANSIT' },
    });
    const staleSig =
      'sha256=' +
      crypto.createHmac('sha256', testWebhookSecret).update(`${staleTs}.${payload}`).digest('hex');

    const replayRes = await fetch(`${baseUrl}/api/webhooks/swiftdrop`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SwiftDrop-Timestamp': staleTs,
        'X-SwiftDrop-Signature': staleSig,
        'X-SwiftDrop-Event-Id': testEventId,
        'X-SwiftDrop-Event-Type': 'parcel.status.updated',
      },
      body: payload,
    });
    assert(replayRes.status === 401, `Expected 401 on stale webhook timestamp, got ${replayRes.status}`);

    const freshTs = String(Math.floor(Date.now() / 1000));
    const freshSig =
      'sha256=' +
      crypto.createHmac('sha256', testWebhookSecret).update(`${freshTs}.${payload}`).digest('hex');

    const hookRes1 = await fetch(`${baseUrl}/api/webhooks/swiftdrop`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SwiftDrop-Timestamp': freshTs,
        'X-SwiftDrop-Signature': freshSig,
        'X-SwiftDrop-Event-Id': testEventId,
        'X-SwiftDrop-Event-Type': 'parcel.status.updated',
      },
      body: payload,
    });
    assert(hookRes1.status === 200, `Expected 200 on valid webhook, got ${hookRes1.status}`);

    // Duplicate delivery
    const hookRes2 = await fetch(`${baseUrl}/api/webhooks/swiftdrop`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SwiftDrop-Timestamp': freshTs,
        'X-SwiftDrop-Signature': freshSig,
        'X-SwiftDrop-Event-Id': testEventId,
        'X-SwiftDrop-Event-Type': 'parcel.status.updated',
      },
      body: payload,
    });
    assert(hookRes2.status === 200, 'Duplicate webhook must respond idempotently with 200');

    const updatedTrack = await (
      await fetch(`${baseUrl}/api/orders/${testOrderRef}`, {
        headers: { 'X-Order-Token': testOrderToken },
      })
    ).json();
    assert(updatedTrack.status === 'IN_TRANSIT', `Expected IN_TRANSIT after webhook, got ${updatedTrack.status}`);
    console.log('✓ Webhook signature, replay protection, deduplication, and order status update verified');

    // 8. Admin test connection if ZENTRO_API_KEY is configured
    const hasKeyRes = await query(
      "SELECT 1 FROM merchant_settings WHERE key = 'ZENTRO_API_KEY'"
    );
    if (hasKeyRes.rows.length > 0 || process.env.ZENTRO_API_KEY) {
      const zentroTest = await fetch(`${baseUrl}/api/admin/test`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      const zentroBody = await zentroTest.json();
      console.log(`✓ Zentro connection test executed: HTTP ${zentroTest.status} (${zentroBody.message})`);
    } else {
      console.log('ℹ ZENTRO_API_KEY not configured; skipped live Zentro gateway test');
    }
  } finally {
    await query('DELETE FROM webhook_events WHERE id = $1', [testEventId]).catch(() => {});
    await query('DELETE FROM orders WHERE ref = $1', [testOrderRef]).catch(() => {});
    if (prevWebhookSecretRow) {
      await query(
        'UPDATE merchant_settings SET value = $1, is_encrypted = $2 WHERE key = $3',
        [prevWebhookSecretRow.value, prevWebhookSecretRow.is_encrypted, 'ZENTRO_WEBHOOK_SECRET']
      ).catch(() => {});
    } else {
      await query('DELETE FROM merchant_settings WHERE key = $1', ['ZENTRO_WEBHOOK_SECRET']).catch(
        () => {}
      );
    }
    server.close();
    await closePool();
  }
}

runSmokeTests()
  .then(() => {
    console.log('ALL SMOKE TESTS PASSED');
  })
  .catch((err) => {
    console.error('SMOKE TEST FAILED:', err);
    process.exit(1);
  });
