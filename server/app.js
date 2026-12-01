import express from 'express';
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import { query, withTransaction } from './db.js';
import { decryptSecret, encryptSecret, sha256Hex, timingSafeEqual } from './crypto.js';

const ENCRYPTED_KEYS = new Set(['ZENTRO_API_KEY', 'ZENTRO_WEBHOOK_SECRET']);
const VALID_WEBHOOK_EVENTS = new Set(['parcel.created', 'parcel.status.updated']);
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

async function getSetting(key, client = null) {
  const runner = client ? client.query.bind(client) : query;
  const { rows } = await runner(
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

async function upsertSetting(key, value) {
  await withTransaction((client) => setSetting(client, key, value));
}

function isPrivateOrLoopbackIp(ip) {
  if (!ip) return true;
  const clean = ip.replace(/^::ffff:/, '').toLowerCase();
  if (clean === '::1' || clean === '::' || clean === '0.0.0.0') return true;
  if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) {
    return true;
  }
  const parts = clean.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return net.isIP(clean) ? true : false;
  }
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

function isBlockedHostname(hostname) {
  const h = (hostname || '').toLowerCase().replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  if (net.isIP(h)) {
    return isPrivateOrLoopbackIp(h);
  }
  return false;
}

export async function validateGatewayUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Gateway URL is required');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid gateway URL format');
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Gateway URL must not contain credentials, query params, or fragments');
  }

  const allowTestLocal =
    process.env.ALLOW_TEST_LOCAL_GATEWAY === 'true' &&
    process.env.NODE_ENV !== 'production' &&
    !process.env.VERCEL;

  if (allowTestLocal && parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1') {
    return parsed.toString().replace(/\/$/, '');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Gateway URL must use HTTPS');
  }

  if (isBlockedHostname(parsed.hostname)) {
    throw new Error('Gateway URL cannot target localhost or private network addresses');
  }

  if (!net.isIP(parsed.hostname)) {
    let addresses = [];
    try {
      addresses = await dns.lookup(parsed.hostname, { all: true });
    } catch {
      throw new Error(`Unable to resolve gateway hostname: ${parsed.hostname}`);
    }
    if (!addresses.length || addresses.some((a) => isPrivateOrLoopbackIp(a.address))) {
      throw new Error('Gateway hostname resolves to a restricted private or loopback IP');
    }
  }

  return parsed.toString().replace(/\/$/, '');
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

function publicOrder(row) {
  return {
    ref: row.ref,
    tracking: row.tracking,
    status: row.status,
    total: Number(row.total),
    fee: row.fee == null ? null : Number(row.fee),
    days: row.days == null ? null : Number(row.days),
    notes: row.notes || '',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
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

function extractOrdersArray(payload) {
  if (Array.isArray(payload)) {
    return payload.every((item) => item && typeof item === 'object' && !Array.isArray(item))
      ? payload
      : null;
  }
  if (!payload || typeof payload !== 'object') return null;
  for (const field of ['orders', 'data', 'items', 'results']) {
    if (Array.isArray(payload[field])) {
      return payload[field].every((item) => item && typeof item === 'object' && !Array.isArray(item))
        ? payload[field]
        : null;
    }
  }
  return null;
}

function extractOrderPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const candidate = payload.data && typeof payload.data === 'object' ? payload.data : payload;
  const trackingRef = candidate.trackingRef || candidate.tracking_ref;
  if (!candidate.id || !trackingRef) return null;
  return {
    id: candidate.id,
    trackingRef,
    externalOrderRef: candidate.externalOrderRef || candidate.external_order_ref || null,
    status: candidate.status || 'CREATED',
    fee: candidate.fee ?? candidate.deliveryFee ?? null,
    estimatedDays: candidate.estimatedDays ?? candidate.estimated_days ?? null,
  };
}

function isJsonContentType(contentType) {
  return /^application\/([a-z0-9.+-]+\+)?json\b/i.test((contentType || '').trim());
}

function formatGatewayError(status, data) {
  if (data && typeof data === 'object') {
    if (typeof data.detail === 'string' && data.detail.trim()) {
      return data.title ? `${data.title} (${status}): ${data.detail}` : data.detail;
    }
    if (typeof data.message === 'string' && data.message.trim()) return data.message;
    if (typeof data.error === 'string' && data.error.trim()) return data.error;
    if (typeof data.title === 'string' && data.title.trim()) return `${data.title} (${status})`;
  }
  return `SwiftDrop Merchant API returned HTTP ${status}`;
}

async function callZentro(method, pathSuffix, body = undefined, overrides = null) {
  const baseRaw = overrides?.baseUrl ?? (await getSetting('ZENTRO_BASE_URL'));
  const apiKey = overrides?.key ?? (await getSetting('ZENTRO_API_KEY'));

  if (!baseRaw || !apiKey) {
    const err = new Error('Configure SwiftDrop gateway URL and API key in Merchant Settings first');
    err.status = 400;
    throw err;
  }

  const validatedBase = await validateGatewayUrl(baseRaw);
  const url = `${validatedBase}${pathSuffix}`;

  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        'X-API-Key': apiKey,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
    });
  } catch (err) {
    const netErr = new Error(
      err.name === 'TimeoutError'
        ? 'SwiftDrop gateway request timed out after 15s'
        : `Unable to reach SwiftDrop gateway: ${err.message}`
    );
    netErr.status = 502;
    throw netErr;
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const rawText = await response.text();
  const trimmed = rawText.trim();

  if (
    !isJsonContentType(contentType) ||
    trimmed.startsWith('<!doctype') ||
    trimmed.startsWith('<html') ||
    trimmed.startsWith('<')
  ) {
    const htmlErr = new Error(
      `Expected JSON from SwiftDrop Merchant API (${url}), but received HTTP ${response.status} with ${contentType || 'unknown content-type'} (looks like a frontend HTML page or non-API endpoint)`
    );
    htmlErr.status = 502;
    htmlErr.details = {
      httpStatus: response.status,
      contentType: contentType || null,
      preview: trimmed.slice(0, 160),
    };
    throw htmlErr;
  }

  let data;
  try {
    data = trimmed ? JSON.parse(trimmed) : null;
  } catch {
    const parseErr = new Error(
      `SwiftDrop gateway returned invalid JSON (HTTP ${response.status})`
    );
    parseErr.status = 502;
    throw parseErr;
  }

  return { code: response.status, contentType, data };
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
        if (secret) {
          await upsertSetting('ZENTRO_WEBHOOK_STATUS', 'failed').catch(() => { });
          await upsertSetting(
            'ZENTRO_WEBHOOK_ERROR',
            'Invalid webhook headers or non-raw payload'
          ).catch(() => { });
        }
        return fail(res, 400, 'Invalid webhook configuration or headers');
      }

      const expected =
        'sha256=' +
        crypto.createHmac('sha256', secret).update(`${ts}.`).update(req.body).digest('hex');
      const age = Date.now() / 1000 - Number(ts);
      if (!timingSafeEqual(sig, expected) || age > 300 || age < -60) {
        await upsertSetting('ZENTRO_WEBHOOK_STATUS', 'failed').catch(() => { });
        await upsertSetting(
          'ZENTRO_WEBHOOK_ERROR',
          !timingSafeEqual(sig, expected)
            ? 'Invalid webhook HMAC signature'
            : 'Expired or future webhook timestamp'
        ).catch(() => { });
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
      const liveVerified = isTrustedLiveWebhookRequest(req);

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

        await setSetting(client, 'ZENTRO_WEBHOOK_LAST_EVENT_AT', new Date().toISOString());
        await setSetting(client, 'ZENTRO_WEBHOOK_ERROR', '');
        if (liveVerified) {
          await setSetting(client, 'ZENTRO_WEBHOOK_STATUS', 'verified');
        }
      });

      return res.json({ received: true, liveVerified });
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
    const { baseUrl, key, secret } = req.body || {};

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

    const previousBase = await getSetting('ZENTRO_BASE_URL');

    await withTransaction(async (client) => {
      await setSetting(client, 'ZENTRO_BASE_URL', validatedBase);
      if (key) await setSetting(client, 'ZENTRO_API_KEY', key);
      if (secret) {
        await setSetting(client, 'ZENTRO_WEBHOOK_SECRET', secret);
        await setSetting(client, 'ZENTRO_WEBHOOK_STATUS', 'waiting');
        await setSetting(client, 'ZENTRO_WEBHOOK_ERROR', '');
      }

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
    const r = await callZentro('GET', '/api/v1/merchant/orders?limit=1', undefined, overrides);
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
      }).catch(() => { });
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
      'SELECT id, event_type, remote_id, status, occurred_at, received_at FROM webhook_events ORDER BY occurred_at DESC LIMIT 100'
    );
    return res.json(
      rows.map((r) => ({
        id: r.id,
        eventType: r.event_type,
        remote_id: r.remote_id,
        status: r.status,
        occurred:
          r.occurred_at instanceof Date ? r.occurred_at.toISOString() : String(r.occurred_at),
        received:
          r.received_at instanceof Date ? r.received_at.toISOString() : String(r.received_at),
      }))
    );
  } catch (err) {
    return next(err);
  }
});

app.get('/api/admin/orders', adminAuth, async (_req, res, next) => {
  try {
    const { rows } = await query(
      'SELECT ref, remote_id, tracking, status, total, fee, days, created_at FROM orders ORDER BY id DESC LIMIT 100'
    );
    return res.json(
      rows.map((r) => ({
        ref: r.ref,
        remote_id: r.remote_id,
        tracking: r.tracking,
        status: r.status,
        total: Number(r.total),
        fee: r.fee == null ? null : Number(r.fee),
        days: r.days == null ? null : Number(r.days),
        createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
      }))
    );
  } catch (err) {
    return next(err);
  }
});

app.post('/api/orders', async (req, res, next) => {
  try {
    const { ref, token, items, name, phone, address, city, destinationType, isExpress, notes } =
      req.body || {};

    const cleanNotes = typeof notes === 'string' ? notes.trim() : '';

    if (
      !/^[a-zA-Z0-9-]{1,100}$/.test(ref || '') ||
      !/^[-a-f0-9]{36}$/.test(token || '') ||
      typeof name !== 'string' ||
      !name.trim() ||
      name.length > 100 ||
      !/^(\+94|0)\d{9}$/.test(phone || '') ||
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

    if (weight > 20) {
      return fail(res, 400, 'Parcel exceeds 20 kg limit');
    }

    const weightKg = Number(weight.toFixed(2));
    const parcelCategory =
      normalizedItems.length === 1 ? normalizedItems[0].parcelCategory : 'Electronics';
    const parcelSize = weight > 5 ? 'LARGE' : weight > 1.5 ? 'MEDIUM' : 'SMALL';
    const itemSummary = normalizedItems
      .map((i) => `${i.quantity}x ${i.productName}`)
      .join(', ')
      .slice(0, 200);

    const body = {
      externalOrderRef: ref,
      sender: {
        name: process.env.SENDER_NAME || 'TechMart',
        phone: process.env.SENDER_PHONE,
        address: process.env.SENDER_ADDRESS,
        city: process.env.SENDER_CITY,
      },
      recipient: {
        name: name.trim(),
        phone: phone.trim(),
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
           destination_type, is_express, notes, total, weight_kg, status
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'PENDING')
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

      return { created: true };
    });

    if (existing.conflict) {
      return fail(res, 409, 'Order reference conflict');
    }
    if (existing.completed) {
      return res.json(publicOrder(existing.completed));
    }

    try {
      let d = null;
      let responseCode = 200;

      // If retrying an ambiguous PENDING order, first check if Zentro already created it
      if (existing.existingPending) {
        try {
          const lookup = await callZentro('GET', '/api/v1/merchant/orders?limit=50');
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
        const r = await callZentro('POST', '/api/v1/merchant/orders', body);
        responseCode = r.code;
        if (![200, 201].includes(r.code)) {
          return res.status(r.code).json({
            message: formatGatewayError(r.code, r.data),
            details: r.data,
          });
        }

        d = extractOrderPayload(r.data);
        if (!d) {
          return fail(
            res,
            502,
            'Unexpected SwiftDrop order response (missing id or trackingRef); retry same order'
          );
        }
      }

      const updatedOrder = await withTransaction(async (client) => {
        await client.query(
          `UPDATE orders
           SET remote_id = $1, tracking = $2, status = $3, fee = $4, days = $5
           WHERE ref = $6`,
          [d.id, d.trackingRef, d.status, d.fee, d.estimatedDays, ref]
        );

        for (const line of normalizedItems) {
          await client.query(
            'UPDATE products SET stock = GREATEST(0, stock - $1) WHERE id = $2',
            [line.quantity, line.productId]
          );
        }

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

      return res.status(responseCode).json(publicOrder(updatedOrder));
    } catch (err) {
      return fail(res, err.status || 502, err.message, { details: err.details });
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
    const orderRow = rows[0];
    const itemsRes = await query(
      `SELECT oi.product_id, oi.product_name, oi.unit_price, oi.unit_weight, oi.quantity, oi.line_total, p.image
       FROM order_items oi
       LEFT JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id = $1
       ORDER BY oi.id ASC`,
      [orderRow.id]
    );
    return res.json({
      ...publicOrder(orderRow),
      recipientName: orderRow.recipient_name,
      recipientCity: orderRow.recipient_city,
      destinationType: orderRow.destination_type,
      isExpress: Boolean(orderRow.is_express),
      weightKg: Number(orderRow.weight_kg),
      items: itemsRes.rows.map((item) => ({
        id: item.product_id,
        name: item.product_name,
        price: Number(item.unit_price),
        weight: Number(item.unit_weight),
        qty: Number(item.quantity),
        lineTotal: Number(item.line_total),
        image: item.image || null,
      })),
    });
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
