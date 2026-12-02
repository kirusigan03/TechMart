import express from 'express';
import crypto from 'node:crypto';
import { query, withTransaction } from './db.js';
import { decryptSecret, encryptSecret, sha256Hex, timingSafeEqual } from './crypto.js';
import {
  createSwiftDropClient,
  extractOrderPayload,
  extractOrdersArray,
  formatGatewayError,
  isBlockedHostname,
  isPrivateOrLoopbackIp,
  shouldAdvanceStatus,
  validateGatewayUrl,
} from './swiftdrop.js';

export { validateGatewayUrl };

const ENCRYPTED_KEYS = new Set(['ZENTRO_API_KEY', 'ZENTRO_WEBHOOK_SECRET']);
const ENV_SETTING_ALIASES = {
  ZENTRO_BASE_URL: ['SWIFTDROP_API_BASE_URL', 'ZENTRO_BASE_URL'],
  ZENTRO_API_KEY: ['SWIFTDROP_API_KEY', 'ZENTRO_API_KEY'],
  ZENTRO_WEBHOOK_SECRET: ['SWIFTDROP_WEBHOOK_SECRET', 'ZENTRO_WEBHOOK_SECRET'],
};
const VALID_WEBHOOK_EVENTS = new Set([
  'parcel.created',
  'parcel.status.updated',
  'webhook.test',
]);
const VALID_PARCEL_CATEGORIES = new Set([
  'Electronics',
  'Accessories',
  'Documents',
  'Fragile',
  'Apparel',
  'Other',
]);

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const fail = (res, status, message, extra = {}) =>
  res.status(status).json({ message, ...extra });

function getEnvSettingFallback(key) {
  const aliases = ENV_SETTING_ALIASES[key] || [key];
  for (const name of aliases) {
    if (process.env[name]) return process.env[name];
  }
  return '';
}

const NON_EMPTY_FALLBACK_KEYS = new Set([
  'ZENTRO_BASE_URL',
  'ZENTRO_API_KEY',
  'ZENTRO_WEBHOOK_SECRET',
  'SENDER_NAME',
  'SENDER_PHONE',
  'SENDER_ADDRESS',
  'SENDER_CITY',
]);

async function getSetting(key, client = null) {
  const runner = client ? client.query.bind(client) : query;
  const { rows } = await runner(
    'SELECT value, is_encrypted FROM merchant_settings WHERE key = $1',
    [key]
  );
  if (rows.length > 0) {
    const row = rows[0];
    const val = row.is_encrypted ? decryptSecret(row.value) : row.value;
    if (val || !NON_EMPTY_FALLBACK_KEYS.has(key)) {
      return val;
    }
  }
  return getEnvSettingFallback(key);
}

const swiftdrop = createSwiftDropClient({
  getConfig: async () => ({
    baseUrl: await getSetting('ZENTRO_BASE_URL'),
    apiKey: await getSetting('ZENTRO_API_KEY'),
  }),
});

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

async function upsertSetting(key, value) {
  await withTransaction((client) => setSetting(client, key, value));
}

function resolveTrustedProductionOrigin() {
  const candidates = [
    process.env.PUBLIC_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : '',
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : '',
  ].filter(Boolean);

  for (const raw of candidates) {
    try {
      const u = new URL(raw.trim());
      if (u.protocol === 'https:' && !isBlockedHostname(u.hostname)) {
        return { origin: u.origin, validProduction: true, error: null };
      }
      return {
        origin: null,
        validProduction: false,
        error: 'Production webhook URL must be a public HTTPS URL (localhost and private IPs are rejected)',
      };
    } catch {
      return {
        origin: null,
        validProduction: false,
        error: 'Configured PUBLIC_URL is not a valid URL',
      };
    }
  }

  if (process.env.NODE_ENV !== 'production' && !process.env.VERCEL) {
    const port = Number(process.env.PORT || 3000);
    return {
      origin: `http://localhost:${port}`,
      validProduction: false,
      error: 'Local development URL only; deploy to Vercel or set HTTPS PUBLIC_URL for live Zentro webhooks',
    };
  }

  return {
    origin: null,
    validProduction: false,
    error: 'PUBLIC_URL or Vercel production URL is not configured',
  };
}

function isTrustedLiveWebhookRequest(req) {
  const originInfo = resolveTrustedProductionOrigin();
  if (!originInfo.validProduction) return false;
  if (req.get('X-TechMart-Simulated')) return false;
  const ip = (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  if (!ip || isPrivateOrLoopbackIp(ip)) return false;
  return true;
}

function toIso(val) {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

function deriveOrderStatus(deliveryStatus, remoteId, existingOrderStatus) {
  if (deliveryStatus === 'DELIVERED') return 'FULFILLED';
  if (deliveryStatus === 'FAILED') return 'DELIVERY_FAILED';
  if (remoteId) return 'CONFIRMED';
  return existingOrderStatus || 'PLACED';
}

function derivePaymentStatus(deliveryStatus, existingPaymentStatus) {
  if (deliveryStatus === 'DELIVERED') return 'PAID';
  return existingPaymentStatus || 'COD_PENDING';
}

function publicOrder(row) {
  const deliveryStatus = row.delivery_status ?? (row.remote_id ? row.status : null);
  const deliveryBookingState =
    row.delivery_booking_state || (row.remote_id ? 'BOOKED' : 'PENDING');
  return {
    ref: row.ref,
    tracking: row.tracking,
    status: row.status,
    orderStatus: deriveOrderStatus(deliveryStatus, row.remote_id, row.order_status),
    paymentStatus: derivePaymentStatus(deliveryStatus, row.payment_status),
    deliveryProvider: row.delivery_provider || 'SwiftDrop',
    deliveryBookingState,
    deliveryStatus,
    deliveryError: row.delivery_error || null,
    total: Number(row.total),
    fee: row.fee == null ? null : Number(row.fee),
    currency: row.currency || 'LKR',
    days: row.days == null ? null : Number(row.days),
    notes: row.notes || '',
    lastSyncedAt: toIso(row.last_synced_at),
    lastWebhookAt: toIso(row.last_webhook_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function getCustomerSessionSigningKey() {
  const raw =
    process.env.SETTINGS_ENCRYPTION_KEY ||
    process.env.ADMIN_PASSWORD ||
    'techmart-dev-session-key-change-me';
  return crypto.createHash('sha256').update(`customer-session:${raw}`, 'utf8').digest();
}

function parseCookies(req) {
  const header = req.get('cookie') || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function verifySignedCustomerSessionId(raw) {
  if (typeof raw !== 'string' || !raw.includes('.')) return null;
  const dot = raw.lastIndexOf('.');
  const sid = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!/^[a-f0-9-]{16,64}$/i.test(sid) || !/^[a-f0-9]{64}$/i.test(sig)) {
    return null;
  }
  const expected = crypto
    .createHmac('sha256', getCustomerSessionSigningKey())
    .update(sid)
    .digest('hex');
  return timingSafeEqual(sig, expected) ? sid : null;
}

function setCustomerSessionCookie(res, sid) {
  const sig = crypto
    .createHmac('sha256', getCustomerSessionSigningKey())
    .update(sid)
    .digest('hex');
  const value = encodeURIComponent(`${sid}.${sig}`);
  const isSecure = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');
  const parts = [
    `tm_customer_session=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=2592000',
  ];
  if (isSecure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

async function ensureCustomerSession(req, res) {
  const cookies = parseCookies(req);
  let sid = verifySignedCustomerSessionId(cookies.tm_customer_session);
  if (sid) {
    await query(
      `INSERT INTO customer_sessions (id, last_seen_at)
       VALUES ($1, NOW())
       ON CONFLICT (id) DO UPDATE SET last_seen_at = NOW()`,
      [sid]
    );
    return sid;
  }
  sid = crypto.randomUUID();
  await query('INSERT INTO customer_sessions (id) VALUES ($1)', [sid]);
  setCustomerSessionCookie(res, sid);
  return sid;
}

async function linkOrderToCustomerSession(sid, orderId) {
  await query(
    `INSERT INTO customer_session_orders (session_id, order_id)
     VALUES ($1, $2)
     ON CONFLICT (session_id, order_id) DO NOTHING`,
    [sid, orderId]
  );
}

async function isOrderOwnedByCustomer(req, orderRow) {
  const headerToken = req.get('X-Order-Token');
  if (headerToken !== undefined) {
    return timingSafeEqual(orderRow.token, headerToken);
  }
  const cookies = parseCookies(req);
  const sid = verifySignedCustomerSessionId(cookies.tm_customer_session);
  if (!sid) return false;
  const { rows } = await query(
    'SELECT 1 FROM customer_session_orders WHERE session_id = $1 AND order_id = $2',
    [sid, orderRow.id]
  );
  return rows.length > 0;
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

async function recordStatusHistory(
  client,
  { orderId, status, source, eventId = null, actorRole = null, failureReason = null, occurredAt }
) {
  if (eventId) {
    await client.query(
      `INSERT INTO delivery_status_history (
         order_id, status, source, event_id, actor_role, failure_reason, occurred_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (order_id, event_id) DO NOTHING`,
      [orderId, status, source, eventId, actorRole, failureReason, occurredAt]
    );
    return;
  }

  await client.query(
    `INSERT INTO delivery_status_history (
       order_id, status, source, event_id, actor_role, failure_reason, occurred_at
     )
     VALUES ($1, $2, $3, NULL, $4, $5, $6)`,
    [orderId, status, source, actorRole, failureReason, occurredAt]
  );
}

async function applyEventToOrder(client, orderRow, evt) {
  const currentDeliveryStatus =
    orderRow.delivery_status ?? (orderRow.remote_id ? orderRow.status : null);
  const currentUpdated = orderRow.last_webhook_at || orderRow.updated_at;
  const shouldUpdate = shouldAdvanceStatus(
    currentDeliveryStatus,
    evt.status,
    currentUpdated,
    evt.occurredAt
  );

  await recordStatusHistory(client, {
    orderId: orderRow.id,
    status: evt.status,
    source: 'WEBHOOK',
    eventId: evt.id,
    actorRole: evt.actorRole || null,
    failureReason: evt.failureReason || null,
    occurredAt: evt.occurredAt,
  });

  if (shouldUpdate) {
    const nextOrderStatus = deriveOrderStatus(
      evt.status,
      orderRow.remote_id || evt.remoteId,
      orderRow.order_status
    );
    const nextPaymentStatus = derivePaymentStatus(evt.status, orderRow.payment_status);

    const nextFailureError =
      evt.status === 'FAILED' ? evt.failureReason || orderRow.delivery_error || null : null;

    await client.query(
      `UPDATE orders
       SET status = $1,
           delivery_status = $1,
           delivery_booking_state = 'BOOKED',
           delivery_error = $2,
           remote_id = COALESCE(remote_id, $3),
           tracking = COALESCE(tracking, $4),
           order_status = $5,
           payment_status = $6,
           last_webhook_at = $7,
           updated_at = $7
       WHERE id = $8`,
      [
        evt.status,
        nextFailureError,
        evt.remoteId,
        evt.trackingRef || null,
        nextOrderStatus,
        nextPaymentStatus,
        evt.occurredAt,
        orderRow.id,
      ]
    );

    orderRow.status = evt.status;
    orderRow.delivery_status = evt.status;
    orderRow.delivery_booking_state = 'BOOKED';
    orderRow.delivery_error = nextFailureError;
    orderRow.remote_id = orderRow.remote_id || evt.remoteId;
    orderRow.tracking = orderRow.tracking || evt.trackingRef || null;
    orderRow.order_status = nextOrderStatus;
    orderRow.payment_status = nextPaymentStatus;
    orderRow.last_webhook_at = evt.occurredAt;
    orderRow.updated_at = evt.occurredAt;
  }
}

async function applyPendingWebhookEvents(client, orderRow) {
  if (!orderRow.remote_id && !orderRow.tracking) return;
  const { rows: pendingEvents } = await client.query(
    `SELECT id, remote_id, tracking_ref, status, occurred_at, payload
     FROM webhook_events
     WHERE applied = FALSE
       AND is_test = FALSE
       AND (
         remote_id = $1
         OR ($2::text IS NOT NULL AND tracking_ref = $2)
       )
     ORDER BY occurred_at ASC, received_at ASC`,
    [orderRow.remote_id, orderRow.tracking]
  );

  for (const row of pendingEvents) {
    const payload = row.payload || {};
    await applyEventToOrder(client, orderRow, {
      id: row.id,
      remoteId: row.remote_id,
      trackingRef: row.tracking_ref || payload.payload?.trackingRef || null,
      status: row.status,
      occurredAt: toIso(row.occurred_at),
      actorRole: payload.payload?.actorRole || null,
      failureReason: payload.payload?.failureReason || null,
    });
    await client.query(
      'UPDATE webhook_events SET applied = TRUE, order_ref = $1 WHERE id = $2',
      [orderRow.ref, row.id]
    );
  }
}

// Raw-body webhook route MUST stay mounted before express.json()
app.post(
  '/api/webhooks/swiftdrop',
  express.raw({ type: ['application/json', 'application/*+json'], limit: '128kb' }),
  async (req, res) => {
    try {
      const ts = req.get('X-SwiftDrop-Timestamp');
      const sig = req.get('X-SwiftDrop-Signature');
      const id = req.get('X-SwiftDrop-Event-Id');
      const headerType = req.get('X-SwiftDrop-Event-Type');
      const secret = await getSetting('ZENTRO_WEBHOOK_SECRET');

      if (!secret || !Buffer.isBuffer(req.body) || !/^\d{1,12}$/.test(ts || '') || !id) {
        if (secret) {
          await upsertSetting('ZENTRO_WEBHOOK_STATUS', 'failed').catch(() => {});
          await upsertSetting(
            'ZENTRO_WEBHOOK_ERROR',
            'Invalid webhook headers or non-raw payload'
          ).catch(() => {});
        }
        return fail(res, 400, 'Invalid webhook configuration or headers');
      }

      if (!/^sha256=[0-9a-f]{64}$/.test(sig || '')) {
        await upsertSetting('ZENTRO_WEBHOOK_STATUS', 'failed').catch(() => {});
        await upsertSetting('ZENTRO_WEBHOOK_ERROR', 'Malformed webhook signature header').catch(
          () => {}
        );
        return fail(res, 400, 'Malformed webhook signature');
      }

      const expected =
        'sha256=' +
        crypto.createHmac('sha256', secret).update(`${ts}.`).update(req.body).digest('hex');
      const age = Date.now() / 1000 - Number(ts);
      if (!timingSafeEqual(sig, expected) || Math.abs(age) > 300) {
        await upsertSetting('ZENTRO_WEBHOOK_STATUS', 'failed').catch(() => {});
        await upsertSetting(
          'ZENTRO_WEBHOOK_ERROR',
          !timingSafeEqual(sig, expected)
            ? 'Invalid webhook HMAC signature'
            : 'Expired or future webhook timestamp'
        ).catch(() => {});
        return fail(res, 401, 'Invalid signature or timestamp');
      }

      let event;
      try {
        event = JSON.parse(req.body.toString('utf8'));
      } catch {
        return fail(res, 400, 'Invalid JSON');
      }

      const isTestEvent =
        event.eventType === 'webhook.test' || event.payload?.test === true;
      const status =
        event.payload?.status ||
        (event.eventType === 'parcel.created'
          ? 'CREATED'
          : isTestEvent
          ? 'TEST'
          : null);
      const occurredMs = Date.parse(event.payload?.occurredAt || event.occurredAt);
      if (
        event.eventId !== id ||
        event.eventType !== headerType ||
        !VALID_WEBHOOK_EVENTS.has(event.eventType) ||
        (!isTestEvent && (!event.aggregateId || !status)) ||
        !Number.isFinite(occurredMs)
      ) {
        return fail(res, 400, 'Invalid event');
      }

      const occurredIso = new Date(occurredMs).toISOString();
      const trackingRef = event.payload?.trackingRef || null;
      const aggregateId = event.aggregateId || 'test-event';
      const liveVerified = isTrustedLiveWebhookRequest(req);

      let duplicate = false;
      let matchedOrderRef = null;

      await withTransaction(async (client) => {
        const inserted = await client.query(
          `INSERT INTO webhook_events (
             id, event_type, remote_id, tracking_ref, status, occurred_at, payload, applied, is_test
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [
            id,
            event.eventType,
            aggregateId,
            trackingRef,
            status || 'TEST',
            occurredIso,
            JSON.stringify(event),
            isTestEvent,
            isTestEvent,
          ]
        );

        if (inserted.rows.length === 0) {
          duplicate = true;
        } else if (!isTestEvent) {
          const externalRef = event.payload?.externalOrderRef || null;
          const { rows: orderRows } = await client.query(
            `SELECT *
             FROM orders
             WHERE remote_id = $1
                OR ($2::text IS NOT NULL AND tracking = $2)
                OR ($3::text IS NOT NULL AND ref = $3)
             LIMIT 1
             FOR UPDATE`,
            [aggregateId, trackingRef, externalRef]
          );

          if (orderRows.length > 0) {
            const orderRow = orderRows[0];
            matchedOrderRef = orderRow.ref;
            await applyEventToOrder(client, orderRow, {
              id,
              remoteId: aggregateId,
              trackingRef,
              status,
              occurredAt: occurredIso,
              actorRole: event.payload?.actorRole || null,
              failureReason: event.payload?.failureReason || null,
            });
            await client.query(
              'UPDATE webhook_events SET applied = TRUE, order_ref = $1 WHERE id = $2',
              [orderRow.ref, id]
            );
          }
        }

        await setSetting(client, 'ZENTRO_WEBHOOK_LAST_EVENT_AT', new Date().toISOString());
        await setSetting(client, 'ZENTRO_WEBHOOK_ERROR', '');
        if (liveVerified) {
          await setSetting(client, 'ZENTRO_WEBHOOK_STATUS', 'verified');
        }
      });

      return res.json({
        received: true,
        duplicate,
        test: isTestEvent,
        matchedOrderRef,
        liveVerified,
      });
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
      `SELECT id, name, category, description, price, weight, stock, parcel_category, image
       FROM products
       WHERE active = TRUE
       ORDER BY created_at ASC, id ASC`
    );
    return res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        category: r.category,
        description: r.description || '',
        price: Number(r.price),
        weight: Number(r.weight),
        stock: Number(r.stock ?? 0),
        parcelCategory: r.parcel_category || 'Electronics',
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

app.post('/api/admin/logout', adminAuth, async (req, res, next) => {
  try {
    const token = req.get('authorization')?.replace(/^Bearer /, '') || '';
    await query('DELETE FROM admin_sessions WHERE token_hash = $1', [sha256Hex(token)]);
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});

async function buildAdminSettingsPayload() {
  const [
    baseUrl,
    apiKey,
    webhookSecret,
    connStatus,
    lastVerifiedAt,
    lastConnErr,
    storedHookStatus,
    lastWebhookAt,
    lastWebhookErr,
    senderName,
    senderPhone,
    senderAddress,
    senderCity,
  ] = await Promise.all([
    getSetting('ZENTRO_BASE_URL'),
    getSetting('ZENTRO_API_KEY'),
    getSetting('ZENTRO_WEBHOOK_SECRET'),
    getSetting('ZENTRO_CONNECTION_STATUS'),
    getSetting('ZENTRO_LAST_VERIFIED_AT'),
    getSetting('ZENTRO_LAST_ERROR'),
    getSetting('ZENTRO_WEBHOOK_STATUS'),
    getSetting('ZENTRO_WEBHOOK_LAST_EVENT_AT'),
    getSetting('ZENTRO_WEBHOOK_ERROR'),
    getSetting('SENDER_NAME'),
    getSetting('SENDER_PHONE'),
    getSetting('SENDER_ADDRESS'),
    getSetting('SENDER_CITY'),
  ]);

  const originInfo = resolveTrustedProductionOrigin();
  const webhookUrl = originInfo.origin
    ? `${originInfo.origin}/api/webhooks/swiftdrop`
    : '';

  let webhookStatus = 'Not configured';
  if (webhookSecret) {
    if (storedHookStatus === 'failed') {
      webhookStatus = 'Failed';
    } else if (storedHookStatus === 'verified' && originInfo.validProduction) {
      webhookStatus = 'Verified';
    } else if (originInfo.validProduction) {
      webhookStatus = 'Waiting for first event';
    } else {
      webhookStatus = 'Configured';
    }
  }

  return {
    baseUrl,
    hasKey: Boolean(apiKey),
    hasSecret: Boolean(webhookSecret),
    webhookUrl,
    webhookUrlValid: originInfo.validProduction,
    webhookUrlNote: originInfo.error,
    connectionStatus: connStatus || 'unverified',
    lastVerifiedAt: lastVerifiedAt || null,
    lastConnectionError: lastConnErr || null,
    webhookStatus,
    lastWebhookAt: lastWebhookAt || null,
    lastWebhookError: lastWebhookErr || null,
    senderName: senderName || 'TechMart',
    senderPhone: senderPhone || '0771234567',
    senderAddress: senderAddress || '123 Example Road, Colombo',
    senderCity: senderCity || 'Colombo',
  };
}

app.get('/api/admin/settings', adminAuth, async (_req, res, next) => {
  try {
    return res.json(await buildAdminSettingsPayload());
  } catch (err) {
    return next(err);
  }
});

app.post('/api/admin/settings', adminAuth, async (req, res, next) => {
  try {
    const {
      baseUrl,
      key,
      secret,
      senderName,
      senderPhone,
      senderAddress,
      senderCity,
    } = req.body || {};

    let validatedBase;
    try {
      validatedBase = await validateGatewayUrl(baseUrl);
    } catch (err) {
      return fail(res, 400, err.message);
    }

    if (key && !/^zn_live_/.test(key)) {
      return fail(res, 400, 'Invalid API key prefix (expected zn_live_)');
    }
    if (secret && !/^whsec_/.test(secret)) {
      return fail(res, 400, 'Invalid signing secret prefix (expected whsec_)');
    }

    const cleanSenderName = typeof senderName === 'string' ? senderName.trim() : undefined;
    const cleanSenderPhone =
      typeof senderPhone === 'string' ? senderPhone.replace(/[\s-]/g, '').trim() : undefined;
    const cleanSenderAddress = typeof senderAddress === 'string' ? senderAddress.trim() : undefined;
    const cleanSenderCity = typeof senderCity === 'string' ? senderCity.trim() : undefined;

    if (cleanSenderPhone !== undefined && cleanSenderPhone && !/^(\+94|0)\d{9}$/.test(cleanSenderPhone)) {
      return fail(res, 400, 'Invalid sender phone number (expected Sri Lanka 07XXXXXXXX or +947XXXXXXXX)');
    }

    const previousBase = await getSetting('ZENTRO_BASE_URL');

    await withTransaction(async (client) => {
      await setSetting(client, 'ZENTRO_BASE_URL', validatedBase);
      if (key) await setSetting(client, 'ZENTRO_API_KEY', key);
      if (secret) {
        await setSetting(client, 'ZENTRO_WEBHOOK_SECRET', secret);
        await setSetting(client, 'ZENTRO_WEBHOOK_STATUS', 'waiting');
        await setSetting(client, 'ZENTRO_WEBHOOK_ERROR', '');
      }
      if (cleanSenderName) await setSetting(client, 'SENDER_NAME', cleanSenderName);
      if (cleanSenderPhone) await setSetting(client, 'SENDER_PHONE', cleanSenderPhone);
      if (cleanSenderAddress) await setSetting(client, 'SENDER_ADDRESS', cleanSenderAddress);
      if (cleanSenderCity) await setSetting(client, 'SENDER_CITY', cleanSenderCity);

      if (validatedBase !== previousBase || key) {
        await setSetting(client, 'ZENTRO_CONNECTION_STATUS', 'unverified');
        await setSetting(client, 'ZENTRO_LAST_VERIFIED_AT', '');
        await setSetting(client, 'ZENTRO_LAST_ERROR', '');
      }
    });

    return res.json({
      message:
        'Settings saved. Verification status reset — click Test connection to verify the Merchant API.',
      settings: await buildAdminSettingsPayload(),
    });
  } catch (err) {
    return next(err);
  }
});

async function executeConnectionTest(overrides = null) {
  const persistStatus = !overrides;
  try {
    const r = await swiftdrop.listOrders(1, overrides);
    if (r.code !== 200) {
      const msg = formatGatewayError(r.code, r.data);
      if (persistStatus) {
        await withTransaction(async (client) => {
          await setSetting(client, 'ZENTRO_CONNECTION_STATUS', 'failed');
          await setSetting(client, 'ZENTRO_LAST_VERIFIED_AT', '');
          await setSetting(client, 'ZENTRO_LAST_ERROR', msg);
        });
      }
      return {
        httpStatus: r.code >= 400 && r.code <= 599 ? r.code : 502,
        body: { verified: false, message: msg, details: r.data },
      };
    }

    const ordersList = extractOrdersArray(r.data);
    if (!ordersList) {
      const msg =
        'Unexpected JSON structure from gateway: expected a JSON orders array at GET /api/v1/merchant/orders?limit=1';
      if (persistStatus) {
        await withTransaction(async (client) => {
          await setSetting(client, 'ZENTRO_CONNECTION_STATUS', 'failed');
          await setSetting(client, 'ZENTRO_LAST_VERIFIED_AT', '');
          await setSetting(client, 'ZENTRO_LAST_ERROR', msg);
        });
      }
      return {
        httpStatus: 502,
        body: { verified: false, message: msg, details: r.data },
      };
    }

    const verifiedAt = new Date().toISOString();
    if (persistStatus) {
      await withTransaction(async (client) => {
        await setSetting(client, 'ZENTRO_CONNECTION_STATUS', 'verified');
        await setSetting(client, 'ZENTRO_LAST_VERIFIED_AT', verifiedAt);
        await setSetting(client, 'ZENTRO_LAST_ERROR', '');
      });
    }

    return {
      httpStatus: 200,
      body: {
        verified: true,
        message: 'SwiftDrop Merchant API verified successfully',
        verifiedAt,
        sampleCount: ordersList.length,
      },
    };
  } catch (err) {
    if (persistStatus) {
      await withTransaction(async (client) => {
        await setSetting(client, 'ZENTRO_CONNECTION_STATUS', 'failed');
        await setSetting(client, 'ZENTRO_LAST_VERIFIED_AT', '');
        await setSetting(client, 'ZENTRO_LAST_ERROR', err.message);
      }).catch(() => {});
    }
    return {
      httpStatus: err.status || 502,
      body: { verified: false, message: err.message, details: err.details },
    };
  }
}

app.get('/api/admin/test', adminAuth, async (_req, res) => {
  const result = await executeConnectionTest(null);
  return res.status(result.httpStatus).json(result.body);
});

app.post('/api/admin/test', adminAuth, async (req, res) => {
  const { baseUrl, key } = req.body || {};
  const overrides =
    baseUrl !== undefined || key !== undefined
      ? {
        baseUrl: baseUrl ?? (await getSetting('ZENTRO_BASE_URL')),
        key: key ?? (await getSetting('ZENTRO_API_KEY')),
      }
      : null;
  const result = await executeConnectionTest(overrides);
  return res.status(result.httpStatus).json(result.body);
});

app.get('/api/admin/events', adminAuth, async (_req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT id, event_type, remote_id, tracking_ref, order_ref, status, applied, is_test, occurred_at, received_at
       FROM webhook_events
       ORDER BY occurred_at DESC
       LIMIT 100`
    );
    return res.json(
      rows.map((r) => ({
        id: r.id,
        eventType: r.event_type,
        remote_id: r.remote_id,
        trackingRef: r.tracking_ref || null,
        orderRef: r.order_ref || null,
        status: r.status,
        applied: Boolean(r.applied),
        isTest: Boolean(r.is_test),
        occurred: toIso(r.occurred_at),
        received: toIso(r.received_at),
      }))
    );
  } catch (err) {
    return next(err);
  }
});

app.get('/api/admin/stats', adminAuth, async (_req, res, next) => {
  try {
    const { rows } = await query(`
      SELECT
        COUNT(*)::int AS total_orders,
        COUNT(*) FILTER (WHERE delivery_booking_state = 'BOOKED')::int AS booked_count,
        COUNT(*) FILTER (WHERE delivery_booking_state = 'PENDING')::int AS pending_booking_count,
        COUNT(*) FILTER (WHERE delivery_booking_state = 'FAILED')::int AS failed_booking_count,
        COUNT(*) FILTER (WHERE delivery_status IN ('CREATED', 'PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY'))::int AS active_deliveries_count,
        COUNT(*) FILTER (WHERE delivery_status = 'DELIVERED')::int AS delivered_count,
        COUNT(*) FILTER (WHERE delivery_status = 'FAILED')::int AS failed_delivery_count,
        COALESCE(SUM(total), 0)::bigint AS total_revenue
      FROM orders
    `);
    const s = rows[0] || {};
    return res.json({
      totalOrders: Number(s.total_orders || 0),
      bookedCount: Number(s.booked_count || 0),
      pendingBookingCount: Number(s.pending_booking_count || 0),
      failedBookingCount: Number(s.failed_booking_count || 0),
      activeDeliveriesCount: Number(s.active_deliveries_count || 0),
      deliveredCount: Number(s.delivered_count || 0),
      failedDeliveryCount: Number(s.failed_delivery_count || 0),
      totalRevenue: Number(s.total_revenue || 0),
    });
  } catch (err) {
    return next(err);
  }
});

app.get('/api/admin/orders', adminAuth, async (_req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT
         ref, remote_id, tracking, status, order_status, payment_status,
         delivery_provider, delivery_booking_state, delivery_status, delivery_error,
         total, fee, currency, days, last_synced_at, last_webhook_at, created_at, updated_at
       FROM orders
       ORDER BY id DESC
       LIMIT 100`
    );
    return res.json(
      rows.map((r) => ({
        ...publicOrder(r),
        remote_id: r.remote_id,
      }))
    );
  } catch (err) {
    return next(err);
  }
});

app.get('/api/admin/orders/:ref', adminAuth, async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE ref = $1', [req.params.ref]);
    if (rows.length === 0) {
      return fail(res, 404, 'Order not found');
    }
    const detail = await buildDetailedOrderResponse(rows[0]);
    return res.json({
      ...detail,
      remote_id: rows[0].remote_id,
    });
  } catch (err) {
    return next(err);
  }
});

async function persistBookingFailure(ref, errorMessage) {
  const safeError = String(errorMessage || 'Delivery booking failed').slice(0, 500);
  const { rows } = await query(
    `UPDATE orders
     SET delivery_booking_state = 'FAILED',
         delivery_error = $1,
         last_synced_at = NOW()
     WHERE ref = $2 AND remote_id IS NULL
     RETURNING *`,
    [safeError, ref]
  );
  return rows[0] || null;
}

async function bookOrderWithSwiftDrop(ref, bodyObj, isRetry = false) {
  let d = null;
  let responseCode = 200;

  if (isRetry) {
    try {
      const lookup = await swiftdrop.listOrders(50);
      if (lookup.code === 200) {
        const list = extractOrdersArray(lookup.data) || [];
        const match = list
          .map(extractOrderPayload)
          .find((o) => o && o.externalOrderRef === ref);
        if (match) {
          d = match;
        }
      }
    } catch {
      // Proceed to POST retry if lookup fails
    }
  }

  if (!d) {
    const r = await swiftdrop.createOrder(bodyObj);
    responseCode = r.code;
    if (![200, 201].includes(r.code)) {
      const msg = formatGatewayError(r.code, r.data, r.retryAfter);
      const failedOrder = await persistBookingFailure(ref, msg);
      return {
        ok: false,
        httpStatus: [401, 403].includes(r.code) ? 502 : r.code,
        message: msg,
        details: r.data,
        order: failedOrder,
      };
    }

    d = extractOrderPayload(r.data);
    if (!d) {
      const msg =
        'Unexpected SwiftDrop order response (missing id or trackingRef); retry same order';
      const failedOrder = await persistBookingFailure(ref, msg);
      return {
        ok: false,
        httpStatus: 502,
        message: msg,
        order: failedOrder,
      };
    }
  }

  const updatedOrder = await withTransaction(async (client) => {
    const { rows: lockedRows } = await client.query(
      'SELECT * FROM orders WHERE ref = $1 FOR UPDATE',
      [ref]
    );
    const current = lockedRows[0];
    if (!current) {
      throw Object.assign(new Error('Order not found'), { status: 404 });
    }

    const wasUnbooked = !current.remote_id;
    const nextDeliveryStatus = current.delivery_status || d.status || 'CREATED';
    const nextOrderStatus = deriveOrderStatus(
      nextDeliveryStatus,
      d.id,
      current.order_status
    );
    const nextPaymentStatus = derivePaymentStatus(
      nextDeliveryStatus,
      current.payment_status
    );

    await client.query(
      `UPDATE orders
       SET remote_id = $1,
           tracking = $2,
           status = $3,
           delivery_status = $3,
           delivery_booking_state = 'BOOKED',
           delivery_error = NULL,
           order_status = $4,
           payment_status = $5,
           fee = $6,
           currency = COALESCE($7, currency),
           days = $8,
           last_synced_at = NOW(),
           updated_at = COALESCE(updated_at, NOW())
       WHERE ref = $9`,
      [
        d.id,
        d.trackingRef,
        nextDeliveryStatus,
        nextOrderStatus,
        nextPaymentStatus,
        d.fee,
        d.currency || 'LKR',
        d.estimatedDays,
        ref,
      ]
    );

    if (wasUnbooked) {
      const { rows: itemRows } = await client.query(
        'SELECT product_id, quantity FROM order_items WHERE order_id = $1',
        [current.id]
      );
      for (const line of itemRows) {
        await client.query(
          'UPDATE products SET stock = GREATEST(0, stock - $1) WHERE id = $2',
          [line.quantity, line.product_id]
        );
      }

      await recordStatusHistory(client, {
        orderId: current.id,
        status: d.status || 'CREATED',
        source: 'BOOKING',
        occurredAt: d.createdAt || new Date().toISOString(),
      });
    }

    const { rows: refreshedRows } = await client.query(
      'SELECT * FROM orders WHERE ref = $1',
      [ref]
    );
    const orderRow = refreshedRows[0];
    await applyPendingWebhookEvents(client, orderRow);

    const { rows: finalRows } = await client.query(
      'SELECT * FROM orders WHERE ref = $1',
      [ref]
    );
    return finalRows[0];
  });

  return { ok: true, httpStatus: responseCode, order: updatedOrder };
}

async function syncOrderWithSwiftDrop(orderRow) {
  if (!orderRow.remote_id) {
    const bodyObj = JSON.parse(orderRow.body);
    return bookOrderWithSwiftDrop(orderRow.ref, bodyObj, true);
  }

  const r = await swiftdrop.getOrder(orderRow.remote_id);
  if (r.code !== 200) {
    const msg = formatGatewayError(r.code, r.data, r.retryAfter);
    await query(
      'UPDATE orders SET delivery_error = $1, last_synced_at = NOW() WHERE ref = $2',
      [msg.slice(0, 500), orderRow.ref]
    );
    return {
      ok: false,
      httpStatus: r.code >= 400 && r.code <= 599 ? r.code : 502,
      message: msg,
      details: r.data,
    };
  }

  const remote = extractOrderPayload(r.data);
  if (!remote) {
    return {
      ok: false,
      httpStatus: 502,
      message: 'Unexpected SwiftDrop order detail payload',
    };
  }

  const syncedOrder = await withTransaction(async (client) => {
    const { rows: lockedRows } = await client.query(
      'SELECT * FROM orders WHERE ref = $1 FOR UPDATE',
      [orderRow.ref]
    );
    const current = lockedRows[0];
    await applyPendingWebhookEvents(client, current);

    const currentDeliveryStatus =
      current.delivery_status ?? (current.remote_id ? current.status : null);
    const advance = shouldAdvanceStatus(
      currentDeliveryStatus,
      remote.status,
      current.last_webhook_at || current.updated_at,
      null
    );

    const nextDeliveryStatus = advance ? remote.status : currentDeliveryStatus;
    const nextOrderStatus = deriveOrderStatus(
      nextDeliveryStatus,
      current.remote_id,
      current.order_status
    );
    const nextPaymentStatus = derivePaymentStatus(
      nextDeliveryStatus,
      current.payment_status
    );

    const nextFailureError =
      nextDeliveryStatus === 'FAILED'
        ? remote.failureReason || current.delivery_error || null
        : null;

    await client.query(
      `UPDATE orders
       SET status = $1,
           delivery_status = $1,
           order_status = $2,
           payment_status = $3,
           fee = COALESCE($4, fee),
           currency = COALESCE($5, currency),
           days = COALESCE($6, days),
           delivery_error = $7,
           last_synced_at = NOW(),
           updated_at = CASE WHEN $8 THEN NOW() ELSE updated_at END
       WHERE ref = $9`,
      [
        nextDeliveryStatus,
        nextOrderStatus,
        nextPaymentStatus,
        remote.fee,
        remote.currency || 'LKR',
        remote.estimatedDays,
        nextFailureError,
        advance,
        orderRow.ref,
      ]
    );

    if (advance) {
      await recordStatusHistory(client, {
        orderId: current.id,
        status: nextDeliveryStatus,
        source: 'API_SYNC',
        failureReason: nextDeliveryStatus === 'FAILED' ? nextFailureError : null,
        occurredAt: new Date().toISOString(),
      });
    }

    const { rows: finalRows } = await client.query(
      'SELECT * FROM orders WHERE ref = $1',
      [orderRow.ref]
    );
    return finalRows[0];
  });

  return { ok: true, httpStatus: 200, order: syncedOrder };
}

app.post('/api/admin/orders/:ref/retry-booking', adminAuth, async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE ref = $1', [req.params.ref]);
    if (rows.length === 0) {
      return fail(res, 404, 'Order not found');
    }
    const orderRow = rows[0];
    if (orderRow.remote_id) {
      return res.json(publicOrder(orderRow));
    }
    const bodyObj = JSON.parse(orderRow.body);
    try {
      const result = await bookOrderWithSwiftDrop(orderRow.ref, bodyObj, true);
      if (!result.ok) {
        return res.status(result.httpStatus).json({
          message: result.message,
          details: result.details,
          order: result.order ? publicOrder(result.order) : null,
        });
      }
      return res.status(result.httpStatus).json(publicOrder(result.order));
    } catch (err) {
      const failedOrder = await persistBookingFailure(orderRow.ref, err.message);
      return fail(res, err.status || 502, err.message, {
        details: err.details,
        order: failedOrder ? publicOrder(failedOrder) : null,
      });
    }
  } catch (err) {
    return next(err);
  }
});

app.post('/api/admin/orders/:ref/sync', adminAuth, async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE ref = $1', [req.params.ref]);
    if (rows.length === 0) {
      return fail(res, 404, 'Order not found');
    }
    try {
      const result = await syncOrderWithSwiftDrop(rows[0]);
      if (!result.ok) {
        return res.status(result.httpStatus).json({
          message: result.message,
          details: result.details,
        });
      }
      return res.status(result.httpStatus).json(publicOrder(result.order));
    } catch (err) {
      return fail(res, err.status || 502, err.message, { details: err.details });
    }
  } catch (err) {
    return next(err);
  }
});

app.post('/api/orders', async (req, res, next) => {
  try {
    const { ref, token, items, name, phone, address, city, destinationType, isExpress, notes } =
      req.body || {};

    const cleanNotes = typeof notes === 'string' ? notes.trim() : '';
    const normalizedPhone = typeof phone === 'string' ? phone.replace(/[\s-]/g, '').trim() : '';

    if (
      !/^[a-zA-Z0-9-]{1,100}$/.test(ref || '') ||
      !/^[-a-f0-9]{36}$/.test(token || '') ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 100 ||
      !/^(\+94|0)\d{9}$/.test(normalizedPhone) ||
      typeof address !== 'string' ||
      address.trim().length < 8 ||
      address.length > 255 ||
      typeof city !== 'string' ||
      !city.trim() ||
      city.length > 100 ||
      !['SAME_CITY', 'OTHER_DISTRICT'].includes(destinationType) ||
      cleanNotes.length > 500 ||
      !Array.isArray(items) ||
      !items.length
    ) {
      return fail(res, 400, 'Invalid checkout details');
    }

    const { rows: catalogRows } = await query(
      'SELECT id, name, price, weight, stock, parcel_category FROM products WHERE active = TRUE'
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
      if (Number(product.stock) < item.qty) {
        return fail(
          res,
          400,
          `Insufficient stock for ${product.name} (${product.stock} available)`
        );
      }
      const unitPrice = Number(product.price);
      const unitWeight = Number(product.weight);
      const lineTotal = unitPrice * item.qty;
      total += lineTotal;
      weight += unitWeight * item.qty;
      normalizedItems.push({
        productId: product.id,
        productName: product.name,
        parcelCategory: VALID_PARCEL_CATEGORIES.has(product.parcel_category)
          ? product.parcel_category
          : 'Electronics',
        unitPrice,
        unitWeight,
        quantity: item.qty,
        lineTotal,
      });
    }

    if (weight < 0.1 || weight > 20) {
      return fail(res, 400, 'Parcel weight must be between 0.1 kg and 20 kg');
    }

    const weightKg = Number(weight.toFixed(2));
    const parcelCategory =
      normalizedItems.length === 1 ? normalizedItems[0].parcelCategory : 'Electronics';
    const parcelSize = weight > 5 ? 'LARGE' : weight > 1.5 ? 'MEDIUM' : 'SMALL';
    const itemSummary = normalizedItems
      .map((i) => `${i.quantity}x ${i.productName}`)
      .join(', ')
      .slice(0, 200);

    const [senderName, senderPhone, senderAddress, senderCity] = await Promise.all([
      getSetting('SENDER_NAME'),
      getSetting('SENDER_PHONE'),
      getSetting('SENDER_ADDRESS'),
      getSetting('SENDER_CITY'),
    ]);

    const body = {
      externalOrderRef: ref,
      sender: {
        name: senderName || 'TechMart',
        phone: senderPhone || '0771234567',
        address: senderAddress || '123 Example Road, Colombo',
        city: senderCity || 'Colombo',
      },
      recipient: {
        name: name.trim(),
        phone: normalizedPhone,
        address: address.trim(),
        city: city.trim(),
      },
      parcel: {
        weightKg,
        category: parcelCategory,
        size: parcelSize,
        description: `TechMart: ${itemSummary}`,
      },
      destinationType,
      isExpress: Boolean(isExpress),
      notes: cleanNotes || undefined,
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
           destination_type, is_express, notes, total, weight_kg,
           status, order_status, payment_status, delivery_provider, delivery_booking_state
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'PENDING', 'PLACED', 'COD_PENDING', 'SwiftDrop', 'PENDING')
         RETURNING id`,
        [
          ref,
          token,
          serialized,
          body.recipient.name,
          body.recipient.phone,
          body.recipient.address,
          body.recipient.city,
          destinationType,
          Boolean(isExpress),
          cleanNotes,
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

      return { created: true, orderId };
    });

    if (existing.conflict) {
      return fail(res, 409, 'Order reference conflict');
    }

    const orderIdToLink =
      existing.orderId || existing.completed?.id || existing.existingPending?.id;
    if (orderIdToLink) {
      const sid = await ensureCustomerSession(req, res).catch(() => null);
      if (sid) {
        await linkOrderToCustomerSession(sid, orderIdToLink).catch(() => {});
      }
    }

    if (existing.completed) {
      return res.json(await buildDetailedOrderResponse(existing.completed, { includeAccessToken: true }));
    }

    try {
      const result = await bookOrderWithSwiftDrop(
        ref,
        body,
        Boolean(existing.existingPending)
      );
      if (!result.ok) {
        return res.status(result.httpStatus).json({
          message: result.message,
          details: result.details,
          order: result.order
            ? await buildDetailedOrderResponse(result.order, { includeAccessToken: true })
            : null,
          retryable: true,
        });
      }
      return res
        .status(result.httpStatus)
        .json(await buildDetailedOrderResponse(result.order, { includeAccessToken: true }));
    } catch (err) {
      const failedOrder = await persistBookingFailure(ref, err.message).catch(() => null);
      return fail(res, err.status || 502, err.message, {
        details: err.details,
        order: failedOrder
          ? await buildDetailedOrderResponse(failedOrder, { includeAccessToken: true })
          : null,
        retryable: true,
      });
    }
  } catch (err) {
    return next(err);
  }
});

async function applyPendingWebhooksIfNeeded(orderRow) {
  if (!orderRow.remote_id && !orderRow.tracking) return orderRow;
  const pendingCheck = await query(
    `SELECT 1 FROM webhook_events
     WHERE applied = FALSE AND is_test = FALSE
       AND (remote_id = $1 OR ($2::text IS NOT NULL AND tracking_ref = $2))
     LIMIT 1`,
    [orderRow.remote_id, orderRow.tracking]
  );
  if (pendingCheck.rows.length === 0) return orderRow;
  return withTransaction(async (client) => {
    const { rows: locked } = await client.query(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderRow.id]
    );
    const current = locked[0];
    await applyPendingWebhookEvents(client, current);
    const { rows: updated } = await client.query('SELECT * FROM orders WHERE id = $1', [
      orderRow.id,
    ]);
    return updated[0];
  });
}

async function buildDetailedOrderResponse(orderRow, opts = {}) {
  const [itemsRes, historyRes] = await Promise.all([
    query(
      `SELECT oi.product_id, oi.product_name, oi.unit_price, oi.unit_weight, oi.quantity, oi.line_total, p.image
       FROM order_items oi
       LEFT JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id = $1
       ORDER BY oi.id ASC`,
      [orderRow.id]
    ),
    query(
      `SELECT status, source, actor_role, failure_reason, occurred_at
       FROM delivery_status_history
       WHERE order_id = $1
       ORDER BY occurred_at ASC, id ASC`,
      [orderRow.id]
    ),
  ]);

  return {
    ...publicOrder(orderRow),
    recipientName: orderRow.recipient_name,
    recipientPhone: orderRow.recipient_phone,
    recipientAddress: orderRow.recipient_address,
    recipientCity: orderRow.recipient_city,
    destinationType: orderRow.destination_type,
    isExpress: Boolean(orderRow.is_express),
    weightKg: Number(orderRow.weight_kg),
    ...(opts.includeAccessToken ? { accessToken: orderRow.token } : {}),
    items: itemsRes.rows.map((item) => ({
      id: item.product_id,
      name: item.product_name,
      price: Number(item.unit_price),
      weight: Number(item.unit_weight),
      qty: Number(item.quantity),
      lineTotal: Number(item.line_total),
      image: item.image || null,
    })),
    statusHistory: historyRes.rows.map((h) => ({
      status: h.status,
      source: h.source,
      actorRole: h.actor_role || null,
      failureReason: h.failure_reason || null,
      occurredAt: toIso(h.occurred_at),
    })),
  };
}

app.get('/api/customer/orders', async (req, res, next) => {
  try {
    const cookies = parseCookies(req);
    const sid = verifySignedCustomerSessionId(cookies.tm_customer_session);
    if (!sid) {
      return res.json({ orders: [], hasSession: false });
    }
    const { rows } = await query(
      `SELECT o.*
       FROM orders o
       INNER JOIN customer_session_orders cso ON cso.order_id = o.id
       WHERE cso.session_id = $1
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT 50`,
      [sid]
    );
    const orders = [];
    for (const row of rows) {
      const updated = await applyPendingWebhooksIfNeeded(row);
      orders.push(await buildDetailedOrderResponse(updated, { includeAccessToken: true }));
    }
    return res.json({ orders, hasSession: true });
  } catch (err) {
    return next(err);
  }
});

app.post('/api/customer/orders/sync-tokens', async (req, res, next) => {
  try {
    const entries = Array.isArray(req.body?.entries) ? req.body.entries.slice(0, 50) : [];
    const validPairs = entries.filter(
      (e) =>
        e &&
        typeof e.ref === 'string' &&
        typeof e.token === 'string' &&
        e.ref.trim() &&
        e.token.trim()
    );
    if (validPairs.length === 0) {
      return res.json({ linked: 0 });
    }
    const sid = await ensureCustomerSession(req, res);
    let linked = 0;
    for (const pair of validPairs) {
      const { rows } = await query('SELECT id, token FROM orders WHERE ref = $1', [
        pair.ref.trim(),
      ]);
      if (rows.length > 0 && timingSafeEqual(rows[0].token, pair.token.trim())) {
        await linkOrderToCustomerSession(sid, rows[0].id);
        linked++;
      }
    }
    return res.json({ linked });
  } catch (err) {
    return next(err);
  }
});

app.post('/api/orders/access', async (req, res, next) => {
  try {
    const ref = typeof req.body?.ref === 'string' ? req.body.ref.trim() : '';
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!ref || !token) {
      return fail(res, 400, 'Order reference and access token are required');
    }
    const { rows } = await query('SELECT * FROM orders WHERE ref = $1', [ref]);
    if (rows.length === 0 || !timingSafeEqual(rows[0].token, token)) {
      return fail(res, 404, 'Invalid order reference or access token');
    }
    const sid = await ensureCustomerSession(req, res);
    await linkOrderToCustomerSession(sid, rows[0].id);
    const updated = await applyPendingWebhooksIfNeeded(rows[0]);
    return res.json(await buildDetailedOrderResponse(updated, { includeAccessToken: true }));
  } catch (err) {
    return next(err);
  }
});

app.get('/api/orders/:ref', async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE ref = $1', [req.params.ref]);
    if (rows.length === 0 || !(await isOrderOwnedByCustomer(req, rows[0]))) {
      return fail(res, 404, 'Order not found');
    }
    const orderRow = await applyPendingWebhooksIfNeeded(rows[0]);
    return res.json(await buildDetailedOrderResponse(orderRow, { includeAccessToken: true }));
  } catch (err) {
    return next(err);
  }
});

app.post('/api/orders/:ref/retry-booking', async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE ref = $1', [req.params.ref]);
    if (rows.length === 0 || !(await isOrderOwnedByCustomer(req, rows[0]))) {
      return fail(res, 404, 'Order not found');
    }
    const orderRow = rows[0];
    if (orderRow.remote_id) {
      return res.json(await buildDetailedOrderResponse(orderRow, { includeAccessToken: true }));
    }
    const bodyObj = JSON.parse(orderRow.body);
    try {
      const result = await bookOrderWithSwiftDrop(orderRow.ref, bodyObj, true);
      if (!result.ok) {
        return res.status(result.httpStatus).json({
          message: result.message,
          details: result.details,
          order: result.order
            ? await buildDetailedOrderResponse(result.order, { includeAccessToken: true })
            : null,
        });
      }
      return res
        .status(result.httpStatus)
        .json(await buildDetailedOrderResponse(result.order, { includeAccessToken: true }));
    } catch (err) {
      const failedOrder = await persistBookingFailure(orderRow.ref, err.message).catch(() => null);
      return fail(res, err.status || 502, err.message, {
        details: err.details,
        order: failedOrder
          ? await buildDetailedOrderResponse(failedOrder, { includeAccessToken: true })
          : null,
      });
    }
  } catch (err) {
    return next(err);
  }
});

app.post('/api/orders/:ref/sync', async (req, res, next) => {
  try {
    const { rows } = await query('SELECT * FROM orders WHERE ref = $1', [req.params.ref]);
    if (rows.length === 0 || !(await isOrderOwnedByCustomer(req, rows[0]))) {
      return fail(res, 404, 'Order not found');
    }
    try {
      const result = await syncOrderWithSwiftDrop(rows[0]);
      if (!result.ok) {
        return res.status(result.httpStatus).json({
          message: result.message,
          details: result.details,
        });
      }
      return res
        .status(result.httpStatus)
        .json(await buildDetailedOrderResponse(result.order, { includeAccessToken: true }));
    } catch (err) {
      return fail(res, err.status || 502, err.message, { details: err.details });
    }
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
