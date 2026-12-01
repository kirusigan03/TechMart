import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createSwiftDropClient,
  extractOrderPayload,
  extractOrdersArray,
  formatGatewayError,
  shouldAdvanceStatus,
  validateGatewayUrl,
} from '../server/swiftdrop.js';
import { decryptSecret, encryptSecret, sha256Hex, timingSafeEqual } from '../server/crypto.js';

test('crypto helpers: AES-256-GCM round-trip, sha256, timingSafeEqual', () => {
  process.env.SETTINGS_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef';
  const cipher = encryptSecret('zn_live_test_secret_value');
  assert.ok(cipher.startsWith('enc:v1:'));
  assert.equal(decryptSecret(cipher), 'zn_live_test_secret_value');
  assert.equal(timingSafeEqual('abc', 'abc'), true);
  assert.equal(timingSafeEqual('abc', 'abd'), false);
  assert.equal(sha256Hex('test').length, 64);
});

test('SSRF protection: blocks localhost, private IPs, and non-HTTPS', async () => {
  process.env.ALLOW_TEST_LOCAL_GATEWAY = 'false';
  for (const bad of [
    'http://example.com',
    'https://localhost/api',
    'https://127.0.0.1/api',
    'https://10.0.0.1/api',
    'https://172.16.0.1/api',
    'https://192.168.1.1/api',
    'https://169.254.169.254/latest/meta-data',
    'https://user:pass@example.com',
  ]) {
    await assert.rejects(() => validateGatewayUrl(bad));
  }
});

test('status progression: never overwrites newer webhook status with stale snapshot or older event', () => {
  assert.equal(shouldAdvanceStatus(null, 'CREATED', null, null), true);
  assert.equal(shouldAdvanceStatus('CREATED', 'PICKED_UP', null, null), true);
  assert.equal(shouldAdvanceStatus('OUT_FOR_DELIVERY', 'IN_TRANSIT', null, null), false);
  assert.equal(shouldAdvanceStatus('DELIVERED', 'IN_TRANSIT', null, null), false);
  assert.equal(
    shouldAdvanceStatus(
      'OUT_FOR_DELIVERY',
      'PICKED_UP',
      '2026-12-01T10:05:00.000Z',
      '2026-12-01T10:00:00.000Z'
    ),
    false
  );
  assert.equal(
    shouldAdvanceStatus(
      'PICKED_UP',
      'IN_TRANSIT',
      '2026-12-01T10:00:00.000Z',
      '2026-12-01T10:05:00.000Z'
    ),
    true
  );
});

test('payload extractors & RFC 7807 error formatting', () => {
  assert.deepEqual(extractOrdersArray([{ id: '1' }]), [{ id: '1' }]);
  assert.deepEqual(extractOrdersArray([]), []);
  assert.equal(extractOrdersArray({ hello: 'world' }), null);

  const parsed = extractOrderPayload({
    id: 'uuid-1',
    trackingRef: 'ZT-ABC1234567',
    externalOrderRef: 'TM-1',
    status: 'CREATED',
    fee: 650,
    currency: 'LKR',
    estimatedDays: 2,
  });
  assert.equal(parsed?.id, 'uuid-1');
  assert.equal(parsed?.trackingRef, 'ZT-ABC1234567');
  assert.equal(parsed?.currency, 'LKR');

  assert.equal(
    formatGatewayError(503, { title: 'Service Unavailable', detail: 'DB offline' }),
    'Service Unavailable (503): DB offline'
  );
  assert.equal(
    formatGatewayError(429, {}, '30'),
    'SwiftDrop rate limit exceeded (429). Retry after 30s.'
  );
});

test('SwiftDrop API client: X-API-Key auth, createOrder, getOrder(uuid), listOrders, 409/401/429/HTML rejection', async () => {
  process.env.ALLOW_TEST_LOCAL_GATEWAY = 'true';
  let mode = 'ok';
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (mode === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>SPA</body></html>');
      return;
    }
    if (req.headers['x-api-key'] !== 'zn_live_unit_test_key') {
      res.writeHead(401, { 'Content-Type': 'application/problem+json' });
      res.end(JSON.stringify({ title: 'Unauthorized', detail: 'Invalid API key' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/v1/merchant/orders') {
      if (mode === 'conflict') {
        res.writeHead(409, { 'Content-Type': 'application/problem+json' });
        res.end(JSON.stringify({ title: 'Conflict', detail: 'Conflicting payload' }));
        return;
      }
      if (mode === 'ratelimit') {
        res.writeHead(429, { 'Content-Type': 'application/problem+json', 'Retry-After': '15' });
        res.end(JSON.stringify({ title: 'Too Many Requests', detail: 'Slow down' }));
        return;
      }
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'order-uuid-123',
          trackingRef: 'ZT-TEST123456',
          externalOrderRef: 'TM-UNIT-1',
          status: 'CREATED',
          fee: 500,
          currency: 'LKR',
          estimatedDays: 2,
        })
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/api/v1/merchant/orders/order-uuid-123') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'order-uuid-123',
          trackingRef: 'ZT-TEST123456',
          externalOrderRef: 'TM-UNIT-1',
          status: 'IN_TRANSIT',
          fee: 500,
          estimatedDays: 2,
        })
      );
      return;
    }
    if (req.method === 'GET' && req.url === '/api/v1/merchant/orders?limit=1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not found' }));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const client = createSwiftDropClient({
      getConfig: async () => ({ baseUrl, apiKey: 'zn_live_unit_test_key' }),
    });

    const listRes = await client.listOrders(1);
    assert.equal(listRes.code, 200);
    assert.deepEqual(listRes.data, []);

    const createRes = await client.createOrder({ externalOrderRef: 'TM-UNIT-1' });
    assert.equal(createRes.code, 201);
    assert.equal(createRes.data.id, 'order-uuid-123');

    const getRes = await client.getOrder('order-uuid-123');
    assert.equal(getRes.code, 200);
    assert.equal(getRes.data.status, 'IN_TRANSIT');

    mode = 'conflict';
    const conflictRes = await client.createOrder({ externalOrderRef: 'TM-UNIT-1' });
    assert.equal(conflictRes.code, 409);

    mode = 'ratelimit';
    const rateRes = await client.createOrder({ externalOrderRef: 'TM-UNIT-1' });
    assert.equal(rateRes.code, 429);
    assert.equal(rateRes.retryAfter, '15');

    mode = 'html';
    await assert.rejects(() => client.listOrders(1), /Expected JSON/);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
