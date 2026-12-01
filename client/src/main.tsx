import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

type Product = {
  id: string;
  name: string;
  category: string;
  description: string;
  price: number;
  weight: number;
  stock: number;
  parcelCategory: string;
  image: string;
};

type OrderItem = {
  id: string;
  name: string;
  price: number;
  weight: number;
  qty: number;
  lineTotal: number;
  image: string | null;
};

type Order = {
  ref: string;
  tracking: string | null;
  status: string;
  total: number;
  fee: number | null;
  days: number | null;
  notes?: string;
  recipientName?: string;
  recipientCity?: string;
  destinationType?: 'SAME_CITY' | 'OTHER_DISTRICT';
  isExpress?: boolean;
  weightKg?: number;
  createdAt?: string;
  updatedAt?: string | null;
  items?: OrderItem[];
};

type Saved = { ref: string; token: string };

type AdminSettings = {
  baseUrl: string;
  hasKey: boolean;
  hasSecret: boolean;
  webhookUrl: string;
  webhookUrlValid: boolean;
  webhookUrlNote: string | null;
  connectionStatus: 'unverified' | 'verified' | 'failed';
  lastVerifiedAt: string | null;
  lastConnectionError: string | null;
  webhookStatus:
    | 'Not configured'
    | 'Configured'
    | 'Waiting for first event'
    | 'Verified'
    | 'Failed';
  lastWebhookAt: string | null;
  lastWebhookError: string | null;
};

type WebhookEventRow = {
  id: string;
  eventType: string;
  remote_id: string;
  status: string;
  occurred: string;
};

type AdminOrderRow = {
  ref: string;
  remote_id: string | null;
  tracking: string | null;
  status: string;
  total: number;
  fee: number | null;
};

type DeliveryDraft = {
  name: string;
  phone: string;
  address: string;
  city: string;
  destinationType: 'SAME_CITY' | 'OTHER_DISTRICT';
  isExpress: boolean;
  notes: string;
};

type Page = 'shop' | 'product' | 'cart' | 'checkout' | 'confirmation' | 'orders' | 'admin';

const TIMELINE_STEPS = [
  'CREATED',
  'PICKED_UP',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
] as const;

const money = (n: number) => 'Rs. ' + Math.round(n).toLocaleString('en-LK');
const fmtDate = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleString('en-LK') : '—';

async function api<T>(
  url: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<T> {
  const r = await fetch('/api' + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let d: Record<string, unknown> = {};
  try {
    d = (await r.json()) as Record<string, unknown>;
  } catch {
    d = { message: `HTTP ${r.status}` };
  }
  if (!r.ok) {
    const msg = typeof d.message === 'string' ? d.message : `Request failed (${r.status})`;
    const details = d.details ? ' — ' + JSON.stringify(d.details) : '';
    throw new Error(msg + details);
  }
  return d as T;
}

function readStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function App() {
  const [products, setProducts] = useState<Product[]>([]);
  const [category, setCategory] = useState('All');
  const [search, setSearch] = useState('');
  const [cart, setCart] = useState<Record<string, number>>(() =>
    readStorage<Record<string, number>>('techmart-cart', {})
  );
  const [page, setPage] = useState<Page>('shop');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailQty, setDetailQty] = useState(1);

  const [notice, setNotice] = useState<{ kind: 'info' | 'error' | 'success'; text: string } | null>(
    null
  );
  const [busy, setBusy] = useState(false);
  const submitLock = useRef(false);

  const [checkoutStep, setCheckoutStep] = useState<'details' | 'review'>('details');
  const [draft, setDraft] = useState<DeliveryDraft>({
    name: '',
    phone: '',
    address: '',
    city: '',
    destinationType: 'SAME_CITY',
    isExpress: false,
    notes: '',
  });
  const [confirmedOrder, setConfirmedOrder] = useState<Order | null>(null);

  const [orders, setOrders] = useState<Order[]>([]);
  const [saved, setSaved] = useState<Saved[]>(() => readStorage<Saved[]>('techmart-orders', []));
  const [pending, setPending] = useState<Saved | null>(() =>
    readStorage<Saved | null>('techmart-pending', null)
  );

  const [auth, setAuth] = useState('');
  const [settingsData, setSettingsData] = useState<AdminSettings | null>(null);
  const [base, setBase] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [secret, setSecret] = useState('');
  const [events, setEvents] = useState<WebhookEventRow[]>([]);
  const [adminOrders, setAdminOrders] = useState<AdminOrderRow[]>([]);

  useEffect(() => {
    try {
      localStorage.setItem('techmart-cart', JSON.stringify(cart));
    } catch {
      // ignore storage quota errors
    }
  }, [cart]);

  useEffect(() => {
    api<Product[]>('/products')
      .then(setProducts)
      .catch((e) => setNotice({ kind: 'error', text: (e as Error).message }));
  }, []);

  const refreshOrders = async () => {
    if (!saved.length) {
      setOrders([]);
      return;
    }
    const results = await Promise.allSettled(
      saved.map((s) =>
        api<Order>('/orders/' + s.ref, 'GET', undefined, { 'X-Order-Token': s.token })
      )
    );
    setOrders(results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : [])));
  };

  useEffect(() => {
    if (page !== 'orders') return;
    void refreshOrders();
    const t = setInterval(() => void refreshOrders(), 5000);
    return () => clearInterval(t);
  }, [page, saved]);

  const categories = useMemo(() => {
    const unique = Array.from(new Set(products.map((p) => p.category)));
    return ['All', ...unique];
  }, [products]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return products.filter((p) => {
      const catMatch = category === 'All' || p.category === category;
      if (!catMatch) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q)
      );
    });
  }, [products, category, search]);

  const cartItems = useMemo(
    () =>
      products
        .filter((p) => (cart[p.id] || 0) > 0)
        .map((p) => ({ product: p, qty: cart[p.id] })),
    [products, cart]
  );

  const count = useMemo(() => Object.values(cart).reduce((a, b) => a + b, 0), [cart]);
  const subtotal = useMemo(
    () => cartItems.reduce((sum, x) => sum + x.product.price * x.qty, 0),
    [cartItems]
  );
  const totalWeight = useMemo(
    () =>
      Number(
        cartItems.reduce((sum, x) => sum + x.product.weight * x.qty, 0).toFixed(2)
      ),
    [cartItems]
  );
  const parcelSize = totalWeight > 5 ? 'LARGE' : totalWeight > 1.5 ? 'MEDIUM' : 'SMALL';
  const hasStockIssue = cartItems.some((x) => x.qty > x.product.stock || x.product.stock <= 0);
  const exceedsWeight = totalWeight > 20;

  const selectedProduct = useMemo(
    () => products.find((p) => p.id === selectedId) || null,
    [products, selectedId]
  );

  const go = (nextPage: Page) => {
    setPage(nextPage);
    setNotice(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openCategory = (cat: string) => {
    setCategory(cat);
    setSearch('');
    go('shop');
    setTimeout(() => {
      document.getElementById('catalog')?.scrollIntoView({ behavior: 'smooth' });
    }, 60);
  };

  const openProduct = (p: Product) => {
    setSelectedId(p.id);
    setDetailQty(1);
    go('product');
  };

  const setQty = (product: Product, nextQty: number) => {
    const maxAllowed = Math.min(10, Math.max(0, product.stock));
    const clamped = Math.max(0, Math.min(maxAllowed, nextQty));
    setCart((prev) => {
      const copy = { ...prev };
      if (clamped <= 0) delete copy[product.id];
      else copy[product.id] = clamped;
      return copy;
    });
  };

  const addToCart = (product: Product, qtyToAdd = 1) => {
    if (product.stock <= 0) {
      setNotice({ kind: 'error', text: `${product.name} is currently out of stock.` });
      return;
    }
    const current = cart[product.id] || 0;
    const next = Math.min(Math.min(10, product.stock), current + qtyToAdd);
    setQty(product, next);
    setNotice({ kind: 'success', text: `Added ${product.name} to your cart.` });
  };

  const buyNow = (product: Product, qtyToAdd = 1) => {
    if (product.stock <= 0) {
      setNotice({ kind: 'error', text: `${product.name} is currently out of stock.` });
      return;
    }
    const maxAllowed = Math.min(10, product.stock);
    const clamped = Math.max(1, Math.min(maxAllowed, qtyToAdd));
    setCart((prev) => ({ ...prev, [product.id]: clamped }));
    setCheckoutStep('details');
    go('checkout');
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setNotice({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const authHeaders = { Authorization: 'Bearer ' + auth };

  const loadSettings = async (tokenValue: string) => {
    const d = await api<AdminSettings>('/admin/settings', 'GET', undefined, {
      Authorization: 'Bearer ' + tokenValue,
    });
    setSettingsData(d);
    setBase(d.baseUrl);
  };

  const handleReviewContinue = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!e.currentTarget.reportValidity()) return;
    if (!cartItems.length) {
      setNotice({ kind: 'error', text: 'Your shopping bag is empty.' });
      return;
    }
    if (hasStockIssue) {
      setNotice({ kind: 'error', text: 'Adjust quantities for out-of-stock items before continuing.' });
      return;
    }
    if (exceedsWeight) {
      setNotice({ kind: 'error', text: 'Total parcel weight exceeds the 20 kg SwiftDrop limit.' });
      return;
    }
    setNotice(null);
    setCheckoutStep('review');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const placeOrder = async () => {
    if (submitLock.current || busy) return;
    submitLock.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const refToken = pending || {
        ref: 'TM-' + crypto.randomUUID(),
        token: crypto.randomUUID(),
      };
      setPending(refToken);
      localStorage.setItem('techmart-pending', JSON.stringify(refToken));

      const order = await api<Order>('/orders', 'POST', {
        ...draft,
        ...refToken,
        items: cartItems.map((x) => ({ id: x.product.id, qty: x.qty })),
      });

      const nextSaved = [...saved.filter((x) => x.ref !== refToken.ref), refToken];
      setSaved(nextSaved);
      localStorage.setItem('techmart-orders', JSON.stringify(nextSaved));
      localStorage.removeItem('techmart-pending');
      setPending(null);
      setCart({});
      setCheckoutStep('details');
      setConfirmedOrder(order);
      setPage('confirmation');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      // Refresh catalog stock
      api<Product[]>('/products').then(setProducts).catch(() => {});
    } catch (e) {
      setNotice({ kind: 'error', text: (e as Error).message });
    } finally {
      submitLock.current = false;
      setBusy(false);
    }
  };

  return (
    <>
      <header>
        <button className="brand" onClick={() => go('shop')}>
          Tech<span>Mart.</span>
        </button>
        <nav aria-label="Main navigation">
          <button className={page === 'shop' ? 'nav-active' : ''} onClick={() => go('shop')}>
            Discover
          </button>
          <button className={page === 'orders' ? 'nav-active' : ''} onClick={() => go('orders')}>
            Track orders
          </button>
          <button className={page === 'admin' ? 'nav-active' : ''} onClick={() => go('admin')}>
            Merchant settings
          </button>
        </nav>
        <button
          className="primary cart-pill"
          onClick={() => go('cart')}
          aria-label={`Shopping cart with ${count} items`}
        >
          🛒 Cart · {count}
        </button>
      </header>

      <main>
        {notice && (
          <div className={`notice notice-${notice.kind}`} role="status">
            <span>{notice.text}</span>
            <button
              className="notice-close"
              onClick={() => setNotice(null)}
              aria-label="Dismiss notification"
            >
              ×
            </button>
          </div>
        )}

        {page === 'shop' && (
          <>
            <section className="hero">
              <div className="hero-copy">
                <span className="eyebrow">THE NEXT GENERATION OF TECH</span>
                <h1>
                  Upgrade your
                  <br />
                  everyday<span>.</span>
                </h1>
                <p>
                  Curated flagship smartphones, laptops, studio audio, monitors, and creator gear.
                  Delivered across Sri Lanka with SwiftDrop.
                </p>
                <div className="hero-actions">
                  <button
                    className="primary"
                    onClick={() =>
                      document.getElementById('catalog')?.scrollIntoView({ behavior: 'smooth' })
                    }
                  >
                    Explore collection ↗
                  </button>
                  <button className="ghost" onClick={() => go('orders')}>
                    Track parcel
                  </button>
                </div>
                <div className="delivery">✦ Delivery powered by SwiftDrop · Cash on Delivery</div>
              </div>
              <div className="hero-visual">
                <img className="hero-main-img" src="/hero.png" alt="TechMart flagship electronics" />
                <img
                  className="hero-float hero-float-1"
                  src="/phone.png"
                  alt=""
                  aria-hidden="true"
                />
                <img
                  className="hero-float hero-float-2"
                  src="/buds.png"
                  alt=""
                  aria-hidden="true"
                />
                <img
                  className="hero-float hero-float-3"
                  src="/watch.png"
                  alt=""
                  aria-hidden="true"
                />
              </div>
            </section>

            <section id="catalog">
              <div className="sectionhead">
                <div>
                  <span className="eyebrow">CURATED FOR YOU · {filteredProducts.length} ITEMS</span>
                  <h2>Find your next favorite.</h2>
                </div>
                <input
                  type="search"
                  placeholder="Search phones, laptops, monitors…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  aria-label="Search electronics catalog"
                />
              </div>

              <div className="chips" role="tablist" aria-label="Product categories">
                {categories.map((c) => (
                  <button
                    key={c}
                    className={category === c ? 'active' : ''}
                    onClick={() => setCategory(c)}
                  >
                    {c}
                  </button>
                ))}
              </div>

              {filteredProducts.length === 0 ? (
                <div className="panel empty-state">
                  <h3>No matching products found</h3>
                  <p>Try clearing your search or selecting another category.</p>
                  <button
                    className="primary"
                    onClick={() => {
                      setCategory('All');
                      setSearch('');
                    }}
                  >
                    Reset filters
                  </button>
                </div>
              ) : (
                <div className="products">
                  {filteredProducts.map((p) => (
                    <article className="product-card" key={p.id}>
                      <button
                        type="button"
                        className="productimage"
                        onClick={() => openProduct(p)}
                        aria-label={`View details for ${p.name}`}
                      >
                        <img src={p.image} alt={p.name} loading="lazy" />
                      </button>
                      <div className="product-meta">
                        <small>{p.category}</small>
                        <small className={p.stock > 0 ? 'stock-ok' : 'stock-out'}>
                          {p.stock > 0 ? `${p.stock} in stock` : 'Out of stock'}
                        </small>
                      </div>
                      <h3>
                        <button
                          type="button"
                          className="card-title-btn"
                          onClick={() => openProduct(p)}
                        >
                          {p.name}
                        </button>
                      </h3>
                      <p className="card-desc">{p.description}</p>
                      <div className="price">
                        <strong>{money(p.price)}</strong>
                        <div className="card-actions">
                          <button type="button" onClick={() => openProduct(p)}>
                            Details
                          </button>
                          <button
                            type="button"
                            className="primary"
                            disabled={p.stock <= 0}
                            onClick={() => addToCart(p, 1)}
                          >
                            + Add
                          </button>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          </>
        )}

        {page === 'product' && selectedProduct && (
          <section className="panel product-detail">
            <button className="back-link" onClick={() => go('shop')}>
              ← Back to catalog
            </button>
            <div className="detail-grid">
              <div className="detail-image">
                <img src={selectedProduct.image} alt={selectedProduct.name} />
              </div>
              <div className="detail-info">
                <span className="eyebrow">{selectedProduct.category.toUpperCase()}</span>
                <h2>{selectedProduct.name}</h2>
                <div className="detail-price">{money(selectedProduct.price)}</div>
                <p className="detail-desc">{selectedProduct.description}</p>
                <div className="detail-specs">
                  <div>
                    <span>Availability</span>
                    <strong>
                      {selectedProduct.stock > 0
                        ? `${selectedProduct.stock} units in stock`
                        : 'Out of stock'}
                    </strong>
                  </div>
                  <div>
                    <span>Parcel Weight</span>
                    <strong>{selectedProduct.weight.toFixed(2)} kg</strong>
                  </div>
                  <div>
                    <span>Delivery Category</span>
                    <strong>{selectedProduct.parcelCategory}</strong>
                  </div>
                  <div>
                    <span>Payment</span>
                    <strong>Cash on Delivery</strong>
                  </div>
                </div>
                <div className="detail-controls">
                  <div className="qty-stepper">
                    <button
                      type="button"
                      onClick={() => setDetailQty((q) => Math.max(1, q - 1))}
                      aria-label="Decrease quantity"
                    >
                      −
                    </button>
                    <span>{detailQty}</span>
                    <button
                      type="button"
                      onClick={() =>
                        setDetailQty((q) =>
                          Math.min(Math.min(10, Math.max(1, selectedProduct.stock)), q + 1)
                        )
                      }
                      aria-label="Increase quantity"
                    >
                      +
                    </button>
                  </div>
                  <button
                    type="button"
                    disabled={selectedProduct.stock <= 0}
                    onClick={() => addToCart(selectedProduct, detailQty)}
                  >
                    Add to Cart
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={selectedProduct.stock <= 0}
                    onClick={() => buyNow(selectedProduct, detailQty)}
                  >
                    Buy Now
                  </button>
                </div>
              </div>
            </div>
          </section>
        )}

        {page === 'cart' && (
          <section className="panel">
            <div className="panel-head">
              <h2>Your shopping bag</h2>
              {count > 0 && <span className="status">{count} items · {totalWeight} kg</span>}
            </div>
            {!cartItems.length ? (
              <div className="empty-state">
                <p>Your cart is empty.</p>
                <button className="primary" onClick={() => go('shop')}>
                  Browse electronics
                </button>
              </div>
            ) : (
              <>
                {cartItems.map(({ product, qty }) => (
                  <div className="line" key={product.id}>
                    <img src={product.image} alt={product.name} />
                    <div>
                      <strong>{product.name}</strong>
                      <p>
                        {money(product.price)} · {(product.weight * qty).toFixed(2)} kg
                        {qty > product.stock && (
                          <span className="stock-warn"> · Only {product.stock} left</span>
                        )}
                      </p>
                    </div>
                    <div className="qty-stepper">
                      <button
                        type="button"
                        onClick={() => setQty(product, qty - 1)}
                        aria-label={`Decrease ${product.name}`}
                      >
                        −
                      </button>
                      <span>{qty}</span>
                      <button
                        type="button"
                        disabled={qty >= Math.min(10, product.stock)}
                        onClick={() => setQty(product, qty + 1)}
                        aria-label={`Increase ${product.name}`}
                      >
                        +
                      </button>
                    </div>
                    <div className="line-total">{money(product.price * qty)}</div>
                    <button
                      type="button"
                      className="remove-btn"
                      onClick={() => setQty(product, 0)}
                      aria-label={`Remove ${product.name}`}
                    >
                      Remove
                    </button>
                  </div>
                ))}

                <div className="cart-summary">
                  <div>
                    <span>Products Subtotal</span>
                    <strong>{money(subtotal)}</strong>
                  </div>
                  <div>
                    <span>Total Parcel Weight</span>
                    <strong>
                      {totalWeight} kg ({parcelSize})
                    </strong>
                  </div>
                  <div>
                    <span>Delivery Fee</span>
                    <span>Calculated by SwiftDrop at checkout</span>
                  </div>
                </div>

                {exceedsWeight && (
                  <p className="notice notice-error">
                    Total parcel weight ({totalWeight} kg) exceeds the 20 kg SwiftDrop limit. Please
                    split into separate orders.
                  </p>
                )}

                <div className="checkout-actions">
                  <button type="button" onClick={() => go('shop')}>
                    Continue shopping
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={!cartItems.length || hasStockIssue || exceedsWeight}
                    onClick={() => {
                      setCheckoutStep('details');
                      go('checkout');
                    }}
                  >
                    Continue to checkout
                  </button>
                </div>
              </>
            )}
          </section>
        )}

        {page === 'checkout' && (
          <section className="panel">
            <div className="checkout-stepper">
              <span className={checkoutStep === 'details' ? 'step-active' : 'step-done'}>
                1. Delivery Details
              </span>
              <span className={checkoutStep === 'review' ? 'step-active' : ''}>
                2. Order Review & Place Order
              </span>
            </div>

            {!cartItems.length ? (
              <div className="empty-state">
                <p>Your cart is empty. Add items before checking out.</p>
                <button className="primary" onClick={() => go('shop')}>
                  Browse products
                </button>
              </div>
            ) : checkoutStep === 'details' ? (
              <>
                <h2>Delivery details</h2>
                <p className="muted">
                  Cash on delivery · Delivery fee is calculated by SwiftDrop when the parcel is
                  registered.
                </p>
                <form onSubmit={handleReviewContinue}>
                  <label>
                    Full name
                    <input
                      name="name"
                      required
                      maxLength={100}
                      value={draft.name}
                      onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                      placeholder="Kamal Perera"
                    />
                  </label>
                  <label>
                    Phone number (Sri Lanka)
                    <input
                      name="phone"
                      required
                      pattern="(\+94|0)[0-9]{9}"
                      placeholder="0771234567"
                      value={draft.phone}
                      onChange={(e) => setDraft({ ...draft, phone: e.target.value })}
                    />
                  </label>
                  <label>
                    Delivery address
                    <textarea
                      name="address"
                      required
                      minLength={8}
                      maxLength={255}
                      rows={3}
                      value={draft.address}
                      onChange={(e) => setDraft({ ...draft, address: e.target.value })}
                      placeholder="45 Galle Road, Dehiwala"
                    />
                  </label>
                  <div className="form-row">
                    <label>
                      City
                      <input
                        name="city"
                        required
                        maxLength={100}
                        value={draft.city}
                        onChange={(e) => setDraft({ ...draft, city: e.target.value })}
                        placeholder="Colombo"
                      />
                    </label>
                    <label>
                      Destination
                      <select
                        name="destinationType"
                        value={draft.destinationType}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            destinationType: e.target.value as 'SAME_CITY' | 'OTHER_DISTRICT',
                          })
                        }
                      >
                        <option value="SAME_CITY">Same city</option>
                        <option value="OTHER_DISTRICT">Other district</option>
                      </select>
                    </label>
                  </div>
                  <label>
                    Delivery notes (optional)
                    <textarea
                      name="notes"
                      maxLength={500}
                      rows={2}
                      value={draft.notes}
                      onChange={(e) => setDraft({ ...draft, notes: e.target.value })}
                      placeholder="Call upon arrival at gate"
                    />
                  </label>
                  <label className="check">
                    <input
                      type="checkbox"
                      name="isExpress"
                      checked={draft.isExpress}
                      onChange={(e) => setDraft({ ...draft, isExpress: e.target.checked })}
                    />
                    <span>Express priority delivery (where supported by SwiftDrop)</span>
                  </label>

                  <div className="cart-summary">
                    <div>
                      <span>Items ({count})</span>
                      <strong>{money(subtotal)}</strong>
                    </div>
                    <div>
                      <span>Parcel Weight / Size</span>
                      <strong>
                        {totalWeight} kg · {parcelSize}
                      </strong>
                    </div>
                    <div>
                      <span>Payment Method</span>
                      <strong>Cash on Delivery</strong>
                    </div>
                  </div>

                  <div className="checkout-actions">
                    <button type="button" onClick={() => go('cart')}>
                      ← Back to cart
                    </button>
                    <button type="submit" className="primary">
                      Review order →
                    </button>
                  </div>
                </form>
              </>
            ) : (
              <>
                <h2>Review your order</h2>
                <p className="muted">
                  Confirm your items and delivery details before submitting to SwiftDrop.
                </p>

                <div className="review-box">
                  <h3>Items ({count})</h3>
                  {cartItems.map(({ product, qty }) => (
                    <div className="review-item" key={product.id}>
                      <img src={product.image} alt={product.name} />
                      <div>
                        <strong>{product.name}</strong>
                        <small>
                          Qty {qty} × {money(product.price)}
                        </small>
                      </div>
                      <strong>{money(product.price * qty)}</strong>
                    </div>
                  ))}
                </div>

                <div className="review-box">
                  <h3>Recipient & Parcel</h3>
                  <p>
                    <strong>{draft.name}</strong> · {draft.phone}
                  </p>
                  <p>
                    {draft.address}, {draft.city}
                  </p>
                  <p>
                    Destination:{' '}
                    {draft.destinationType === 'SAME_CITY' ? 'Same city' : 'Other district'} · Speed:{' '}
                    {draft.isExpress ? 'Express' : 'Standard'} · Payment: Cash on Delivery
                  </p>
                  <p>
                    Parcel: {totalWeight} kg ({parcelSize})
                    {draft.notes ? ` · Notes: ${draft.notes}` : ''}
                  </p>
                </div>

                <div className="cart-summary">
                  <div>
                    <span>Products Subtotal</span>
                    <strong>{money(subtotal)}</strong>
                  </div>
                  <div>
                    <span>SwiftDrop Delivery Fee</span>
                    <span>Calculated live on placement</span>
                  </div>
                </div>

                {pending && (
                  <p className="notice notice-info">
                    Pending reference <code>{pending.ref}</code> will be reused safely to prevent
                    duplicate orders.
                  </p>
                )}

                <div className="checkout-actions">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setCheckoutStep('details')}
                  >
                    ← Edit delivery details
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !cartItems.length}
                    onClick={() => void placeOrder()}
                  >
                    {busy ? 'Placing order with SwiftDrop…' : `Place Order · ${money(subtotal)}`}
                  </button>
                </div>
              </>
            )}
          </section>
        )}

        {page === 'confirmation' && confirmedOrder && (
          <section className="panel confirmation-panel">
            <span className="eyebrow">ORDER CONFIRMED</span>
            <h2>Thank you! Your parcel is registered.</h2>
            <p className="muted">
              Order <strong>{confirmedOrder.ref}</strong> has been created in TechMart and
              dispatched to SwiftDrop.
            </p>
            <div className="cart-summary">
              <div>
                <span>SwiftDrop Tracking Ref</span>
                <strong>{confirmedOrder.tracking || 'Pending'}</strong>
              </div>
              <div>
                <span>Parcel Status</span>
                <span className="status">{confirmedOrder.status}</span>
              </div>
              <div>
                <span>Products Subtotal</span>
                <strong>{money(confirmedOrder.total)}</strong>
              </div>
              <div>
                <span>SwiftDrop Delivery Fee</span>
                <strong>
                  {confirmedOrder.fee == null ? 'Pending from courier' : money(confirmedOrder.fee)}
                </strong>
              </div>
              <div>
                <span>Total Cash on Delivery</span>
                <strong>
                  {confirmedOrder.fee == null
                    ? `${money(confirmedOrder.total)} + delivery fee`
                    : money(confirmedOrder.total + confirmedOrder.fee)}
                </strong>
              </div>
              <div>
                <span>Estimated Delivery</span>
                <strong>
                  {confirmedOrder.days != null
                    ? `${confirmedOrder.days} ${confirmedOrder.days === 1 ? 'day' : 'days'}`
                    : 'To be confirmed'}
                </strong>
              </div>
            </div>
            <div className="checkout-actions">
              <button className="primary" onClick={() => go('orders')}>
                Track Order
              </button>
              <button onClick={() => go('shop')}>Continue Shopping</button>
            </div>
          </section>
        )}

        {page === 'orders' && (
          <section className="panel">
            <div className="panel-head">
              <div>
                <h2>Track your orders</h2>
                <p className="muted">Automatically refreshes every 5 seconds from Supabase.</p>
              </div>
              <button disabled={busy} onClick={() => void run(refreshOrders)}>
                {busy ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
            {!orders.length ? (
              <div className="empty-state">
                <p>No orders available on this browser yet.</p>
                <button className="primary" onClick={() => go('shop')}>
                  Start shopping
                </button>
              </div>
            ) : (
              orders.map((o) => {
                const activeIdx = TIMELINE_STEPS.indexOf(
                  o.status as (typeof TIMELINE_STEPS)[number]
                );
                return (
                  <article key={o.ref}>
                    <div className="order-card-head">
                      <div>
                        <small>{o.ref}</small>
                        <h3>{o.tracking || 'Awaiting SwiftDrop tracking reference'}</h3>
                      </div>
                      <span className="status">{o.status}</span>
                    </div>
                    <p className="muted">
                      Products: <strong>{money(o.total)}</strong> · Delivery fee:{' '}
                      <strong>{o.fee == null ? 'Pending' : money(o.fee)}</strong> · ETA:{' '}
                      <strong>{o.days ?? '—'} days</strong>
                      {o.recipientName ? ` · Recipient: ${o.recipientName}` : ''}
                      {o.recipientCity ? ` (${o.recipientCity})` : ''}
                    </p>
                    {o.items && o.items.length > 0 && (
                      <div className="order-items-mini">
                        {o.items.map((item) => (
                          <span key={item.id}>
                            {item.qty}× {item.name}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="steps">
                      {TIMELINE_STEPS.map((s, i) => (
                        <span key={s} className={i <= activeIdx ? 'done' : ''}>
                          {s.replaceAll('_', ' ')}
                        </span>
                      ))}
                    </div>
                  </article>
                );
              })
            )}
          </section>
        )}

        {page === 'admin' && (
          <section className="panel">
            <h2>Merchant settings</h2>
            {!auth ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const password = new FormData(e.currentTarget).get('password');
                  void run(async () => {
                    const d = await api<{ token: string }>('/admin/login', 'POST', { password });
                    setAuth(d.token);
                    await loadSettings(d.token);
                  });
                }}
              >
                <label>
                  Admin password
                  <input name="password" type="password" required />
                </label>
                <button className="primary" disabled={busy}>
                  {busy ? 'Signing in…' : 'Sign in'}
                </button>
              </form>
            ) : (
              <>
                {settingsData && (
                  <div className="status-grid">
                    <div className="status-card">
                      <small>SwiftDrop Merchant API</small>
                      <strong
                        className={`badge badge-${
                          settingsData.connectionStatus === 'verified'
                            ? 'ok'
                            : settingsData.connectionStatus === 'failed'
                            ? 'err'
                            : 'warn'
                        }`}
                      >
                        {settingsData.connectionStatus === 'verified'
                          ? 'Verified'
                          : settingsData.connectionStatus === 'failed'
                          ? 'Failed'
                          : 'Unverified'}
                      </strong>
                      <small>
                        API Key: {settingsData.hasKey ? 'Encrypted & Saved' : 'Missing'} · Last
                        verified: {fmtDate(settingsData.lastVerifiedAt)}
                      </small>
                      {settingsData.lastConnectionError && (
                        <small className="err-text">{settingsData.lastConnectionError}</small>
                      )}
                    </div>

                    <div className="status-card">
                      <small>Webhook Delivery</small>
                      <strong
                        className={`badge badge-${
                          settingsData.webhookStatus === 'Verified'
                            ? 'ok'
                            : settingsData.webhookStatus === 'Failed'
                            ? 'err'
                            : 'warn'
                        }`}
                      >
                        {settingsData.webhookStatus}
                      </strong>
                      <small>
                        Secret: {settingsData.hasSecret ? 'Encrypted & Saved' : 'Missing'} · Last
                        event: {fmtDate(settingsData.lastWebhookAt)}
                      </small>
                      {settingsData.webhookUrlNote && (
                        <small className="muted">{settingsData.webhookUrlNote}</small>
                      )}
                      {settingsData.lastWebhookError && (
                        <small className="err-text">{settingsData.lastWebhookError}</small>
                      )}
                    </div>
                  </div>
                )}

                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void run(async () => {
                      const res = await api<{ message: string; settings: AdminSettings }>(
                        '/admin/settings',
                        'POST',
                        { baseUrl: base, key: apiKey, secret },
                        authHeaders
                      );
                      setApiKey('');
                      setSecret('');
                      setSettingsData(res.settings);
                      setBase(res.settings.baseUrl);
                      setNotice({ kind: 'info', text: res.message });
                    });
                  }}
                >
                  <label>
                    SwiftDrop gateway URL (HTTPS only)
                    <input
                      value={base}
                      onChange={(e) => setBase(e.target.value)}
                      required
                      placeholder="https://..."
                    />
                  </label>
                  <label>
                    Merchant API key
                    <input
                      type="password"
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      placeholder="zn_live_… (leave blank to keep encrypted key)"
                    />
                  </label>
                  <label>
                    Webhook signing secret
                    <input
                      type="password"
                      value={secret}
                      onChange={(e) => setSecret(e.target.value)}
                      placeholder="whsec_… (leave blank to keep encrypted secret)"
                    />
                  </label>
                  <label>
                    Production webhook receiver URL
                    <input
                      readOnly
                      value={
                        settingsData?.webhookUrl ||
                        'Configure PUBLIC_URL or deploy to Vercel for HTTPS webhook URL'
                      }
                    />
                  </label>
                  <button className="primary" disabled={busy}>
                    {busy ? 'Saving…' : 'Save integration'}
                  </button>
                </form>

                <div className="chips">
                  <button
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        const res = await api<{ verified: boolean; message: string }>(
                          '/admin/test',
                          'GET',
                          undefined,
                          authHeaders
                        );
                        await loadSettings(auth);
                        setNotice({
                          kind: res.verified ? 'success' : 'error',
                          text: res.message,
                        });
                      })
                    }
                  >
                    Test connection
                  </button>
                  <button
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        const [evs, ords] = await Promise.all([
                          api<WebhookEventRow[]>('/admin/events', 'GET', undefined, authHeaders),
                          api<AdminOrderRow[]>('/admin/orders', 'GET', undefined, authHeaders),
                        ]);
                        setEvents(evs);
                        setAdminOrders(ords);
                        await loadSettings(auth);
                      })
                    }
                  >
                    Refresh history
                  </button>
                  <button
                    onClick={() => {
                      void api('/admin/logout', 'POST', undefined, authHeaders).catch(() => {});
                      setAuth('');
                      setSettingsData(null);
                      setApiKey('');
                      setSecret('');
                      setEvents([]);
                      setAdminOrders([]);
                    }}
                  >
                    Sign out
                  </button>
                </div>

                <h3>Webhook history ({events.length})</h3>
                {events.length === 0 ? (
                  <p className="muted">No webhook events recorded yet.</p>
                ) : (
                  events.map((e) => (
                    <div className="history" key={e.id}>
                      <strong>{e.status}</strong> · {e.eventType} · {fmtDate(e.occurred)} ·{' '}
                      <code>{e.remote_id}</code>
                    </div>
                  ))
                )}

                <h3>Merchant orders ({adminOrders.length})</h3>
                {adminOrders.length === 0 ? (
                  <p className="muted">No orders recorded yet.</p>
                ) : (
                  adminOrders.map((o) => (
                    <div className="history" key={o.ref}>
                      <strong>{o.ref}</strong> · {o.tracking || 'Pending tracking'} ·{' '}
                      <span className="status">{o.status}</span> · {money(o.total)}
                    </div>
                  ))
                )}
              </>
            )}
          </section>
        )}
      </main>

      <footer className="site-footer">
        <div className="footer-grid">
          <div className="footer-brand">
            <button className="brand footer-logo" onClick={() => go('shop')}>
              Tech<span>Mart.</span>
            </button>
            <p>
              Premium everyday electronics across Sri Lanka — verified stock, Cash on Delivery,
              and live parcel tracking.
            </p>
            <div className="footer-badge">✦ Delivery powered by SwiftDrop</div>
          </div>

          <div>
            <h4>Categories</h4>
            <ul>
              {['Phones', 'Laptops', 'Audio', 'Wearables', 'Tablets', 'Cameras', 'Monitors', 'Gaming'].map(
                (cat) => (
                  <li key={cat}>
                    <button type="button" onClick={() => openCategory(cat)}>
                      {cat}
                    </button>
                  </li>
                )
              )}
            </ul>
          </div>

          <div>
            <h4>Quick Links</h4>
            <ul>
              <li>
                <button type="button" onClick={() => go('shop')}>
                  Discover Catalog
                </button>
              </li>
              <li>
                <button type="button" onClick={() => go('cart')}>
                  Shopping Cart ({count})
                </button>
              </li>
              <li>
                <button type="button" onClick={() => go('orders')}>
                  Track Orders
                </button>
              </li>
              <li>
                <button type="button" onClick={() => go('admin')}>
                  Merchant Settings
                </button>
              </li>
              <li>
                <button
                  type="button"
                  onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
                >
                  Back to Top ↑
                </button>
              </li>
            </ul>
          </div>

          <div>
            <h4>Customer Support</h4>
            <ul className="footer-contact">
              <li>
                <a href="mailto:support@techmart.lk">support@techmart.lk</a>
              </li>
              <li>
                <a href="tel:+94112345678">+94 11 234 5678</a>
              </li>
              <li>123 Example Road, Colombo 03</li>
              <li>Mon – Sat · 9:00 AM – 6:00 PM</li>
              <li>Cash on Delivery island-wide</li>
            </ul>
          </div>
        </div>

        <div className="footer-bottom">
          <span>© {new Date().getFullYear()} TechMart. All rights reserved.</span>
          <span>Delivery powered by SwiftDrop</span>
        </div>
      </footer>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
