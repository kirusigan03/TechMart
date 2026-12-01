-- Expand TechMart catalog to 24 products with descriptions, stock, parcel categories, and order notes

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS stock INTEGER NOT NULL DEFAULT 25;

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS parcel_category TEXT NOT NULL DEFAULT 'Electronics';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'products_stock_nonnegative'
  ) THEN
    ALTER TABLE products ADD CONSTRAINT products_stock_nonnegative CHECK (stock >= 0);
  END IF;
END $$;

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS notes TEXT NOT NULL DEFAULT '';

INSERT INTO products (id, name, category, description, price, weight, stock, parcel_category, image, active)
VALUES
  ('phone', 'iPhone 16 Pro', 'Phones', '6.3-inch Super Retina XDR display, A18 Pro chip, 48MP Fusion camera, Grade 5 titanium frame.', 329900, 0.50, 18, 'Electronics', '/phone.png', TRUE),
  ('galaxy-s25', 'Samsung Galaxy S25 Ultra', 'Phones', '6.9-inch QHD+ Dynamic AMOLED 2X, Snapdragon 8 Elite, 200MP quad camera, integrated S Pen.', 349900, 0.52, 15, 'Electronics', '/products/galaxy-s25.svg', TRUE),
  ('pixel-9-pro', 'Google Pixel 9 Pro', 'Phones', '6.3-inch Super Actua LTPO display, Google Tensor G4, triple pro rear camera with 5x telephoto.', 289900, 0.48, 14, 'Electronics', '/products/pixel-9-pro.jpg', TRUE),

  ('laptop', 'MacBook Pro 14 M4', 'Laptops', '14.2-inch Liquid Retina XDR display, Apple M4 Pro chip, 16GB unified memory, 512GB NVMe SSD.', 549900, 1.60, 12, 'Electronics', '/laptop.png', TRUE),
  ('dell-xps-15', 'Dell XPS 15 OLED', 'Laptops', '15.6-inch 3.5K InfinityEdge OLED touchscreen, Intel Core Ultra 7, 32GB RAM, 1TB PCIe SSD.', 489000, 1.95, 9, 'Electronics', '/products/dell-xps-15.jpg', TRUE),
  ('rog-zephyrus', 'ASUS ROG Zephyrus G14', 'Laptops', '14-inch 120Hz ROG Nebula OLED, AMD Ryzen 9, RTX 4070 graphics, CNC-milled aluminum chassis.', 465000, 1.65, 10, 'Electronics', '/products/rog-zephyrus.jpg', TRUE),

  ('buds', 'AirPods Pro 2', 'Audio', 'Active Noise Cancellation, Adaptive Transparency, Personalized Spatial Audio, USB-C MagSafe charging case.', 79900, 0.30, 35, 'Electronics', '/buds.png', TRUE),
  ('sony-xm5', 'Sony WH-1000XM5', 'Audio', 'Industry-leading multi-microphone noise canceling, 30-hour battery life, crystal-clear hands-free calling.', 104900, 0.55, 28, 'Electronics', '/products/sony-xm5.jpg', TRUE),
  ('bose-qc-ultra', 'Bose QuietComfort Ultra', 'Audio', 'World-class spatialized audio with CustomTune calibration, plush protein-leather ear cushions, 24-hour battery.', 119500, 0.58, 16, 'Electronics', '/products/bose-qc-ultra.jpg', TRUE),

  ('watch', 'Apple Watch Series 10', 'Wearables', 'Thinnest Apple Watch ever with wide-angle OLED display, sleep apnea alerts, fast charging, and swimproof build.', 129900, 0.40, 22, 'Electronics', '/watch.png', TRUE),
  ('watch-ultra', 'Apple Watch Ultra 2', 'Wearables', '49mm aerospace-grade titanium case, 3000-nit sapphire display, dual-frequency GPS, up to 36-hour battery.', 239900, 0.45, 11, 'Electronics', '/products/watch-ultra.jpg', TRUE),
  ('galaxy-watch', 'Samsung Galaxy Watch 7', 'Wearables', 'BioActive sensor for heart rate and body composition, dual-frequency GPS, sapphire crystal glass.', 89900, 0.35, 24, 'Electronics', '/products/galaxy-watch.jpg', TRUE),

  ('ipad-pro', 'iPad Pro 11 M4', 'Tablets', 'Ultra Retina XDR tandem OLED display, Apple M4 silicon, 5.3mm thin aluminum unibody, Apple Pencil Pro support.', 319000, 0.72, 14, 'Electronics', '/products/ipad-pro.jpg', TRUE),
  ('galaxy-tab', 'Samsung Galaxy Tab S10+', 'Tablets', '12.4-inch anti-reflective Dynamic AMOLED 2X display, IP68 water resistance, low-latency S Pen included.', 279000, 0.85, 12, 'Electronics', '/products/galaxy-tab.jpg', TRUE),

  ('sony-a7iv', 'Sony Alpha a7 IV', 'Cameras', '33MP full-frame Exmor R CMOS sensor, 4K 60p 10-bit video, real-time Eye AF, 5-axis in-body stabilization.', 689000, 1.45, 6, 'Fragile', '/products/sony-a7iv.svg', TRUE),
  ('osmo-pocket', 'DJI Osmo Pocket 3', 'Cameras', '1-inch CMOS pocket gimbal camera, 4K 120fps slow motion, rotatable 2-inch OLED touchscreen, 3-axis stabilization.', 169900, 0.42, 19, 'Fragile', '/products/osmo-pocket.jpg', TRUE),

  ('lg-ultrafine', 'LG UltraFine 27" 4K', 'Monitors', '27-inch 4K UHD Nano IPS display, 98% DCI-P3 color gamut, USB-C 90W power delivery, height-adjustable stand.', 184900, 6.20, 8, 'Fragile', '/products/lg-ultrafine.svg', TRUE),
  ('dell-ultrasharp', 'Dell UltraSharp 32" 6K', 'Monitors', '31.5-inch 6K IPS Black panel, built-in 4K HDR webcam, Thunderbolt 4 hub with 140W charging.', 429000, 9.40, 5, 'Fragile', '/products/dell-ultrasharp.svg', TRUE),

  ('keychron-q1', 'Keychron Q1 Pro Mechanical', 'Keyboards', '75% CNC aluminum wireless mechanical keyboard, hot-swappable tactile switches, programmable rotary knob, QMK/VIA.', 58900, 1.75, 20, 'Accessories', '/products/keychron-q1.svg', TRUE),
  ('mx-keys', 'Logitech MX Keys S', 'Keyboards', 'Low-profile spherically dished keys, smart backlighting, multi-device Flow pairing across macOS and Windows.', 36900, 0.95, 30, 'Accessories', '/products/mx-keys.svg', TRUE),

  ('dualsense-edge', 'DualSense Edge Pro Controller', 'Gaming', 'Customizable pro wireless controller with remappable back paddles, adjustable trigger stops, and replaceable stick modules.', 64900, 0.65, 18, 'Accessories', '/products/dualsense-edge.svg', TRUE),
  ('gpx-superlight', 'Logitech G Pro X Superlight 2', 'Gaming', '60g ultralight wireless esports mouse, HERO 2 44K DPI optical sensor, LIGHTFORCE hybrid switches.', 48500, 0.32, 26, 'Accessories', '/products/gpx-superlight.svg', TRUE),

  ('anker-gan', 'Anker Prime 100W GaN Charger', 'Chargers', 'Compact 3-port GaN wall charger (2x USB-C, 1x USB-A) with ActiveShield 2.0 thermal protection and foldable prongs.', 22900, 0.28, 45, 'Accessories', '/products/anker-gan.svg', TRUE),
  ('belkin-magsafe', 'Belkin MagSafe 3-in-1 Stand', 'Chargers', 'Qi2 15W fast wireless charging stand for iPhone, Apple Watch fast charge puck, and AirPods wireless pad.', 42500, 0.62, 25, 'Accessories', '/products/belkin-magsafe.svg', TRUE)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  category = EXCLUDED.category,
  description = EXCLUDED.description,
  price = EXCLUDED.price,
  weight = EXCLUDED.weight,
  stock = EXCLUDED.stock,
  parcel_category = EXCLUDED.parcel_category,
  image = EXCLUDED.image,
  active = TRUE;
