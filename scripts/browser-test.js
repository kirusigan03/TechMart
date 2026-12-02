import { mkdirSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { chromium } from 'playwright-core';
import app from '../server/app.js';
import { closePool, query } from '../server/db.js';

const SCREENSHOT_DIR = path.resolve(process.env.SCREENSHOT_DIR || 'data/screenshots');
const CHROME_PATH =
  process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

function assert(cond, msg) {
  if (!cond) throw new Error(`Browser assertion failed: ${msg}`);
}

async function startMockZentro() {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.headers['x-api-key'] !== 'zn_live_browser_mock_key') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Unauthorized' }));
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith('/api/v1/merchant/orders')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([]));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/v1/merchant/orders') {
      const parsed = JSON.parse(body);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `zentro-ui-${parsed.externalOrderRef}`,
          trackingRef: `SW-UI-${parsed.externalOrderRef.slice(-4).toUpperCase()}`,
          status: 'CREATED',
          fee: parsed.isExpress ? 950 : 450,
          estimatedDays: parsed.isExpress ? 1 : 3,
        })
      );
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

async function main() {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  process.env.ALLOW_TEST_LOCAL_GATEWAY = 'true';
  const mockZentro = await startMockZentro();

  const fullApp = express();
  fullApp.use(app);
  const distDir = path.resolve('dist');
  fullApp.use(express.static(distDir));
  fullApp.get(/.*/, (_req, res) => res.sendFile(path.join(distDir, 'index.html')));

  const server = http.createServer(fullApp);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const settingsBackup = await query('SELECT key, value, is_encrypted FROM merchant_settings');
  const stockBackup = await query("SELECT id, stock FROM products WHERE id IN ('phone', 'buds')");
  const createdOrderRefs = [];

  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ['--no-sandbox', '--disable-gpu'],
  });

  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    const consoleErrors = [];
    const failedRequests = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('requestfailed', (req) =>
      failedRequests.push(`${req.url()}: ${req.failure()?.errorText}`)
    );
    page.on('response', (res) => {
      if (res.status() >= 400 && !res.url().includes('/api/admin/test')) {
        failedRequests.push(`${res.status()} ${res.url()}`);
      }
    });

    // 1. Desktop load & 24 products + images check
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('.product-card');
    const cardCount = await page.locator('.product-card').count();
    assert(cardCount === 24, `Expected 24 product cards on shop, got ${cardCount}`);

    await page.evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll('img'));
      for (const img of imgs) {
        img.scrollIntoView({ behavior: 'instant', block: 'center' });
      }
      await Promise.all(
        imgs.map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise((resolve) => {
                img.addEventListener('load', resolve, { once: true });
                img.addEventListener('error', resolve, { once: true });
                setTimeout(resolve, 4000);
              })
        )
      );
      window.scrollTo({ top: 0, behavior: 'instant' });
    });
    await page.waitForTimeout(250);

    const imageReport = await page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll('img'));
      const broken = imgs
        .filter((i) => !i.complete || i.naturalWidth === 0)
        .map((i) => i.getAttribute('src'));
      return { total: imgs.length, broken };
    });
    assert(imageReport.broken.length === 0, `Broken images: ${imageReport.broken.join(', ')}`);
    console.log(
      `✓ Desktop shop loaded 24 products, ${imageReport.total} images verified (0 broken)`
    );

    const desktopMetrics = await page.evaluate(() => {
      const footer = document.querySelector('footer');
      const rect = footer?.getBoundingClientRect();
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        footerHeight: rect?.height || 0,
      };
    });
    assert(
      desktopMetrics.scrollWidth <= desktopMetrics.innerWidth,
      'Desktop horizontal overflow detected'
    );
    assert(desktopMetrics.footerHeight > 180, 'Footer height looks too small');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'desktop-shop.png'), fullPage: false });
    await page.locator('#catalog').scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'desktop-catalog.png'), fullPage: false });
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));

    // 2. Laptop (1280px), Tablet (768px) & Mobile (390px) view checks
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(150);
    const laptopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    assert(!laptopOverflow, 'Laptop (1280px) horizontal overflow detected');

    await page.setViewportSize({ width: 768, height: 1024 });
    await page.waitForTimeout(200);
    const tabletOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    assert(!tabletOverflow, 'Tablet horizontal overflow detected');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'tablet-shop.png'), fullPage: false });

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    assert(!mobileOverflow, 'Mobile horizontal overflow detected');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'mobile-shop.png'), fullPage: false });
    console.log('✓ Desktop (1440px), Laptop (1280px), Tablet (768px), and Mobile (390px) responsive checks passed');

    // Back to desktop for interactive user journey
    await page.setViewportSize({ width: 1440, height: 900 });

    // Verify Merchant Settings is NOT in customer navbar
    const navMerchantCount = await page
      .locator('header nav')
      .getByRole('button', { name: /Merchant settings/i })
      .count();
    assert(navMerchantCount === 0, 'Merchant settings must not appear in public customer navbar');

    // 3. Category & Search & Footer link check
    await page.getByRole('button', { name: 'Monitors', exact: true }).first().click();
    assert((await page.locator('.product-card').count()) === 2, 'Monitors should show 2 products');
    await page.getByRole('button', { name: 'All', exact: true }).click();
    await page.getByLabel('Search electronics catalog').fill('Keychron');
    assert((await page.locator('.product-card').count()) === 1, 'Search Keychron should show 1');
    await page.getByLabel('Search electronics catalog').fill('');

    await page.locator('footer').getByRole('button', { name: 'Tablets' }).click();
    assert((await page.locator('.product-card').count()) === 2, 'Footer Tablets link failed');
    await page.getByRole('button', { name: 'All', exact: true }).click();
    console.log('✓ Category chips, live search, and functional footer links verified');

    // 4. Footer bottom placement on short page (empty cart)
    await page.locator('.cart-pill').click();
    await page.waitForSelector('.empty-state');
    const shortFooterCheck = await page.evaluate(() => {
      const f = document.querySelector('footer')?.getBoundingClientRect();
      const m = document.querySelector('main')?.getBoundingClientRect();
      return {
        footerTop: f?.top ?? 0,
        footerBottom: f?.bottom ?? 0,
        mainBottom: m?.bottom ?? 0,
        vh: window.innerHeight,
      };
    });
    assert(
      shortFooterCheck.footerTop >= shortFooterCheck.mainBottom - 1 &&
        shortFooterCheck.footerBottom >= shortFooterCheck.vh - 2,
      `Footer did not sit cleanly at bottom on short page: ${JSON.stringify(shortFooterCheck)}`
    );
    console.log('✓ Short-page footer bottom placement verified (no content overlap)');

    // 5. Product details -> Add to Cart -> Reload persistence -> Buy Now -> Checkout -> Order Review
    await page.getByRole('button', { name: 'Shop', exact: true }).click();
    await page.locator('.product-card').first().getByRole('button', { name: 'Details', exact: true }).click();
    await page.waitForSelector('.product-detail');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'desktop-product-detail.png') });

    await page.getByRole('button', { name: 'Add to Cart' }).click();
    await page.reload({ waitUntil: 'networkidle' });
    const cartText = await page.locator('.cart-pill').innerText();
    assert(cartText.includes('Cart · 1'), `Expected persistent cart count 1, got ${cartText}`);

    await page.locator('.cart-pill').click();
    await page.getByRole('button', { name: /Increase/i }).click();
    await page.getByRole('button', { name: /Remove/i }).click();
    assert(await page.locator('.empty-state').isVisible(), 'Cart should be empty after Remove');

    await page.getByRole('button', { name: 'Shop', exact: true }).click();
    await page.getByLabel('Search electronics catalog').fill('AirPods');
    await page.locator('.product-card').first().getByRole('button', { name: 'Details', exact: true }).click();
    await page.getByRole('button', { name: 'Buy Now' }).click();
    await page.waitForSelector('.checkout-stepper');

    // Configure mock Zentro for real browser checkout test
    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }),
    });
    const { token: adminToken } = await loginRes.json();
    await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        baseUrl: mockZentro.url,
        key: 'zn_live_browser_mock_key',
        secret: 'whsec_browser_mock_secret',
      }),
    });

    await page.locator('input[name="name"]').fill('Kasun Fernando');
    await page.locator('input[name="phone"]').fill('0771234567');
    await page.locator('textarea[name="address"]').fill('102 Galle Road, Colombo 04');
    await page.locator('input[name="city"]').fill('Colombo');
    await page.locator('select[name="destinationType"]').selectOption('SAME_CITY');
    await page.locator('textarea[name="notes"]').fill('Call on arrival');
    await page.locator('input[name="isExpress"]').check();
    await page.getByRole('button', { name: /Review order/i }).click();
    await page.waitForSelector('.review-box');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'desktop-checkout-review.png') });

    const orderResponsePromise = page.waitForResponse(
      (r) => r.url().endsWith('/api/orders') && r.request().method() === 'POST'
    );
    await page.getByRole('button', { name: /Place Order/i }).click();
    const orderResponse = await orderResponsePromise;
    assert(orderResponse.status() === 201, `Expected 201 from Place Order, got ${orderResponse.status()}`);
    const orderJson = await orderResponse.json();
    createdOrderRefs.push(orderJson.ref);

    await page.waitForSelector('.confirmation-panel');
    const confirmText = await page.locator('.confirmation-panel').innerText();
    assert(confirmText.includes(orderJson.tracking), 'Confirmation should show tracking ref');
    assert(confirmText.includes('Rs. 950'), 'Confirmation should show Express delivery fee Rs. 950');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'desktop-confirmation.png') });

    await page.getByRole('button', { name: 'Track Order', exact: true }).click();
    await page.waitForSelector('.steps');
    await page.waitForSelector('.order-detail-grid');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'desktop-order-detail.png') });

    // Verify My Orders persists even if localStorage is cleared (via HttpOnly session cookie)
    await page.evaluate(() => localStorage.removeItem('techmart-orders'));
    const ordersResp1 = page.waitForResponse(
      (r) => r.url().endsWith('/api/customer/orders') && r.request().method() === 'GET'
    );
    await page.getByRole('button', { name: '← Back to My Orders' }).click();
    await ordersResp1;
    await page.waitForSelector('.order-list-card');
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('.order-list-card');
    const myOrdersText = await page.locator('.order-list-card').first().innerText();
    assert(myOrdersText.includes(orderJson.ref), 'My Orders should persist order via server session');
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'desktop-my-orders.png') });

    // Cross-customer isolation: fresh browser context cannot see Customer A's order without token
    const contextB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const pageB = await contextB.newPage();
    const unauthOrderRes = await pageB.request.get(`${baseUrl}/api/orders/${orderJson.ref}`);
    assert(unauthOrderRes.status() === 404, `Customer B must get 404 for Customer A order, got ${unauthOrderRes.status()}`);
    await pageB.goto(`${baseUrl}/orders`, { waitUntil: 'networkidle' });
    assert((await pageB.locator('.order-list-card').count()) === 0, 'Customer B must see 0 orders');
    await contextB.close();
    console.log(
      '✓ Full UI customer journey, My Orders session persistence & cross-customer isolation passed'
    );

    // 6. Separate Admin Portal UI check (via footer Admin Portal link)
    await page.locator('footer').getByRole('button', { name: 'Admin Portal', exact: true }).click();
    await page.locator('input[name="password"]').fill(process.env.ADMIN_PASSWORD || '');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForSelector('.status-grid');
    await page.getByRole('button', { name: 'Test connection' }).click();
    await page.waitForSelector('.notice-success');
    await page.getByRole('button', { name: 'Refresh history' }).click();
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'desktop-admin.png') });
    console.log('✓ Separate Admin Portal UI login, connection test, and history verified');

    assert(consoleErrors.length === 0, `Console errors observed: ${consoleErrors.join(' | ')}`);
    assert(failedRequests.length === 0, `Failed network requests: ${failedRequests.join(' | ')}`);
    console.log('✓ Zero console errors and zero failed network requests');
  } finally {
    await browser.close();
    for (const ref of createdOrderRefs) {
      await query('DELETE FROM orders WHERE ref = $1', [ref]).catch(() => {});
    }
    for (const row of stockBackup.rows) {
      await query('UPDATE products SET stock = $1 WHERE id = $2', [row.stock, row.id]).catch(
        () => {}
      );
    }
    await query('DELETE FROM merchant_settings').catch(() => {});
    for (const row of settingsBackup.rows) {
      await query(
        'INSERT INTO merchant_settings (key, value, is_encrypted, updated_at) VALUES ($1, $2, $3, NOW())',
        [row.key, row.value, row.is_encrypted]
      ).catch(() => {});
    }
    await mockZentro.close();
    server.close();
    await closePool();
  }
}

main()
  .then(() => console.log('ALL BROWSER TESTS PASSED'))
  .catch((err) => {
    console.error('BROWSER TEST FAILED:', err);
    process.exit(1);
  });
