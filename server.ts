import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { requireAuth } from './src/middleware/auth.ts';
import dashboardRoutes from './src/server/routes/dashboard.routes.ts';
import orgRoutes from './src/server/routes/org.routes.ts';
import catalogInventoryRoutes from './src/server/routes/catalog-inventory.routes.ts';
import tradeRoutes from './src/server/routes/trade.routes.ts';
import fieldPortalFinanceRoutes from './src/server/routes/field-portal-finance.routes.ts';
import schemesRoutes from './src/server/routes/schemes.routes.ts';
import salesChannelsRoutes from './src/server/routes/sales-channels.routes.ts';
import routesBeatsRoutes from './src/server/routes/routes-beats.routes.ts';
import vanSalesRoutes from './src/server/routes/van-sales.routes.ts';
import claimsRoutes from './src/server/routes/claims.routes.ts';
import recoveryCreditRoutes from './src/server/routes/recovery-credit.routes.ts';
import warehouseLogisticsRoutes from './src/server/routes/warehouse-logistics.routes.ts';
import manufacturingRoutes from './src/server/routes/manufacturing.routes.ts';
import accountingRoutes from './src/server/routes/accounting.routes.ts';
import commissionsRoutes from './src/server/routes/commissions.routes.ts';
import stockCountRoutes from './src/server/routes/stock-count.routes.ts';
import barcodeRoutes from './src/server/routes/barcode.routes.ts';
import biAnalyticsRoutes from './src/server/routes/bi-analytics.routes.ts';
import distributorPortalRoutes from './src/server/routes/distributor-portal.routes.ts';
import mobileSalesmanRoutes from './src/server/routes/mobile-salesman.routes.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '2mb' }));

// Baseline HTTP security headers (iframe-preview & Firebase Auth popup safe)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(self)');
  next();
});

// Bounded in-memory sliding window rate limiter for API routes (single-instance scope)
const MAX_RATE_ENTRIES = 10_000;
const RATE_WINDOW_MS = 60_000;
const rateHits = new Map<string, { count: number; resetAt: number }>();

function pruneRateHits(now: number) {
  for (const [k, v] of rateHits) {
    if (v.resetAt <= now) {
      rateHits.delete(k);
    }
  }
  if (rateHits.size > MAX_RATE_ENTRIES) {
    const excess = rateHits.size - MAX_RATE_ENTRIES;
    let removed = 0;
    for (const k of rateHits.keys()) {
      rateHits.delete(k);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}

const ratePruneTimer = setInterval(() => pruneRateHits(Date.now()), RATE_WINDOW_MS);
ratePruneTimer.unref();

app.use('/api', (req, res, next) => {
  const key = req.ip || 'local';
  const now = Date.now();
  const entry = rateHits.get(key);
  if (!entry || entry.resetAt <= now) {
    if (rateHits.size >= MAX_RATE_ENTRIES) {
      pruneRateHits(now);
    }
    rateHits.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return next();
  }
  entry.count += 1;
  if (entry.count > 300) {
    return res.status(429).json({ error: 'Rate limit exceeded. Please retry shortly.' });
  }
  next();
});

// Public health endpoint (no DB probe at startup)
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'pakistan-distribution-erp', timezone: 'Asia/Karachi' });
});

// Authenticated Multi-Tenant ERP REST API v1
app.use('/api/v1/dashboard', requireAuth, dashboardRoutes);
app.use('/api/v1', requireAuth, orgRoutes);
app.use('/api/v1', requireAuth, catalogInventoryRoutes);
app.use('/api/v1', requireAuth, tradeRoutes);
app.use('/api/v1', requireAuth, distributorPortalRoutes);
app.use('/api/v1', requireAuth, mobileSalesmanRoutes);
app.use('/api/v1', requireAuth, routesBeatsRoutes);
app.use('/api/v1', requireAuth, vanSalesRoutes);
app.use('/api/v1', requireAuth, claimsRoutes);
app.use('/api/v1', requireAuth, recoveryCreditRoutes);
app.use('/api/v1', requireAuth, warehouseLogisticsRoutes);
app.use('/api/v1', requireAuth, manufacturingRoutes);
app.use('/api/v1', requireAuth, accountingRoutes);
app.use('/api/v1', requireAuth, commissionsRoutes);
app.use('/api/v1', requireAuth, stockCountRoutes);
app.use('/api/v1', requireAuth, barcodeRoutes);
app.use('/api/v1', requireAuth, fieldPortalFinanceRoutes);
app.use('/api/v1', requireAuth, schemesRoutes);
app.use('/api/v1', requireAuth, salesChannelsRoutes);
app.use('/api/v1', requireAuth, biAnalyticsRoutes);

// JSON error fallback for unknown API routes
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Pakistan Distribution ERP server running on port ${PORT}`);
  });
}

startServer();
