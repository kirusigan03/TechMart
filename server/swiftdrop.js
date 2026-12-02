import dns from 'node:dns/promises';
import net from 'node:net';

export const DELIVERY_STATUS_RANK = {
  CREATED: 1,
  PICKED_UP: 2,
  IN_TRANSIT: 3,
  OUT_FOR_DELIVERY: 4,
  DELIVERED: 5,
  FAILED: 5,
};

export function shouldAdvanceStatus(currentStatus, nextStatus, currentUpdatedAt, nextOccurredAt) {
  if (!nextStatus) return false;
  if (!currentStatus) return true;
  if (currentStatus === 'DELIVERED' && nextStatus !== 'DELIVERED') return false;

  if (nextOccurredAt && currentUpdatedAt) {
    const currMs = Date.parse(currentUpdatedAt);
    const nextMs = Date.parse(nextOccurredAt);
    if (Number.isFinite(currMs) && Number.isFinite(nextMs) && nextMs < currMs) {
      return false;
    }
    if (Number.isFinite(currMs) && Number.isFinite(nextMs) && nextMs > currMs) {
      return true;
    }
  }

  const currRank = DELIVERY_STATUS_RANK[currentStatus] ?? 0;
  const nextRank = DELIVERY_STATUS_RANK[nextStatus] ?? 0;
  return nextRank > currRank;
}

export function isPrivateOrLoopbackIp(ip) {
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

export function isBlockedHostname(hostname) {
  const h = (hostname || '').toLowerCase().replace(/\.$/, '');
  if (!h) return true;
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal')
  ) {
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

export function extractOrdersArray(payload) {
  if (Array.isArray(payload)) {
    return payload.every((item) => item && typeof item === 'object' && !Array.isArray(item))
      ? payload
      : null;
  }
  if (!payload || typeof payload !== 'object') return null;
  for (const field of ['orders', 'data', 'items', 'results']) {
    if (Array.isArray(payload[field])) {
      return payload[field].every(
        (item) => item && typeof item === 'object' && !Array.isArray(item)
      )
        ? payload[field]
        : null;
    }
  }
  return null;
}

export function extractOrderPayload(payload) {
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
    currency: candidate.currency || 'LKR',
    estimatedDays: candidate.estimatedDays ?? candidate.estimated_days ?? null,
    failureReason: candidate.failureReason || candidate.failure_reason || null,
    createdAt: candidate.createdAt || null,
  };
}

function isJsonContentType(contentType) {
  return /^application\/([a-z0-9.+-]+\+)?json\b/i.test((contentType || '').trim());
}

export function formatGatewayError(status, data, retryAfter = null) {
  if (status === 429 && retryAfter) {
    return `SwiftDrop rate limit exceeded (429). Retry after ${retryAfter}s.`;
  }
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

export function createSwiftDropClient({ getConfig }) {
  async function request(method, pathSuffix, body = undefined, overrides = null) {
    const config = await getConfig();
    const baseRaw = overrides?.baseUrl ?? config.baseUrl;
    const apiKey = overrides?.key ?? config.apiKey;

    if (!baseRaw || !apiKey) {
      const err = new Error(
        'SwiftDrop API base URL and API key must be configured in environment or Merchant Settings'
      );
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
        `Expected JSON from SwiftDrop Merchant API (${url}), but received HTTP ${response.status} with ${contentType || 'unknown content-type'}`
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

    return {
    code: response.status,
    contentType,
    retryAfter: response.headers.get('retry-after'),
    data,
  };
  }

  return {
    request,
    createOrder(payload, overrides = null) {
      return request('POST', '/api/v1/merchant/orders', payload, overrides);
    },
    getOrder(uuid, overrides = null) {
      return request('GET', `/api/v1/merchant/orders/${encodeURIComponent(uuid)}`, undefined, overrides);
    },
    listOrders(limit = 50, overrides = null) {
      const clamped = Math.max(1, Math.min(100, Number(limit) || 50));
      return request('GET', `/api/v1/merchant/orders?limit=${clamped}`, undefined, overrides);
    },
  };
}
