-- Seed TechMart product catalog

INSERT INTO products (id, name, category, price, weight, image, active)
VALUES
  ('phone', 'iPhone 16 Pro', 'Phones', 329900, 0.50, '/phone.png', TRUE),
  ('laptop', 'MacBook Pro', 'Laptops', 549900, 3.00, '/laptop.png', TRUE),
  ('buds', 'AirPods Pro', 'Audio', 79900, 0.30, '/buds.png', TRUE),
  ('watch', 'Apple Watch', 'Wearables', 129900, 0.40, '/watch.png', TRUE)
ON CONFLICT (id) DO NOTHING;
