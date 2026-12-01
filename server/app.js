import express from 'express';
import crypto from 'node:crypto';
import { query, withTransaction } from './db.js';
import { decryptSecret, encryptSecret, sha256Hex, timingSafeEqual } from './crypto.js';

const ENCRYPTED_KEYS = new Set(['ZENTRO_API_KEY', 'ZENTRO_WEBHOOK_SECRET']);
const VALID_WEBHOOK_EVENTS = new Set(['parcel.created', 'parcel.status.updated']);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const fail = (res, status, message) => res.status(status).json({ message });

async function getSetting(key) {
  const { rows } = await query(
    'SELECT value, is_encrypted FROM merchant_settings WHERE key = $1',
    [key]
  );
  if (rows.length > 0) {
    const row = rows[0];
    return row.is_encrypted ? decryptSecret(row.value) : row.value;
  }
  return process.env[key] || '';
}

async function setSetting(client, key, value) {
  const shouldEncrypt = ENCRYPTED_KEYS.has(key);
  const storedValue = shouldEncrypt ? encryptSecret(value) : value;
  await client.query(
    `INSERT INTO merchant_settings (key, value, is_encrypted, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (key) DO UPDATE
     SET value = EXCLUDED.value,
         is_encrypted = EXCLUDED.is_encrypted,
         updated_at = NOW()`,
    [key, storedValue, shouldEncrypt]
  );
}

function resolvePublicUrl(req) {
  if (process.env.PUBLIC_URL) {
    return process.env.PUBLIC_URL;
  }
  if (process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  const host = req.get('x-forwarded-host') || req.get('host');
  if (host) {
    const proto = (req.get('x-forwarded-proto') || req.protocol || 'http')
      .split(',')[0]
      .trim();
    return `${proto}://${host}`;
  }
  return 'http://localhost:3000';
}

function publicOrder(row) {
  return {
    ref: row.ref,
    tracking: row.tracking,
    status: row.status,
    total: Number(row.total),
    fee: row.fee == null ? null : Number(row.fee),
    days: row.days == null ? null : Number(row.days),
  };
}

async function adminAuth(req, res, next) {
  try {
    const token = req.get('authorization')?.replace(/^Bearer /, '');
    if (!token) {
      return fail(res, 401, 'Admin login required');
    }
    const tokenHash = sha256Hex(token);
    const { rows } = await query(
      'SELECT 1 FROM admin_sessions WHERE token_hash = $1 AND expires_at > NOW()',
      [tokenHash]
    );
    if (rows.length === 0) {
      return fail(res, 401, 'Admin login required');
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

async function remote(method, body) {
  const [base, key] = await Promise.all([
    getSetting('ZENTRO_BASE_URL'),
    getSetting('ZENTRO_API_KEY'),
  ]);
  if (!base || !key) {
    throw new Error('Configure SwiftDrop in Merchant Settings first');
  }
  const url =
    base.replace(/\/$/, '') +
    '/api/v1/merchant/orders' +
    (method === 'GET' ? '?limit=50' : '');
  const response = await fetch(url, {
    method,
    headers: {
      'X-API-Key': key,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
    redirect: 'error',
  });
  let data;
  try {
    data = await response.json();
  } catch {
    data = { message: 'Non-JSON gateway response' };
  }
  return { code: response.status, data };
}

// Raw-body webhook route MUST stay mounted before express.json()
app.post(
  '/api/webhooks/swiftdrop',
  express.raw({ type: 'application/json', limit: '128kb' }),
  async (req, res) => {
    try {
      const ts = req.get('X-SwiftDrop-Timestamp');
      const sig = req.get('X-SwiftDrop-Signature');
      const id = req.get('X-SwiftDrop-Event-Id');
      const headerType = req.get('X-SwiftDrop-Event-Type');
      const secret = await getSetting('ZENTRO_WEBHOOK_SECRET');

      if (!secret || !Buffer.isBuffer(req.body) || !/^\d{1,12}$/.test(ts || '') || !id) {
        return fail(res, 400, 'Invalid webhook configuration or headers');
      }

      const expected =
        'sha256=' +
        crypto.createHmac('sha256', secret).update(`${ts}.`).update(req.body).digest('hex');
      const age = Date.now() / 1000 - Number(ts);
      if (!timingSafeEqual(sig, expected) || age > 300 || age < -60) {
        return fail(res, 401, 'Invalid signature or timestamp');
      }

      let event;
      try {
        event = JSON.parse(req.body.toString('utf8'));
      } catch {
        return fail(res, 400, 'Invalid JSON');
      }

      const status =
        event.payload?.status || (event.eventType === 'parcel.created' ? 'CREATED' : null);
      const occurredMs = Date.parse(event.occurredAt);
      if (
        event.eventId !== id ||
        event.eventType !== headerType ||
        !VALID_WEBHOOK_EVENTS.has(event.eventType) ||
        !event.aggregateId ||
        !status ||
        !Number.isFinite(occurredMs)
      ) {
        return fail(res, 400, 'Invalid event');
      }

      const occurredIso = new Date(occurredMs).toISOString();

      await withTransaction(async (client) => {
        const inserted = await client.query(
          `INSERT INTO webhook_events (id, event_type, remote_id, status, occurred_at, payload)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [id, event.eventType, event.aggregateId, status, occurredIso, JSON.stringify(event)]
        );

        if (inserted.rows.length > 0) {
          await client.query(
            `UPDATE orders
             SET status = $1, updated_at = $2
             WHERE remote_id = $3 AND (updated_at IS NULL OR updated_at <= $2)`,
            [status, occurredIso, event.aggregateId]
          );
        }
      });

      return res.json({ received: true });
    } catch (err) {
      console.error('Webhook processing error:', err);
      return fail(res, 500, 'Storage failure');
    }
  }
);

app.use(express.json({ limit: '64kb' }));

app.get('/api/health', async (_req, res) => {
  try {
    await query('SELECT 1');
    return res.json({ ok: true, database: 'connected' });
  } catch (err) {
    return res.status(503).json({ ok: false, message: err.message });
  }
});

app.get('/api/products', async (_req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT id, name, category, price, weight, image FROM products WHERE active = TRUE ORDER BY created_at ASC, id ASC'
    );
    return res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        category: r.category,
        price: Number(r.price),
        weight: Number(r.weight),
        image: r.image,
      }))
    );
  } catch (err) {
    return next(err);
  }
});

let loginAttempts = 0;
let loginWindow = Date.now();

app.post('/api/admin/login', async (req, res, next) => {
  try {
    if (Date.now() - loginWindow > 60000) {
      loginAttempts = 0;
      loginWindow = Date.now();
    }
    if (++loginAttempts > 15) {
      return fail(res, 429, 'Try again in one minute');
    }
    if (
      !process.env.ADMIN_PASSWORD ||
      !timingSafeEqual(req.body?.password, process.env.ADMIN_PASSWORD)
    ) {
      return fail(res, 401, 'Invalid admin password');
    }

    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256Hex(token);

    await withTransaction(async (client) => {
      await client.query('DELETE FROM admin_sessions WHERE expires_at <= NOW()');
      await client.query(
        `INSERT INTO admin_sessions (token_hash, expires_at)
         VALUES ($1, NOW() + INTERVAL '1 hour')`,
        [tokenHash]
      );
    });

    return res.json({ token });
  } catch (err) {
    return next(err);
  }
});

app.get('/api/admin/settings', adminAuth, async (req, res, next) => {
  try {
    const [baseUrl, apiKey, webhookSecret] = await Promise.all([
      getSetting('ZENTRO_BASE_URL'),
      getSetting('ZENTRO_API_KEY'),
      getSetting('ZENTRO_WEBHOOK_SECRET'),
    ]);
    return res.json({
      baseUrl,
      hasKey: Boolean(apiKey),
      hasSecret: Boolean(webhookSecret),
      webhookUrl: `${resolvePublicUrl(req).replace(/\/$/, '')}/api/webhooks/swiftdrop`,
    });
  } catch (err) {
    return next(err);
  }
});

app.post('/api/admin/settings', adminAuth, async (req, res, next) => {
  try {
    const { baseUrl, key, secret } = req.body || {};
    try {
      const u = new URL(baseUrl);
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) {
        throw new Error('Invalid URL');
      }
      if (u.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(u.hostname)) {
        throw new Error('Local HTTP only');
      }
    } catch {
      return fail(res, 400, 'Use HTTPS gateway or local HTTP gateway');
    }

    if (key && !/^zn_live_/.test(key)) {
      return fail(res, 400, 'Invalid API key prefix');
    }
    if (secret && !/^whsec_/.test(secret)) {
      return fail(res, 400, 'Invalid signing secret prefix');
    }

    await withTransaction(async (client) => {
      await setSetting(client, 'ZENTRO_BASE_URL', baseUrl);
      if (key) await setSetting(client, 'ZENTRO_API_KEY', key);
      if (secret) await setSetting(client, 'ZENTRO_WEBHOOK_SECRET', secret);
    });

    return res.json({ message: 'Saved on server' });
  } catch (err) {
    return next(err);
  }
});

app.get('/api/admin/test', adminAuth, async (_req, res) => {
  try {
    const r = await remote('GET');
    return res.status(r.code).json({
      message:
        r.code === 200
          ? 'SwiftDrop connection successful'
          : `SwiftDrop returned HTTP ${r.code}`,
      details: r.code === 200 ? undefined : r.data,
    });
  } catch (err) {
    return fail(res, 502, err.message);
  }
});

app.get('/api/admin/events', adminAuth, async (_req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT id, remote_id, status, occurred_at FROM webhook_events ORDER BY occurred_at DESC LIMIT 100'
    );
    return res.json(
      rows.map((r) => ({
        id: r.id,
        remote_id: r.remote_id,
        status: r.status,
        occurred:
          r.occurred_at instanceof Date ? r.occurred_at.toISOString() : String(r.occurred_at),
      }))
    );
  } catch (err) {
    return next(err);
  }
});

app.get('/api/admin/orders', adminAuth, async (_req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT ref, remote_id, tracking, status, total, fee FROM orders ORDER BY id DESC LIMIT 100'
    );
    return res.json(
      rows.map((r) => ({
        ref: r.ref,
        remote_id: r.remote_id,
        tracking: r.tracking,
        status: r.status,
        total: Number(r.total),
        fee: r.fee == null ? null : Number(r.fee),
      }))
    );
  } catch (err) {
    return next(err);
  }
});

app.post('/api/orders', async (req, res, next) => {
  try {
    const { ref, token, items, name, phone, address, city, destinationType, isExpress } =
      req.body || {};

    if (
      !/^[a-zA-Z0-9-]{1,100}$/.test(ref || '') ||
      !/^[-a-f0-9]{36}$/.test(token || '') ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 100 ||
      !/^(\+94|0)\d{9}$/.test(phone || '') ||
      typeof address !== 'string' ||
      address.length < 8 ||
      address.length > 255 ||
      typeof city !== 'string' ||
      !city.trim() ||
      city.length > 100 ||
      !['SAME_CITY', 'OTHER_DISTRICT'].includes(destinationType) ||
      !Array.isArray(items) ||
      !items.length
    ) {
      return fail(res, 400, 'Invalid checkout details');
    }

    const { rows: catalogRows } = await query(
      'SELECT id, name, price, weight FROM products WHERE active = TRUE'
    );
    const catalogMap = new Map(catalogRows.map((p) => [p.id, p]));

    let total = 0;
    let weight = 0;
    const normalizedItems = [];

    for (const item of items) {
      const product = catalogMap.get(item.id);
      if (!product || !Number.isInteger(item.qty) || item.qty < 1 || item.qty > 10) {
        return fail(res, 400, 'Invalid cart');
      }
      const unitPrice = Number(product.price);
      const unitWeight = Number(product.weight);
      const lineTotal = unitPrice * item.qty;
      total += lineTotal;
      weight += unitWeight * item.qty;
      normalizedItems.push({
        productId: product.id,
        productName: product.name,
        unitPrice,
        unitWeight,
        quantity: item.qty,
        lineTotal,
      });
    }

    if (weight > 20) {
      return fail(res, 400, 'Parcel exceeds 20 kg');
    }

    const weightKg = Number(weight.toFixed(2));
    const body = {
      externalOrderRef: ref,
      sender: {
        name: process.env.SENDER_NAME || 'TechMart',
        phone: process.env.SENDER_PHONE,
        address: process.env.SENDER_ADDRESS,
        city: process.env.SENDER_CITY,
      },
      recipient: { name, phone, address, city },
      parcel: {
        weightKg,
        category: 'Electronics',
        size: weight > 3 ? 'LARGE' : 'MEDIUM',
        description: 'TechMart electronics order',
      },
      destinationType,
      isExpress: Boolean(isExpress),
    };
    const serialized = JSON.stringify(body);

    const existing = await withTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT * FROM orders WHERE ref = $1 FOR UPDATE',
        [ref]
      );
      if (rows.length > 0) {
        const row = rows[0];
        if (
          !timingSafeEqual(row.token, token) ||
          row.body !== serialized ||
          Number(row.total) !== total
        ) {
          return { conflict: true };
        }
        if (row.remote_id) {
          return { completed: row };
        }
        return { existingPending: row };
      }

      const inserted = await client.query(
        `INSERT INTO orders (
           ref, token, body,
           recipient_name, recipient_phone, recipient_address, recipient_city,
           destination_type, is_express, total, weight_kg, status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'PENDING')
         RETURNING id`,
        [
          ref,
          token,
          serialized,
          name,
          phone,
          address,
          city,
          destinationType,
          Boolean(isExpress),
          total,
          weightKg,
        ]
      );
      const orderId = inserted.rows[0].id;

      for (const line of normalizedItems) {
        await client.query(
          `INSERT INTO order_items (
             order_id, product_id, product_name, unit_price, unit_weight, quantity, line_total
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (order_id, product_id) DO NOTHING`,
          [
            orderId,
            line.productId,
            line.productName,
            line.unitPrice,
            line.unitWeight,
            line.quantity,
            line.lineTotal,
          ]
        );
      }

      return { created: true };
    });

    if (existing.conflict) {
      return fail(res, 409, 'Order reference conflict');
    }
    if (existing.completed) {
      return res.json(publicOrder(existing.completed));
    }

    try {
      const r = await remote('POST', body);
      if (![200, 201].includes(r.code)) {
        return res.status(r.code).json({
          message: `SwiftDrop rejected order (${r.code})`,
          details: r.data,
        });
      }

      const d = r.data;
      if (!d.id || !d.trackingRef) {
        return fail(res, 502, 'Unexpected SwiftDrop response; retry same order');
      }

      const updatedOrder = await withTransaction(async (client) => {
        await client.query(
          `UPDATE orders
           SET remote_id = $1, tracking = $2, status = $3, fee = $4, days = $5
           WHERE ref = $6`,
          [
            d.id,
            d.trackingRef,
            d.status || 'CREATED',
            d.fee ?? null,
            d.estimatedDays ?? null,
            ref,
          ]
        );

        const earlyEvents = await client.query(
          `SELECT status, occurred_at
           FROM webhook_events
           WHERE remote_id = $1
           ORDER BY occurred_at DESC
           LIMIT 1`,
          [d.id]
        );

        if (earlyEvents.rows.length > 0) {
          await client.query(
            'UPDATE orders SET status = $1, updated_at = $2 WHERE ref = $3',
            [earlyEvents.rows[0].status, earlyEvents.rows[0].occurred_at, ref]
          );
        }

        const finalResult = await client.query('SELECT * FROM orders WHERE ref = $1', [ref]);
        return finalResult.rows[0];
      });

      return res.status(r.code).json(publicOrder(updatedOrder));
    } catch (err) {
      return fail(res, 502, err.message);
    }
  } catch (err) {
    return next(err);
  }
});

app.get('/api/orders/:ref', async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE ref = $1', [req.params.ref]);
    if (rows.length === 0 || !timingSafeEqual(rows[0].token, req.get('X-Order-Token'))) {
      return fail(res, 404, 'Order not found');
    }
    return res.json(publicOrder(rows[0]));
  } catch (err) {
    return next(err);
  }
});

app.use('/api', (_req, res) => fail(res, 404, 'Unknown API route'));

app.use((err, _req, res, _next) => {
  console.error(err);
  const status = err.status && Number.isInteger(err.status) ? err.status : 500;
  const message = status < 500 ? err.message : 'Internal server error';
  return fail(res, status, message);
});

export default app;
