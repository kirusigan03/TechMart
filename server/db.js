import { readFileSync } from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SUPABASE_CA_PATH = path.resolve(__dirname, 'certs/supabase-ca-2021.crt');

function loadTrustedCaCertificates() {
  const certs = [...tls.rootCertificates];
  try {
    certs.push(readFileSync(SUPABASE_CA_PATH, 'utf8'));
  } catch {
    // Allow fallback to system root CAs if cert file is absent
  }
  if (process.env.DATABASE_CA_CERT) {
    certs.push(process.env.DATABASE_CA_CERT.replace(/\\n/g, '\n'));
  }
  return certs;
}

const TRUSTED_CAS = loadTrustedCaCertificates();

export function buildPoolConfig(connectionString) {
  let cleanUrl = connectionString;
  let ssl = {
    rejectUnauthorized: true,
    ca: TRUSTED_CAS,
    checkServerIdentity: tls.checkServerIdentity,
  };

  try {
    const parsed = new URL(connectionString);
    const isLocal = ['localhost', '127.0.0.1'].includes(parsed.hostname);
    const sslMode = parsed.searchParams.get('sslmode');

    if (
      process.env.DATABASE_SSL === 'false' ||
      sslMode === 'disable' ||
      (isLocal && sslMode !== 'require' && sslMode !== 'verify-full')
    ) {
      ssl = false;
    } else if (sslMode) {
      // Strip sslmode from URL so pg-connection-string never weakens or overrides our strict CA/hostname SSL config
      parsed.searchParams.delete('sslmode');
      parsed.searchParams.delete('uselibpqcompat');
      cleanUrl = parsed.toString();
    }
  } catch {
    // Keep strict TLS verification defaults
  }

  return {
    connectionString: cleanUrl,
    ssl,
    max: Number(process.env.PG_POOL_MAX || 5),
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
  };
}

function getPool() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is not configured');
  }

  if (!globalThis.__techmartPgPool || globalThis.__techmartPgUrl !== connectionString) {
    globalThis.__techmartPgPool = new Pool(buildPoolConfig(connectionString));
    globalThis.__techmartPgUrl = connectionString;
  }
  return globalThis.__techmartPgPool;
}

export async function query(text, params = []) {
  return getPool().query(text, params);
}

export async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Ignore rollback failure on closed connections
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool() {
  if (globalThis.__techmartPgPool) {
    await globalThis.__techmartPgPool.end();
    globalThis.__techmartPgPool = undefined;
    globalThis.__techmartPgUrl = undefined;
  }
}
