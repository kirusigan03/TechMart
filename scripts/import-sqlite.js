import { existsSync } from 'node:fs';
import path from 'node:path';
import { closePool, query, withTransaction } from '../server/db.js';
import { encryptSecret } from '../server/crypto.js';

const ENCRYPTED_KEYS = new Set(['ZENTRO_API_KEY', 'ZENTRO_WEBHOOK_SECRET']);
const sqlitePath = path.resolve('data/store.sqlite');

async function importFromSqlite() {
  if (!existsSync(sqlitePath)) {
    console.log('No local SQLite file found at data/store.sqlite; nothing to import.');
    return;
  }

  const { DatabaseSync } = await import('node:sqlite');
  const sqlite = new DatabaseSync(sqlitePath);

  const settings = sqlite.prepare('SELECT k, v FROM settings').all();
  const orders = sqlite.prepare('SELECT * FROM orders').all();
  const events = sqlite.prepare('SELECT * FROM events').all();

  await withTransaction(async (client) => {
    for (const s of settings) {
      if (!s.v) continue;
      const isEncrypted = ENCRYPTED_KEYS.has(s.k);
      const val = isEncrypted ? encryptSecret(s.v) : s.v;
      await client.query(
        `INSERT INTO merchant_settings (key, value, is_encrypted, updated_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (key) DO NOTHING`,
        [s.k, val, isEncrypted]
      );
    }

    for (const o of orders) {
      let parsed = {};
      try {
        parsed = JSON.parse(o.body);
      } catch {
        parsed = {};
      }
      const recipient = parsed.recipient || {};
      const parcel = parsed.parcel || {};
      await client.query(
        `INSERT INTO orders (
           ref, token, body,
           recipient_name, recipient_phone, recipient_address, recipient_city,
           destination_type, is_express, total, weight_kg,
           remote_id, tracking, status, fee, days, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
         ON CONFLICT (ref) DO NOTHING`,
        [
          o.ref,
          o.token,
          o.body,
          recipient.name || 'Unknown',
          recipient.phone || '0770000000',
          recipient.address || 'Imported address',
          recipient.city || 'Colombo',
          ['SAME_CITY', 'OTHER_DISTRICT'].includes(parsed.destinationType)
            ? parsed.destinationType
            : 'SAME_CITY',
          Boolean(parsed.isExpress),
          Number(o.total || 0),
          Number(parcel.weightKg || 0.5),
          o.remote_id || null,
          o.tracking || null,
          o.status || 'PENDING',
          o.fee ?? null,
          o.days ?? null,
          o.updated ? new Date(o.updated).toISOString() : null,
        ]
      );
    }

    for (const ev of events) {
      await client.query(
        `INSERT INTO webhook_events (id, event_type, remote_id, status, occurred_at, payload)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [
          ev.id,
          'parcel.status.updated',
          ev.remote_id || '',
          ev.status || 'CREATED',
          ev.occurred ? new Date(ev.occurred).toISOString() : new Date().toISOString(),
          JSON.stringify(ev),
        ]
      );
    }
  });

  const { rows: countOrders } = await query('SELECT COUNT(*)::int AS c FROM orders');
  const { rows: countSettings } = await query('SELECT COUNT(*)::int AS c FROM merchant_settings');
  console.log(
    `SQLite import complete. PostgreSQL now has ${countOrders[0].c} orders and ${countSettings[0].c} settings.`
  );
}

importFromSqlite()
  .then(() => closePool())
  .catch(async (err) => {
    console.error('SQLite import failed:', err.message);
    await closePool();
    process.exit(1);
  });
