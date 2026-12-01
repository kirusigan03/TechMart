-- Separate order, payment, and delivery states, add delivery status history and durable pending webhook tracking

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS order_status TEXT NOT NULL DEFAULT 'PLACED';

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'COD_PENDING';

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS delivery_provider TEXT NOT NULL DEFAULT 'SwiftDrop';

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS delivery_booking_state TEXT NOT NULL DEFAULT 'PENDING';

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS delivery_status TEXT;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS delivery_error TEXT;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS last_webhook_at TIMESTAMPTZ;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'LKR';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_delivery_booking_state_check'
  ) THEN
    ALTER TABLE orders
      ADD CONSTRAINT orders_delivery_booking_state_check
      CHECK (delivery_booking_state IN ('PENDING', 'BOOKED', 'FAILED'));
  END IF;
END $$;

-- Backfill existing orders cleanly without fabricating tracking references
UPDATE orders
SET
  delivery_booking_state = CASE
    WHEN remote_id IS NOT NULL THEN 'BOOKED'
    ELSE 'PENDING'
  END,
  delivery_status = CASE
    WHEN remote_id IS NOT NULL AND delivery_status IS NULL THEN status
    ELSE delivery_status
  END,
  payment_status = CASE
    WHEN status = 'DELIVERED' THEN 'PAID'
    ELSE 'COD_PENDING'
  END,
  order_status = CASE
    WHEN status = 'DELIVERED' THEN 'FULFILLED'
    WHEN remote_id IS NOT NULL THEN 'CONFIRMED'
    ELSE 'PLACED'
  END
WHERE delivery_status IS NULL OR (remote_id IS NOT NULL AND delivery_booking_state = 'PENDING');

ALTER TABLE webhook_events
  ADD COLUMN IF NOT EXISTS tracking_ref TEXT;

ALTER TABLE webhook_events
  ADD COLUMN IF NOT EXISTS applied BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE webhook_events
  ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE webhook_events
  ADD COLUMN IF NOT EXISTS order_ref TEXT;

CREATE INDEX IF NOT EXISTS idx_webhook_events_pending_remote
  ON webhook_events (remote_id, occurred_at ASC)
  WHERE applied = FALSE AND is_test = FALSE;

CREATE INDEX IF NOT EXISTS idx_webhook_events_pending_tracking
  ON webhook_events (tracking_ref, occurred_at ASC)
  WHERE applied = FALSE AND is_test = FALSE AND tracking_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS delivery_status_history (
  id BIGSERIAL PRIMARY KEY,
  order_id BIGINT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('BOOKING', 'WEBHOOK', 'API_SYNC')),
  event_id TEXT,
  actor_role TEXT,
  failure_reason TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (order_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_delivery_status_history_order
  ON delivery_status_history (order_id, occurred_at ASC, id ASC);
