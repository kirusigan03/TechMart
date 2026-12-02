-- Server-backed customer session ownership for secure multi-order & cross-device access

CREATE TABLE IF NOT EXISTS customer_sessions (
  id TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS customer_session_orders (
  session_id TEXT NOT NULL REFERENCES customer_sessions(id) ON DELETE CASCADE,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (session_id, order_id)
);

CREATE INDEX IF NOT EXISTS idx_customer_session_orders_session
  ON customer_session_orders (session_id, added_at DESC);
