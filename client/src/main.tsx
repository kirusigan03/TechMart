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

type StatusHistoryItem = {
  status: string;
  source: 'BOOKING' | 'WEBHOOK' | 'API_SYNC';
  actorRole: string | null;
  failureReason: string | null;
  occurredAt: string;
};

type Order = {
  ref: string;
  tracking: string | null;
  status: string;
  orderStatus?: string;
  paymentStatus?: string;
  deliveryProvider?: string;
  deliveryBookingState?: 'PENDING' | 'BOOKED' | 'FAILED';
  deliveryStatus?: string | null;
  deliveryError?: string | null;
  total: number;
  fee: number | null;
  currency?: string;
  days: number | null;
  notes?: string;
  recipientName?: string;
  recipientPhone?: string;
  recipientAddress?: string;
  recipientCity?: string;
  destinationType?: 'SAME_CITY' | 'OTHER_DISTRICT';
  isExpress?: boolean;
  weightKg?: number;
  accessToken?: string;
  lastSyncedAt?: string | null;
  lastWebhookAt?: string | null;
  createdAt?: string;
  updatedAt?: string | null;
  items?: OrderItem[];
  statusHistory?: StatusHistoryItem[];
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
  senderName: string;
  senderPhone: string;
  senderAddress: string;
  senderCity: string;
};

type WebhookEventRow = {
  id: string;
  eventType: string;
  remote_id: string;
  trackingRef?: string | null;
  orderRef?: string | null;
  status: string;
  applied?: boolean;
  isTest?: boolean;
  occurred: string;
};

type AdminOrderRow = Order & {
  remote_id: string | null;
};

type AdminStats = {
  totalOrders: number;
  bookedCount: number;
  pendingBookingCount: number;
  failedBookingCount: number;
  activeDeliveriesCount: number;
  deliveredCount: number;
  failedDeliveryCount: number;
  totalRevenue: number;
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

type Page =
  | 'shop'
  | 'product'
  | 'cart'
  | 'checkout'
  | 'confirmation'
  | 'orders'
  | 'order-detail'
  | 'admin';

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

const formatPaymentStatus = (status?: string) => {
  if (status === 'PAID') return 'Paid (Cash on Delivery)';
  if (status === 'FAILED') return 'Payment Failed';
  return 'Cash on Delivery · Pending';
};

class ApiError extends Error {
  order?: Order | null;
  retryable?: boolean;
  status: number;
  constructor(message: string, status: number, order?: Order | null, retryable?: boolean) {
    super(message);
    this.status = status;
    this.order = order;
    this.retryable = retryable;
  }
}

async function api<T>(
  url: string,
  method = 'GET',
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<T> {
  const r = await fetch('/api' + url, {
    method,
    credentials: 'same-origin',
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
    throw new ApiError(
      msg + details,
      r.status,
      (d.order as Order | null | undefined) ?? null,
      Boolean(d.retryable)
    );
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

function parseRouteFromLocation(): { page: Page; orderRef: string | null } {
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/admin') return { page: 'admin', orderRef: null };
  if (path === '/cart') return { page: 'cart', orderRef: null };
  if (path === '/checkout') return { page: 'checkout', orderRef: null };
  if (path === '/orders') return { page: 'orders', orderRef: null };
  if (path.startsWith('/orders/')) {
    const ref = decodeURIComponent(path.slice('/orders/'.length));
    return ref ? { page: 'order-detail', orderRef: ref } : { page: 'orders', orderRef: null };
  }
  return { page: 'shop', orderRef: null };
}

function pathForPage(page: Page, orderRef?: string | null): string {
  switch (page) {
    case 'admin':
      return '/admin';
    case 'cart':
      return '/cart';
    case 'checkout':
      return '/checkout';
    case 'orders':
      return '/orders';
    case 'order-detail':
      return orderRef ? `/orders/${encodeURIComponent(orderRef)}` : '/orders';
    default:
      return '/';
  }
}

function App() {
  const initialRoute = parseRouteFromLocation();
  const [products, setProducts] = useState<Product[]>([]);
  const [category, setCategory] = useState('All');
  const [search, setSearch] = useState('');
  const [catMenuOpen, setCatMenuOpen] = useState(false);
  const [cart, setCart] = useState<Record<string, number>>(() =>
    readStorage<Record<string, number>>('techmart-cart', {})
  );
  const [page, setPage] = useState<Page>(initialRoute.page);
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
  const [ordersLoading, setOrdersLoading] = useState(false);
  const [ordersError, setOrdersError] = useState<string | null>(null);
  const [selectedOrderRef, setSelectedOrderRef] = useState<string | null>(initialRoute.orderRef);
  const [activeOrder, setActiveOrder] = useState<Order | null>(null);
  const [orderDetailLoading, setOrderDetailLoading] = useState(false);
  const [orderDetailError, setOrderDetailError] = useState<string | null>(null);

  const [showAccessForm, setShowAccessForm] = useState(false);
  const [accessRef, setAccessRef] = useState('');
  const [accessToken, setAccessToken] = useState('');

  const [saved, setSaved] = useState<Saved[]>(() => readStorage<Saved[]>('techmart-orders', []));
  const [pending, setPending] = useState<Saved | null>(() =>
    readStorage<Saved | null>('techmart-pending', null)
  );

  const [auth, setAuth] = useState(() => {
    try {
      return sessionStorage.getItem('techmart-admin-token') || '';
    } catch {
      return '';
    }
  });
  const [settingsData, setSettingsData] = useState<AdminSettings | null>(null);
  const [base, setBase] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [secret, setSecret] = useState('');
  const [senderName, setSenderName] = useState('TechMart');
  const [senderPhone, setSenderPhone] = useState('0771234567');
  const [senderAddress, setSenderAddress] = useState('123 Example Road, Colombo');
  const [senderCity, setSenderCity] = useState('Colombo');
  const [events, setEvents] = useState<WebhookEventRow[]>([]);
  const [adminOrders, setAdminOrders] = useState<AdminOrderRow[]>([]);
  const [adminStats, setAdminStats] = useState<AdminStats | null>(null);
  const [adminSelectedOrder, setAdminSelectedOrder] = useState<AdminOrderRow | null>(null);

  const catDropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPopState = () => {
      const next = parseRouteFromLocation();
      setPage(next.page);
      setSelectedOrderRef(next.orderRef);
      setNotice(null);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const onClickOutside = (e: MouseEvent) => {
      if (catDropdownRef.current && !catDropdownRef.current.contains(e.target as Node)) {
        setCatMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, []);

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

  // Sync any existing localStorage tokens to server session & handle ?order=...&token=... deep link
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const linkOrder = params.get('order')?.trim();
    const linkToken = params.get('token')?.trim();

    const initOwnership = async () => {
      if (saved.length > 0) {
        await api('/customer/orders/sync-tokens', 'POST', { entries: saved }).catch(() => {});
      }
      if (linkOrder && linkToken) {
        try {
          const unlocked = await api<Order>('/orders/access', 'POST', {
            ref: linkOrder,
            token: linkToken,
          });
          setSaved((prev) => {
            const next = [
              ...prev.filter((x) => x.ref !== unlocked.ref),
              { ref: unlocked.ref, token: unlocked.accessToken || linkToken },
            ];
            try {
              localStorage.setItem('techmart-orders', JSON.stringify(next));
            } catch {
              // ignore
            }
            return next;
          });
          setActiveOrder(unlocked);
          setSelectedOrderRef(unlocked.ref);
          setPage('order-detail');
          window.history.replaceState(null, '', `/orders/${encodeURIComponent(unlocked.ref)}`);
        } catch (err) {
          setNotice({ kind: 'error', text: (err as Error).message });
        }
      }
    };
    void initOwnership();
  }, []);

  const persistSavedEntry = (ref: string, token: string) => {
    setSaved((prev) => {
      const next = [...prev.filter((x) => x.ref !== ref), { ref, token }];
      try {
        localStorage.setItem('techmart-orders', JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const refreshOrders = async (showLoading = false) => {
    if (showLoading) setOrdersLoading(true);
    setOrdersError(null);
    try {
      const sessionRes = await api<{ orders: Order[]; hasSession: boolean }>('/customer/orders');
      const byRef = new Map<string, Order>();
      for (const o of sessionRes.orders) {
        byRef.set(o.ref, o);
      }
      // Fallback: check any localStorage entries not yet returned by session
      const missingLocal = saved.filter((s) => !byRef.has(s.ref));
      if (missingLocal.length > 0) {
        const localResults = await Promise.allSettled(
          missingLocal.map((s) =>
            api<Order>('/orders/' + encodeURIComponent(s.ref), 'GET', undefined, {
              'X-Order-Token': s.token,
            })
          )
        );
        for (const r of localResults) {
          if (r.status === 'fulfilled') {
            byRef.set(r.value.ref, r.value);
          }
        }
      }
      const list = Array.from(byRef.values()).sort((a, b) => {
        const ta = a.createdAt ? Date.parse(a.createdAt) : 0;
        const tb = b.createdAt ? Date.parse(b.createdAt) : 0;
        return tb - ta;
      });
      setOrders(list);
    } catch (err) {
      setOrdersError((err as Error).message || 'Unable to load your orders right now.');
    } finally {
      if (showLoading) setOrdersLoading(false);
    }
  };

  const loadOrderDetail = async (ref: string, showLoading = false) => {
    if (showLoading) setOrderDetailLoading(true);
    setOrderDetailError(null);
    try {
      const localEntry = saved.find((s) => s.ref === ref);
      const headers: Record<string, string> = localEntry
        ? { 'X-Order-Token': localEntry.token }
        : {};
      const detail = await api<Order>(
        `/orders/${encodeURIComponent(ref)}`,
        'GET',
        undefined,
        headers
      );
      setActiveOrder(detail);
      setOrders((prev) =>
        prev.some((o) => o.ref === detail.ref)
          ? prev.map((o) => (o.ref === detail.ref ? detail : o))
          : [detail, ...prev]
      );
    } catch (err) {
      const apiErr = err as ApiError;
      setOrderDetailError(
        apiErr.status === 404
          ? 'Order not found or missing customer authorization. Enter your Order Reference and Access Token to unlock it.'
          : apiErr.message || 'Unable to load order details.'
      );
    } finally {
      if (showLoading) setOrderDetailLoading(false);
    }
  };

  useEffect(() => {
    if (page !== 'orders') return;
    void refreshOrders(true);
    const tick = () => {
      if (document.visibilityState === 'visible') {
        void refreshOrders(false);
      }
    };
    const t = setInterval(tick, 10000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [page]);

  useEffect(() => {
    if (page !== 'order-detail' || !selectedOrderRef) return;
    void loadOrderDetail(selectedOrderRef, !activeOrder || activeOrder.ref !== selectedOrderRef);
    const tick = () => {
      if (document.visibilityState === 'visible') {
        void loadOrderDetail(selectedOrderRef, false);
      }
    };
    const t = setInterval(tick, 10000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [page, selectedOrderRef]);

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

  const go = (nextPage: Page, opts?: { orderRef?: string | null; openAccess?: boolean }) => {
    const nextOrderRef = opts?.orderRef ?? null;
    setPage(nextPage);
    setSelectedOrderRef(nextOrderRef);
    setCatMenuOpen(false);
    setNotice(null);
    if (opts?.openAccess !== undefined) {
      setShowAccessForm(opts.openAccess);
    }
    const targetPath = pathForPage(nextPage, nextOrderRef);
    if (window.location.pathname !== targetPath) {
      window.history.pushState(null, '', targetPath);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openOrderDetail = (order: Order | string) => {
    if (typeof order === 'string') {
      setActiveOrder(null);
      go('order-detail', { orderRef: order });
    } else {
      setActiveOrder(order);
      go('order-detail', { orderRef: order.ref });
    }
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

  const applySettingsToState = (d: AdminSettings) => {
    setSettingsData(d);
    setBase(d.baseUrl);
    setSenderName(d.senderName || 'TechMart');
    setSenderPhone(d.senderPhone || '0771234567');
    setSenderAddress(d.senderAddress || '123 Example Road, Colombo');
    setSenderCity(d.senderCity || 'Colombo');
  };

  const loadSettings = async (tokenValue: string) => {
    const d = await api<AdminSettings>('/admin/settings', 'GET', undefined, {
      Authorization: 'Bearer ' + tokenValue,
    });
    applySettingsToState(d);
  };

  const loadAdminDashboard = async (tokenValue: string) => {
    const hdrs = { Authorization: 'Bearer ' + tokenValue };
    const [d, evs, ords, stats] = await Promise.all([
      api<AdminSettings>('/admin/settings', 'GET', undefined, hdrs),
      api<WebhookEventRow[]>('/admin/events', 'GET', undefined, hdrs),
      api<AdminOrderRow[]>('/admin/orders', 'GET', undefined, hdrs),
      api<AdminStats>('/admin/stats', 'GET', undefined, hdrs),
    ]);
    applySettingsToState(d);
    setEvents(evs);
    setAdminOrders(ords);
    setAdminStats(stats);
  };

  useEffect(() => {
    if (page === 'admin' && auth && !settingsData) {
      loadAdminDashboard(auth).catch(() => {
        setAuth('');
        try {
          sessionStorage.removeItem('techmart-admin-token');
        } catch {
          // ignore
        }
      });
    }
  }, [page, auth]);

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
    const refToken = pending || {
      ref: 'TM-' + crypto.randomUUID(),
      token: crypto.randomUUID(),
    };
    try {
      setPending(refToken);
      localStorage.setItem('techmart-pending', JSON.stringify(refToken));

      const order = await api<Order>('/orders', 'POST', {
        ...draft,
        ...refToken,
        items: cartItems.map((x) => ({ id: x.product.id, qty: x.qty })),
      });

      persistSavedEntry(refToken.ref, refToken.token);
      localStorage.removeItem('techmart-pending');
      setPending(null);
      setCart({});
      setCheckoutStep('details');
      setConfirmedOrder(order);
      setActiveOrder(order);
      setPage('confirmation');
      window.scrollTo({ top: 0, behavior: 'smooth' });
      api<Product[]>('/products').then(setProducts).catch(() => {});
    } catch (e) {
      const apiErr = e as ApiError;
      if (apiErr.order && apiErr.retryable) {
        persistSavedEntry(refToken.ref, refToken.token);
        localStorage.removeItem('techmart-pending');
        setPending(null);
        setCart({});
        setCheckoutStep('details');
        setConfirmedOrder(apiErr.order);
        setActiveOrder(apiErr.order);
        setPage('confirmation');
        setNotice({
          kind: 'error',
          text: `Order ${apiErr.order.ref} was saved in TechMart, but SwiftDrop delivery booking failed: ${apiErr.message}. You can retry booking safely.`,
        });
      } else {
        setNotice({ kind: 'error', text: apiErr.message });
      }
    } finally {
      submitLock.current = false;
      setBusy(false);
    }
  };

  const handleUnlockOrder = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const ref = accessRef.trim();
    const tok = accessToken.trim();
    if (!ref || !tok) {
      setNotice({ kind: 'error', text: 'Enter both your Order Reference and Order Access Token.' });
      return;
    }
    await run(async () => {
      const unlocked = await api<Order>('/orders/access', 'POST', { ref, token: tok });
      persistSavedEntry(unlocked.ref, unlocked.accessToken || tok);
      setAccessRef('');
      setAccessToken('');
      setShowAccessForm(false);
      setOrders((prev) => [unlocked, ...prev.filter((o) => o.ref !== unlocked.ref)]);
      setActiveOrder(unlocked);
      setSelectedOrderRef(unlocked.ref);
      setNotice({ kind: 'success', text: `Order ${unlocked.ref} verified and added to your orders.` });
      if (page === 'order-detail') {
        setOrderDetailError(null);
      } else {
        openOrderDetail(unlocked);
      }
    });
  };

  const retryCustomerBooking = async (ref: string) => {
    const entry = saved.find((s) => s.ref === ref);
    const headers: Record<string, string> = entry ? { 'X-Order-Token': entry.token } : {};
    await run(async () => {
      const updated = await api<Order>(
        `/orders/${encodeURIComponent(ref)}/retry-booking`,
        'POST',
        undefined,
        headers
      );
      setConfirmedOrder((prev) => (prev?.ref === ref ? updated : prev));
      setActiveOrder((prev) => (prev?.ref === ref ? updated : prev));
      setOrders((prev) => prev.map((o) => (o.ref === ref ? updated : o)));
      setNotice({ kind: 'success', text: `SwiftDrop parcel booked: ${updated.tracking}` });
    });
  };

  const syncCustomerOrder = async (ref: string) => {
    const entry = saved.find((s) => s.ref === ref);
    const headers: Record<string, string> = entry ? { 'X-Order-Token': entry.token } : {};
    await run(async () => {
      const updated = await api<Order>(
        `/orders/${encodeURIComponent(ref)}/sync`,
        'POST',
        undefined,
        headers
      );
      setActiveOrder((prev) => (prev?.ref === ref ? updated : prev));
      setOrders((prev) => prev.map((o) => (o.ref === ref ? updated : o)));
      setNotice({
        kind: 'info',
        text: `Synced latest status from SwiftDrop (${updated.deliveryStatus || updated.status}).`,
      });
    });
  };

  const renderDeliveryTimeline = (o: Order) => {
    const currentStatus = o.deliveryStatus || o.status;
    const activeIdx = TIMELINE_STEPS.indexOf(currentStatus as (typeof TIMELINE_STEPS)[number]);
    const isDeliveryFailed = currentStatus === 'FAILED';
    const isDelivered = currentStatus === 'DELIVERED';
    const isBooked = o.deliveryBookingState === 'BOOKED';

    return (
      <>
        <div className="steps" aria-label="Delivery progress">
          {TIMELINE_STEPS.map((s, i) => {
            const cls = !isBooked
              ? ''
              : i < activeIdx
              ? 'done'
              : i === activeIdx
              ? isDelivered
                ? 'done'
                : 'step-current'
              : '';
            return (
              <span key={s} className={cls}>
                {isBooked && (i < activeIdx || (i === activeIdx && isDelivered)) ? '✓ ' : ''}
                {s.replaceAll('_', ' ')}
              </span>
            );
          })}
          {isDeliveryFailed && <span className="step-failed">FAILED</span>}
        </div>

        {o.statusHistory && o.statusHistory.length > 0 && (
          <div className="timeline-log">
            {o.statusHistory.map((h, idx) => (
              <div className="timeline-entry" key={`${h.status}-${h.occurredAt}-${idx}`}>
                <strong>{h.status.replaceAll('_', ' ')}</strong>
                <span>
                  {fmtDate(h.occurredAt)} · {h.source}
                  {h.actorRole ? ` (${h.actorRole})` : ''}
                  {h.failureReason ? ` — ${h.failureReason}` : ''}
                </span>
              </div>
            ))}
          </div>
        )}
      </>
    );
  };

  const renderOrderAccessCard = () => (
    <div className="access-card">
      <h3>Access an existing order</h3>
      <p className="muted" style={{ marginTop: 0, fontSize: '13.5px' }}>
        On a new browser or device? Enter your Order Reference and Order Access Token to securely
        verify ownership and view live tracking.
      </p>
      <form onSubmit={handleUnlockOrder}>
        <div className="access-form-row">
          <label>
            Order Reference
            <input
              value={accessRef}
              onChange={(e) => setAccessRef(e.target.value)}
              placeholder="TM-..."
              required
            />
          </label>
          <label>
            Order Access Token
            <input
              value={accessToken}
              onChange={(e) => setAccessToken(e.target.value)}
              placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
              required
            />
          </label>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? 'Verifying…' : 'Verify & Open Order'}
          </button>
        </div>
      </form>
    </div>
  );

  const isAdminView = page === 'admin';

  return (
    <>
      {isAdminView ? (
        <header className="admin-header">
          <div className="header-inner">
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <button className="brand" onClick={() => go('shop')}>
                Tech<span>Mart.</span>
              </button>
              <span className="admin-badge">Merchant Admin Portal</span>
            </div>
            <div className="header-actions">
              <button type="button" className="ghost" onClick={() => go('shop')}>
                View Storefront
              </button>
              {auth && (
                <button
                  type="button"
                  className="ghost"
                  onClick={() => {
                    void api('/admin/logout', 'POST', undefined, authHeaders).catch(() => {});
                    setAuth('');
                    try {
                      sessionStorage.removeItem('techmart-admin-token');
                    } catch {
                      // ignore
                    }
                    setSettingsData(null);
                    setAdminStats(null);
                    setApiKey('');
                    setSecret('');
                    setEvents([]);
                    setAdminOrders([]);
                    setAdminSelectedOrder(null);
                  }}
                >
                  Sign out
                </button>
              )}
            </div>
          </div>
        </header>
      ) : (
        <header>
          <div className="header-inner">
            <button className="brand" onClick={() => go('shop')}>
              Tech<span>Mart.</span>
            </button>
            <nav aria-label="Main navigation">
              <button
                className={page === 'shop' && category === 'All' ? 'nav-active' : ''}
                onClick={() => {
                  setCategory('All');
                  go('shop');
                }}
              >
                Shop
              </button>
              <div className="nav-dropdown-wrap" ref={catDropdownRef}>
                <button
                  type="button"
                  className={page === 'shop' && category !== 'All' ? 'nav-active' : ''}
                  aria-expanded={catMenuOpen}
                  onClick={() => setCatMenuOpen((o) => !o)}
                >
                  Categories ▾
                </button>
                {catMenuOpen && (
                  <div className="nav-dropdown" role="menu">
                    {categories.map((c) => (
                      <button
                        key={c}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setCatMenuOpen(false);
                          openCategory(c);
                        }}
                      >
                        {c}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <button
                className={page === 'orders' || page === 'order-detail' ? 'nav-active' : ''}
                onClick={() => go('orders')}
              >
                My Orders
              </button>
            </nav>
            <div className="header-actions">
              <form
                className="header-search"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (page !== 'shop') go('shop');
                  setTimeout(() => {
                    document.getElementById('catalog')?.scrollIntoView({ behavior: 'smooth' });
                  }, 60);
                }}
              >
                <input
                  type="search"
                  placeholder="Search gear…"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    if (page !== 'shop' && e.target.value.trim()) {
                      go('shop');
                    }
                  }}
                  aria-label="Quick search catalog"
                />
              </form>
              <button
                type="button"
                className="account-btn"
                onClick={() => go('orders', { openAccess: true })}
              >
                Order Access
              </button>
              <button
                className="primary cart-pill"
                onClick={() => go('cart')}
                aria-label={`Shopping cart with ${count} items`}
              >
                Cart · {count}
              </button>
            </div>
          </div>
        </header>
      )}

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
                    My Orders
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
                <div className="search-wrap">
                  <input
                    type="search"
                    placeholder="Search phones, laptops, monitors…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    aria-label="Search electronics catalog"
                  />
                  {search && (
                    <button
                      type="button"
                      className="search-clear"
                      onClick={() => setSearch('')}
                      aria-label="Clear search"
                    >
                      ×
                    </button>
                  )}
                </div>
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

        {page === 'product' && !selectedProduct && (
          <section className="panel empty-state">
            <h2>Product not found</h2>
            <p className="muted">The selected item is no longer available.</p>
            <button className="primary" onClick={() => go('shop')}>
              Back to catalog
            </button>
          </section>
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
                      disabled={selectedProduct.stock <= 0 || detailQty <= 1}
                      onClick={() => setDetailQty((q) => Math.max(1, q - 1))}
                      aria-label="Decrease quantity"
                    >
                      −
                    </button>
                    <span>{detailQty}</span>
                    <button
                      type="button"
                      disabled={
                        selectedProduct.stock <= 0 ||
                        detailQty >= Math.min(10, selectedProduct.stock)
                      }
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
                      pattern="(\+94|0)[\d\s\-]{9,13}"
                      title="Enter a valid Sri Lankan mobile/landline number (e.g. 0771234567 or +94771234567)"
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
            <span className="eyebrow">
              {confirmedOrder.deliveryBookingState === 'BOOKED'
                ? 'ORDER CONFIRMED'
                : 'ORDER SAVED · DELIVERY PENDING'}
            </span>
            <h2>
              {confirmedOrder.deliveryBookingState === 'BOOKED'
                ? 'Thank you! Your parcel is registered.'
                : 'Order saved. Delivery booking needs retry.'}
            </h2>
            <p className="muted">
              Order <strong>{confirmedOrder.ref}</strong> has been persisted in TechMart
              {confirmedOrder.deliveryBookingState === 'BOOKED'
                ? ' and registered with SwiftDrop.'
                : ', but SwiftDrop parcel creation has not completed yet.'}
            </p>
            {confirmedOrder.deliveryError && (
              <p className="notice notice-error">{confirmedOrder.deliveryError}</p>
            )}

            {confirmedOrder.items && confirmedOrder.items.length > 0 && (
              <div className="review-box">
                <h3>Purchased Items ({confirmedOrder.items.reduce((s, i) => s + i.qty, 0)})</h3>
                {confirmedOrder.items.map((item) => (
                  <div className="review-item" key={item.id}>
                    {item.image && <img src={item.image} alt={item.name} />}
                    <div>
                      <strong>{item.name}</strong>
                      <small>
                        Qty {item.qty} × {money(item.price)}
                      </small>
                    </div>
                    <strong>{money(item.lineTotal)}</strong>
                  </div>
                ))}
              </div>
            )}

            <div className="cart-summary">
              <div>
                <span>Order Reference</span>
                <strong>{confirmedOrder.ref}</strong>
              </div>
              <div>
                <span>Delivery Provider</span>
                <strong>{confirmedOrder.deliveryProvider || 'SwiftDrop'}</strong>
              </div>
              <div>
                <span>SwiftDrop Tracking Ref</span>
                <strong>{confirmedOrder.tracking || 'Not assigned yet'}</strong>
              </div>
              <div>
                <span>Booking State</span>
                <span
                  className={`badge ${
                    confirmedOrder.deliveryBookingState === 'BOOKED'
                      ? 'badge-ok'
                      : confirmedOrder.deliveryBookingState === 'FAILED'
                      ? 'badge-err'
                      : 'badge-warn'
                  }`}
                >
                  {confirmedOrder.deliveryBookingState || 'PENDING'}
                </span>
              </div>
              <div>
                <span>Delivery Status</span>
                <span className="status">
                  {confirmedOrder.deliveryStatus || confirmedOrder.status}
                </span>
              </div>
              <div>
                <span>Payment Status</span>
                <strong>{formatPaymentStatus(confirmedOrder.paymentStatus)}</strong>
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

            {confirmedOrder.accessToken && (
              <div className="token-box">
                <small>
                  Save your Order Access Token to view or track this order from any device:
                </small>
                <code>{confirmedOrder.accessToken}</code>
              </div>
            )}

            <div className="checkout-actions">
              {confirmedOrder.deliveryBookingState !== 'BOOKED' && (
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => void retryCustomerBooking(confirmedOrder.ref)}
                >
                  {busy ? 'Retrying SwiftDrop…' : 'Retry Delivery Booking'}
                </button>
              )}
              <button
                type="button"
                className={confirmedOrder.deliveryBookingState === 'BOOKED' ? 'primary' : ''}
                onClick={() => openOrderDetail(confirmedOrder)}
              >
                Track Order
              </button>
              <button type="button" onClick={() => go('orders')}>
                My Orders
              </button>
              <button type="button" onClick={() => go('shop')}>
                Continue Shopping
              </button>
            </div>
          </section>
        )}

        {page === 'orders' && (
          <section className="panel">
            <div className="panel-head">
              <div>
                <h2>My Orders</h2>
                <p className="muted" style={{ margin: 0 }}>
                  Your authorized TechMart orders and live SwiftDrop delivery updates.
                </p>
              </div>
              <div className="orders-toolbar">
                <button
                  type="button"
                  onClick={() => setShowAccessForm((v) => !v)}
                >
                  {showAccessForm ? 'Hide Order Access' : 'Access Another Order'}
                </button>
                <button
                  type="button"
                  disabled={busy || ordersLoading}
                  onClick={() => void run(() => refreshOrders(true))}
                >
                  {busy || ordersLoading ? 'Refreshing…' : 'Refresh'}
                </button>
              </div>
            </div>

            {(showAccessForm || (!ordersLoading && !orders.length && !ordersError)) &&
              renderOrderAccessCard()}

            {ordersLoading && !orders.length ? (
              <div className="empty-state">
                <p>Loading your orders…</p>
              </div>
            ) : ordersError && !orders.length ? (
              <div className="empty-state">
                <p className="err-text">{ordersError}</p>
                <button
                  type="button"
                  className="primary"
                  disabled={busy || ordersLoading}
                  onClick={() => void run(() => refreshOrders(true))}
                >
                  Retry
                </button>
              </div>
            ) : !orders.length ? (
              <div className="empty-state">
                <h3>No orders found in this session</h3>
                <p>
                  Place a new order or enter your Order Reference and Access Token above to link an
                  existing order.
                </p>
                <button type="button" className="primary" onClick={() => go('shop')}>
                  Start shopping
                </button>
              </div>
            ) : (
              orders.map((o) => {
                const currentStatus = o.deliveryStatus || o.status;
                const isBookingFailed = o.deliveryBookingState === 'FAILED';
                const isDeliveryFailed = currentStatus === 'FAILED';
                const isDelivered = currentStatus === 'DELIVERED';
                const orderTotal = o.fee == null ? o.total : o.total + o.fee;
                return (
                  <article className="order-list-card" key={o.ref}>
                    <div className="order-card-head">
                      <div>
                        <small>
                          Order <strong>{o.ref}</strong> · Placed {fmtDate(o.createdAt)}
                        </small>
                        <h3>
                          {o.tracking
                            ? `Tracking: ${o.tracking}`
                            : 'Awaiting SwiftDrop tracking reference'}
                        </h3>
                      </div>
                      <div className="order-badges">
                        <span
                          className={`badge ${
                            o.deliveryBookingState === 'BOOKED'
                              ? 'badge-ok'
                              : isBookingFailed
                              ? 'badge-err'
                              : 'badge-warn'
                          }`}
                        >
                          Booking: {o.deliveryBookingState || 'PENDING'}
                        </span>
                        <span
                          className={`status ${
                            isDeliveryFailed
                              ? 'status-failed'
                              : isDelivered
                              ? 'status-delivered'
                              : ''
                          }`}
                        >
                          {currentStatus.replaceAll('_', ' ')}
                        </span>
                      </div>
                    </div>

                    {o.items && o.items.length > 0 && (
                      <div className="order-items-preview">
                        {o.items.map((item) => (
                          <div className="order-item-chip" key={item.id}>
                            {item.image && <img src={item.image} alt={item.name} />}
                            <span>
                              {item.qty}× {item.name}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="order-summary-grid">
                      <div className="order-summary-cell">
                        <span>Order Status</span>
                        <strong>{o.orderStatus || 'PLACED'}</strong>
                      </div>
                      <div className="order-summary-cell">
                        <span>Payment Status</span>
                        <strong>{formatPaymentStatus(o.paymentStatus)}</strong>
                      </div>
                      <div className="order-summary-cell">
                        <span>Order Total</span>
                        <strong>{money(orderTotal)}</strong>
                        <small>
                          {o.fee == null
                            ? 'Delivery fee pending'
                            : `Incl. ${money(o.fee)} delivery`}
                        </small>
                      </div>
                      <div className="order-summary-cell">
                        <span>Last Updated</span>
                        <strong>{fmtDate(o.updatedAt || o.lastSyncedAt || o.createdAt)}</strong>
                      </div>
                    </div>

                    {o.deliveryError && (
                      <p className="notice notice-error">Delivery issue: {o.deliveryError}</p>
                    )}

                    <div className="order-actions">
                      <button
                        type="button"
                        className="primary"
                        onClick={() => openOrderDetail(o)}
                      >
                        View Order Details
                      </button>
                      <button type="button" onClick={() => openOrderDetail(o)}>
                        Track Order
                      </button>
                      {o.deliveryBookingState !== 'BOOKED' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void retryCustomerBooking(o.ref)}
                        >
                          Retry Delivery Booking
                        </button>
                      )}
                    </div>
                  </article>
                );
              })
            )}
          </section>
        )}

        {page === 'order-detail' && (
          <section className="panel">
            <div className="panel-head">
              <button type="button" className="back-link" style={{ marginBottom: 0 }} onClick={() => go('orders')}>
                ← Back to My Orders
              </button>
              {activeOrder && (
                <div className="orders-toolbar">
                  <button
                    type="button"
                    disabled={busy || orderDetailLoading}
                    onClick={() =>
                      selectedOrderRef && void run(() => loadOrderDetail(selectedOrderRef, true))
                    }
                  >
                    {busy || orderDetailLoading ? 'Refreshing…' : 'Refresh'}
                  </button>
                  {activeOrder.deliveryBookingState !== 'BOOKED' ? (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => void retryCustomerBooking(activeOrder.ref)}
                    >
                      Retry Delivery Booking
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="primary"
                      disabled={busy}
                      onClick={() => void syncCustomerOrder(activeOrder.ref)}
                    >
                      Sync with SwiftDrop
                    </button>
                  )}
                </div>
              )}
            </div>

            {orderDetailLoading && !activeOrder ? (
              <div className="empty-state">
                <p>Loading order details and SwiftDrop tracking…</p>
              </div>
            ) : orderDetailError && !activeOrder ? (
              <>
                <div className="notice notice-error">{orderDetailError}</div>
                {renderOrderAccessCard()}
              </>
            ) : activeOrder ? (
              <>
                <div className="order-card-head">
                  <div>
                    <span className="eyebrow">ORDER DETAILS & LIVE TRACKING</span>
                    <h2>{activeOrder.ref}</h2>
                    <small>
                      Placed {fmtDate(activeOrder.createdAt)} · Delivery Partner:{' '}
                      <strong>{activeOrder.deliveryProvider || 'SwiftDrop'}</strong>
                    </small>
                  </div>
                  <div className="order-badges">
                    <span
                      className={`badge ${
                        activeOrder.deliveryBookingState === 'BOOKED'
                          ? 'badge-ok'
                          : activeOrder.deliveryBookingState === 'FAILED'
                          ? 'badge-err'
                          : 'badge-warn'
                      }`}
                    >
                      Booking: {activeOrder.deliveryBookingState || 'PENDING'}
                    </span>
                    <span
                      className={`status ${
                        (activeOrder.deliveryStatus || activeOrder.status) === 'FAILED'
                          ? 'status-failed'
                          : (activeOrder.deliveryStatus || activeOrder.status) === 'DELIVERED'
                          ? 'status-delivered'
                          : ''
                      }`}
                    >
                      {(activeOrder.deliveryStatus || activeOrder.status).replaceAll('_', ' ')}
                    </span>
                  </div>
                </div>

                {activeOrder.deliveryError && (
                  <p className="notice notice-error">Delivery issue: {activeOrder.deliveryError}</p>
                )}

                <div className="detail-card" style={{ marginTop: '14px' }}>
                  <h3>
                    SwiftDrop Tracking:{' '}
                    <code>{activeOrder.tracking || 'Not assigned yet'}</code>
                  </h3>
                  <small className="muted">
                    Last synchronized: {fmtDate(activeOrder.lastSyncedAt)} · Last webhook:{' '}
                    {fmtDate(activeOrder.lastWebhookAt)}
                  </small>
                  {renderDeliveryTimeline(activeOrder)}
                </div>

                <div className="order-detail-grid">
                  <div className="detail-card">
                    <h3>Purchased Items</h3>
                    {activeOrder.items && activeOrder.items.length > 0 ? (
                      activeOrder.items.map((item) => (
                        <div className="review-item" key={item.id}>
                          {item.image && <img src={item.image} alt={item.name} />}
                          <div>
                            <strong>{item.name}</strong>
                            <small>
                              Qty {item.qty} × {money(item.price)}
                            </small>
                          </div>
                          <strong>{money(item.lineTotal)}</strong>
                        </div>
                      ))
                    ) : (
                      <p className="muted">No line items recorded.</p>
                    )}
                  </div>

                  <div style={{ display: 'grid', gap: '16px', alignContent: 'start' }}>
                    <div className="detail-card">
                      <h3>Delivery Address</h3>
                      <div className="kv-list">
                        <div>
                          <span>Recipient</span>
                          <strong>{activeOrder.recipientName || '—'}</strong>
                        </div>
                        <div>
                          <span>Phone</span>
                          <strong>{activeOrder.recipientPhone || '—'}</strong>
                        </div>
                        <div>
                          <span>Address</span>
                          <strong>{activeOrder.recipientAddress || '—'}</strong>
                        </div>
                        <div>
                          <span>City</span>
                          <strong>{activeOrder.recipientCity || '—'}</strong>
                        </div>
                        <div>
                          <span>Service</span>
                          <strong>
                            {activeOrder.isExpress ? 'Express' : 'Standard'} ·{' '}
                            {activeOrder.destinationType === 'SAME_CITY'
                              ? 'Same city'
                              : 'Other district'}
                          </strong>
                        </div>
                        {activeOrder.notes && (
                          <div>
                            <span>Notes</span>
                            <strong>{activeOrder.notes}</strong>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="detail-card">
                      <h3>Order Summary</h3>
                      <div className="kv-list">
                        <div>
                          <span>Order Status</span>
                          <strong>{activeOrder.orderStatus || 'PLACED'}</strong>
                        </div>
                        <div>
                          <span>Payment</span>
                          <strong>{formatPaymentStatus(activeOrder.paymentStatus)}</strong>
                        </div>
                        <div>
                          <span>Products Subtotal</span>
                          <strong>{money(activeOrder.total)}</strong>
                        </div>
                        <div>
                          <span>SwiftDrop Delivery Fee</span>
                          <strong>
                            {activeOrder.fee == null ? 'Pending' : money(activeOrder.fee)}
                          </strong>
                        </div>
                        <div>
                          <span>Total Cash on Delivery</span>
                          <strong>
                            {activeOrder.fee == null
                              ? `${money(activeOrder.total)} + fee`
                              : money(activeOrder.total + activeOrder.fee)}
                          </strong>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {activeOrder.accessToken && (
                  <div className="token-box">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <small>
                        Cross-device Order Access Token (keep private):
                      </small>
                      <button
                        type="button"
                        onClick={() => {
                          const shareUrl = `${window.location.origin}/?order=${encodeURIComponent(activeOrder.ref)}&token=${encodeURIComponent(activeOrder.accessToken || '')}`;
                          void navigator.clipboard
                            ?.writeText(shareUrl)
                            .then(() =>
                              setNotice({
                                kind: 'success',
                                text: 'Private tracking link copied to clipboard.',
                              })
                            )
                            .catch(() => {});
                        }}
                      >
                        Copy Tracking Link
                      </button>
                    </div>
                    <code>{activeOrder.accessToken}</code>
                  </div>
                )}
              </>
            ) : null}
          </section>
        )}

        {page === 'admin' && (
          <section className="panel">
            <h2>Merchant settings & operations</h2>
            {!auth ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const password = new FormData(e.currentTarget).get('password');
                  void run(async () => {
                    const d = await api<{ token: string }>('/admin/login', 'POST', { password });
                    setAuth(d.token);
                    try {
                      sessionStorage.setItem('techmart-admin-token', d.token);
                    } catch {
                      // ignore
                    }
                    await loadAdminDashboard(d.token);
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

                {adminStats && (
                  <div className="stats-grid">
                    <div className="stat-box">
                      <small>Total Orders</small>
                      <strong>{adminStats.totalOrders}</strong>
                    </div>
                    <div className="stat-box">
                      <small>SwiftDrop Booked</small>
                      <strong>{adminStats.bookedCount}</strong>
                    </div>
                    <div className="stat-box">
                      <small>Booking Failures</small>
                      <strong className={adminStats.failedBookingCount > 0 ? 'err-text' : ''}>
                        {adminStats.failedBookingCount + adminStats.pendingBookingCount}
                      </strong>
                    </div>
                    <div className="stat-box">
                      <small>In Progress</small>
                      <strong>{adminStats.activeDeliveriesCount}</strong>
                    </div>
                    <div className="stat-box">
                      <small>Delivered</small>
                      <strong>{adminStats.deliveredCount}</strong>
                    </div>
                    <div className="stat-box">
                      <small>Total Revenue</small>
                      <strong>{money(adminStats.totalRevenue)}</strong>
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
                        {
                          baseUrl: base,
                          key: apiKey,
                          secret,
                          senderName,
                          senderPhone,
                          senderAddress,
                          senderCity,
                        },
                        authHeaders
                      );
                      setApiKey('');
                      setSecret('');
                      applySettingsToState(res.settings);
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
                  <div className="form-row">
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
                  </div>
                  <div className="form-row">
                    <label>
                      Sender business name
                      <input
                        value={senderName}
                        onChange={(e) => setSenderName(e.target.value)}
                        required
                        maxLength={100}
                        placeholder="TechMart"
                      />
                    </label>
                    <label>
                      Sender phone
                      <input
                        value={senderPhone}
                        onChange={(e) => setSenderPhone(e.target.value)}
                        required
                        pattern="(\+94|0)[\d\s\-]{9,13}"
                        placeholder="0771234567"
                      />
                    </label>
                  </div>
                  <div className="form-row">
                    <label>
                      Sender pickup address
                      <input
                        value={senderAddress}
                        onChange={(e) => setSenderAddress(e.target.value)}
                        required
                        maxLength={255}
                        placeholder="123 Example Road, Colombo"
                      />
                    </label>
                    <label>
                      Sender city
                      <input
                        value={senderCity}
                        onChange={(e) => setSenderCity(e.target.value)}
                        required
                        maxLength={100}
                        placeholder="Colombo"
                      />
                    </label>
                  </div>
                  <label>
                    Production webhook receiver URL
                    <div className="input-copy-row">
                      <input
                        readOnly
                        value={
                          settingsData?.webhookUrl ||
                          'Configure PUBLIC_URL or deploy to Vercel for HTTPS webhook URL'
                        }
                      />
                      {settingsData?.webhookUrl && (
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard
                              ?.writeText(settingsData.webhookUrl)
                              .then(() =>
                                setNotice({
                                  kind: 'success',
                                  text: 'Webhook receiver URL copied to clipboard.',
                                })
                              )
                              .catch(() => {});
                          }}
                        >
                          Copy
                        </button>
                      )}
                    </div>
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
                        await loadAdminDashboard(auth);
                      })
                    }
                  >
                    Refresh history
                  </button>
                </div>

                <h3 className="admin-section-divider">Webhook history ({events.length})</h3>
                {events.length === 0 ? (
                  <p className="muted">No webhook events recorded yet.</p>
                ) : (
                  events.map((e) => (
                    <div className="history" key={e.id}>
                      <strong>{e.status}</strong> · {e.eventType}
                      {e.isTest ? ' · TEST EVENT' : ''}
                      {e.orderRef ? ` · Order ${e.orderRef}` : ''}
                      {e.trackingRef ? ` · ${e.trackingRef}` : ''}
                      {!e.applied && !e.isTest ? ' · Pending order match' : ''} ·{' '}
                      {fmtDate(e.occurred)} · <code>{e.remote_id}</code>
                    </div>
                  ))
                )}

                <h3 className="admin-section-divider">Merchant orders ({adminOrders.length})</h3>
                {adminSelectedOrder && (
                  <div className="admin-detail-drawer">
                    <div className="order-card-head">
                      <div>
                        <strong>Order Detail: {adminSelectedOrder.ref}</strong>
                        <div>
                          <small className="muted">
                            Recipient: {adminSelectedOrder.recipientName || '—'} ·{' '}
                            {adminSelectedOrder.recipientPhone || '—'} ·{' '}
                            {adminSelectedOrder.recipientAddress || ''}{' '}
                            {adminSelectedOrder.recipientCity || ''}
                          </small>
                        </div>
                      </div>
                      <button type="button" onClick={() => setAdminSelectedOrder(null)}>
                        Close
                      </button>
                    </div>
                    {adminSelectedOrder.items && adminSelectedOrder.items.length > 0 && (
                      <div className="order-items-mini">
                        {adminSelectedOrder.items.map((it) => (
                          <span key={it.id}>
                            {it.qty}× {it.name} ({money(it.lineTotal)})
                          </span>
                        ))}
                      </div>
                    )}
                    {renderDeliveryTimeline(adminSelectedOrder)}
                  </div>
                )}

                {adminOrders.length === 0 ? (
                  <p className="muted">No orders recorded yet.</p>
                ) : (
                  adminOrders.map((o) => (
                    <div className="history admin-order-row" key={o.ref}>
                      <div>
                        <strong>{o.ref}</strong> · {o.tracking || 'No tracking ref'} ·{' '}
                        <span
                          className={`badge ${
                            o.deliveryBookingState === 'BOOKED'
                              ? 'badge-ok'
                              : o.deliveryBookingState === 'FAILED'
                              ? 'badge-err'
                              : 'badge-warn'
                          }`}
                        >
                          {o.deliveryBookingState || 'PENDING'}
                        </span>{' '}
                        <span className="status">{o.deliveryStatus || o.status}</span> ·{' '}
                        {money(o.total)} · {formatPaymentStatus(o.paymentStatus)}
                        <div>
                          <small className="muted">
                            Synced: {fmtDate(o.lastSyncedAt)} · Webhook:{' '}
                            {fmtDate(o.lastWebhookAt)}
                          </small>
                          {o.deliveryError && (
                            <small className="err-text"> · {o.deliveryError}</small>
                          )}
                        </div>
                      </div>
                      <div className="card-actions">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              const detail = await api<AdminOrderRow>(
                                `/admin/orders/${encodeURIComponent(o.ref)}`,
                                'GET',
                                undefined,
                                authHeaders
                              );
                              setAdminSelectedOrder(detail);
                            })
                          }
                        >
                          Details
                        </button>
                        {o.deliveryBookingState !== 'BOOKED' ? (
                          <button
                            type="button"
                            className="primary"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                await api(
                                  `/admin/orders/${encodeURIComponent(o.ref)}/retry-booking`,
                                  'POST',
                                  undefined,
                                  authHeaders
                                );
                                await loadAdminDashboard(auth);
                                setNotice({
                                  kind: 'success',
                                  text: `Retried delivery booking for ${o.ref}.`,
                                });
                              })
                            }
                          >
                            Retry Booking
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                await api(
                                  `/admin/orders/${encodeURIComponent(o.ref)}/sync`,
                                  'POST',
                                  undefined,
                                  authHeaders
                                );
                                await loadAdminDashboard(auth);
                                setNotice({
                                  kind: 'info',
                                  text: `Synced ${o.ref} with SwiftDrop.`,
                                });
                              })
                            }
                          >
                            Sync Status
                          </button>
                        )}
                      </div>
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
                  My Orders
                </button>
              </li>
              <li>
                <button type="button" onClick={() => go('orders', { openAccess: true })}>
                  Order Access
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
          <span style={{ display: 'flex', gap: '16px', alignItems: 'center' }}>
            <span>Delivery powered by SwiftDrop</span>
            <button
              type="button"
              style={{
                background: 'transparent',
                border: 0,
                padding: 0,
                color: '#64748b',
                fontSize: '12.5px',
              }}
              onClick={() => go('admin')}
            >
              Admin Portal
            </button>
          </span>
        </div>
      </footer>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
