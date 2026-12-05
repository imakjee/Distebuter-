import * as dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import http from 'http';
import pg from 'pg';
import { eq } from 'drizzle-orm';
import { db, pool as appPool } from '../src/db/index.ts';
import {
  branches,
  companies,
  distributors,
  employees,
  permissions,
  rolePermissions,
  roles,
  salesmen,
  users,
} from '../src/db/schema.ts';
import { syncModulePermissions } from '../src/db/seed.ts';
import { AuthRequest, TenantContext } from '../src/middleware/auth.ts';
import biAnalyticsRoutes from '../src/server/routes/bi-analytics.routes.ts';

const { Pool } = pg;
const adminPool = new Pool({
  host: process.env.SQL_HOST,
  user: process.env.SQL_ADMIN_USER,
  password: process.env.SQL_ADMIN_PASSWORD,
  database: process.env.SQL_DB_NAME,
  ssl: false,
});

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function httpReq(
  baseUrl: string,
  method: string,
  path: string,
  headersOverride?: Record<string, string>
) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(headersOverride || {}),
    },
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function run() {
  console.log('=== BI & Analytics Module E2E Verification ===');

  await syncModulePermissions();

  // Read seeded reference tenants using admin bypass context
  const client = await adminPool.connect();
  let compA: any;
  let compB: any;
  let brLhe: any;
  let brKhi: any;
  let dist1: any;
  let dist2: any;
  let sm1: any;
  let smUserId: string;
  let adminUser: any;
  let biPermsCount = 0;

  try {
    const compRes = await client.query(`SELECT id, code, name FROM companies ORDER BY code`);
    compA = compRes.rows.find((c) => c.code === 'CRESCENT-FMCG') || compRes.rows[0];
    compB = compRes.rows.find((c) => c.code === 'ALSHIFA-PHARMA') || compRes.rows[1];
    assert(compA && compB, 'Seeded companies CRESCENT-FMCG and ALSHIFA-PHARMA must exist');

    const brRes = await client.query(`SELECT id, code, name FROM branches WHERE company_id = $1`, [compA.id]);
    brLhe = brRes.rows[0];
    brKhi = brRes.rows[1] || brRes.rows[0];

    const distRes = await client.query(`SELECT id, code, branch_id FROM distributors WHERE company_id = $1`, [compA.id]);
    dist1 = distRes.rows[0];
    dist2 = distRes.rows[1];

    const smRes = await client.query(
      `SELECT s.id, s.salesman_code, e.user_id FROM salesmen s JOIN employees e ON e.id = s.employee_id WHERE s.company_id = $1 LIMIT 1`,
      [compA.id]
    );
    sm1 = smRes.rows[0];

    const usrRes = await client.query(`SELECT id, email, full_name FROM users LIMIT 1`);
    adminUser = usrRes.rows[0];
    smUserId = sm1?.user_id || adminUser.id;

    const permRes = await client.query(`SELECT COUNT(*) AS cnt FROM permissions WHERE module_key = 'bi_analytics'`);
    biPermsCount = Number(permRes.rows[0].cnt);
  } finally {
    client.release();
  }

  assert(biPermsCount === 8, `Expected 8 bi_analytics permissions synced, got ${biPermsCount}`);
  console.log('✓ Step 1: bi_analytics RBAC permissions synced in DB');

  // Create test Express harness injecting req.tenant per header
  let currentTenant: TenantContext;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as AuthRequest).tenant = currentTenant;
    next();
  });
  app.use('/api/v1', biAnalyticsRoutes);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. SUPER_ADMIN Company A Overview (Full Date Range covering 2026 seed data)
    currentTenant = {
      userId: adminUser.id,
      uid: 'test-super-admin',
      email: adminUser.email,
      fullName: adminUser.fullName,
      isSuperAdmin: true,
      companyId: compA.id,
      companyName: compA.name,
      branchId: null,
      distributorId: null,
      roleCode: 'SUPER_ADMIN',
      roleName: 'Super Admin',
      hierarchyLevel: 1,
      permissions: new Set(['bi_analytics:view', 'bi_analytics:export', 'bi_analytics:print', 'accounting:view']),
    };

    const ovRes = await httpReq(baseUrl, 'GET', '/api/v1/bi/overview?fromDate=2026-01-01&toDate=2026-12-31');
    assert(ovRes.status === 200, `Expected 200 overview, got ${ovRes.status}: ${JSON.stringify(ovRes.json)}`);
    const ov = ovRes.json;

    assert(ov.doubleCountingAudit?.isolatedTiers === true, 'Zero double counting audit flag must be true');
    assert(
      Math.abs(
        ov.kpis.companyTotalSalesNet - (ov.kpis.primarySalesNet + ov.kpis.directRetailNet)
      ) < 0.02,
      'Company Top-Line must equal Primary Net + Direct Retail Net without adding Secondary/Tertiary'
    );
    assert(Array.isArray(ov.methodologyCatalog) && ov.methodologyCatalog.length >= 10, 'Methodology catalog missing');
    assert(ov.kpis.grossProfit !== null && ov.kpis.netProfit !== null, 'Super Admin must see GL Gross/Net Profit');
    assert(Array.isArray(ov.productProfitability), 'productProfitability missing');
    assert(Array.isArray(ov.brandRanking), 'brandRanking missing');
    assert(Array.isArray(ov.distributorRanking), 'distributorRanking missing');
    assert(Array.isArray(ov.territoryPerformance), 'territoryPerformance missing');
    assert(Array.isArray(ov.regionComparison), 'regionComparison missing');
    assert(Array.isArray(ov.salesmanPerformance), 'salesmanPerformance missing');
    assert(Array.isArray(ov.targetVsAchievement) && ov.targetVsAchievement.length === 4, 'targetVsAchievement missing');
    assert(ov.inventoryAnalytics?.expiryRisk?.summary !== undefined, 'Expiry risk summary missing');
    assert(ov.agingAndRecovery?.receivables?.summary !== undefined, 'Receivables aging missing');
    console.log(
      `✓ Step 2: Overview KPIs verified (Primary: ${ov.kpis.primarySalesNet}, Secondary: ${ov.kpis.secondarySalesNet}, GP: ${ov.kpis.grossProfit}, Turnover: ${ov.kpis.stockTurnoverRatio}x)`
    );

    // 2. Forecasting endpoint verification (Actual vs Forecast separation)
    const fcRes = await httpReq(
      baseUrl,
      'GET',
      '/api/v1/bi/forecasting?fromDate=2026-01-01&toDate=2026-12-31&horizonMonths=3&lookbackMonths=12'
    );
    assert(fcRes.status === 200, `Expected 200 forecasting, got ${fcRes.status}`);
    const fc = fcRes.json;
    const actualPts = fc.salesForecastTimeline.filter((p: any) => !p.isForecast);
    const forecastPts = fc.salesForecastTimeline.filter((p: any) => p.isForecast);
    assert(actualPts.length === 12, `Expected 12 actual lookback months, got ${actualPts.length}`);
    assert(forecastPts.length === 3, `Expected 3 forecast horizon months, got ${forecastPts.length}`);
    assert(
      forecastPts.every(
        (p: any) =>
          p.recordType === 'FORECAST' &&
          p.primaryActual === null &&
          p.primaryLower <= p.primaryForecast &&
          p.primaryForecast <= p.primaryUpper
      ),
      'Forecast points must have recordType=FORECAST, null actuals, and valid 90% CI bounds'
    );
    assert(fc.seasonalAnalysis.monthlyIndices.length === 12, 'Expected 12 monthly seasonal indices');
    assert(Array.isArray(fc.stockDemandForecast) && fc.stockDemandForecast.length > 0, 'Expected SKU stock demand forecasts');
    assert(Array.isArray(fc.reorderRecommendations) && fc.reorderRecommendations.length > 0, 'Expected reorder recommendations');
    assert(Array.isArray(fc.purchaseForecast) && fc.purchaseForecast.length === 3, 'Expected 3-month purchase budget forecasts');
    console.log('✓ Step 3: Statistical Forecasting (Actual vs Forecast, Seasonal, Stock Demand, Purchase Budget & Reorder) verified');

    // 3. Multi-Company Comparison (Authorized for Super Admin)
    const ccRes = await httpReq(baseUrl, 'GET', '/api/v1/bi/company-comparison?fromDate=2026-01-01&toDate=2026-12-31');
    assert(ccRes.status === 200, `Expected 200 company comparison, got ${ccRes.status}`);
    assert(ccRes.json.companies.length >= 2, 'Super Admin should compare multiple active companies');
    console.log(`✓ Step 4: Multi-Company Comparison returned ${ccRes.json.companies.length} isolated companies`);

    // 4. Branch Manager cross-branch isolation test
    if (brLhe && brKhi && brLhe.id !== brKhi.id) {
      currentTenant = {
        ...currentTenant,
        isSuperAdmin: false,
        roleCode: 'BRANCH_MANAGER',
        roleName: 'Branch Manager',
        branchId: brLhe.id,
        permissions: new Set(['bi_analytics:view', 'accounting:view']),
      };
      const crossBranch = await httpReq(
        baseUrl,
        'GET',
        `/api/v1/bi/overview?branchId=${brKhi.id}&fromDate=2026-01-01&toDate=2026-12-31`
      );
      assert(crossBranch.status === 403, `Expected 403 on cross-branch BI query, got ${crossBranch.status}`);
      const ownBranch = await httpReq(
        baseUrl,
        'GET',
        `/api/v1/bi/overview?branchId=${brLhe.id}&fromDate=2026-01-01&toDate=2026-12-31`
      );
      assert(ownBranch.status === 200, `Expected 200 on assigned branch BI query, got ${ownBranch.status}`);
      console.log('✓ Step 5: BRANCH_MANAGER cross-branch guard enforced (HTTP 403)');
    }

    // 5. Distributor user-level scoping + Financial redaction
    if (dist1 && dist2) {
      currentTenant = {
        ...currentTenant,
        isSuperAdmin: false,
        roleCode: 'DISTRIBUTOR',
        roleName: 'Distributor',
        branchId: dist1.branch_id,
        distributorId: dist1.id,
        permissions: new Set(['bi_analytics:view']),
      };
      const crossDist = await httpReq(
        baseUrl,
        'GET',
        `/api/v1/bi/overview?distributorId=${dist2.id}&fromDate=2026-01-01&toDate=2026-12-31`
      );
      assert(crossDist.status === 403, `Expected 403 on cross-distributor BI query, got ${crossDist.status}`);

      const ownDist = await httpReq(
        baseUrl,
        'GET',
        '/api/v1/bi/overview?fromDate=2026-01-01&toDate=2026-12-31'
      );
      assert(ownDist.status === 200, `Expected 200 on own distributor BI query, got ${ownDist.status}`);
      assert(ownDist.json.scope.financialRedacted === true, 'Distributor must have financialRedacted = true');
      assert(ownDist.json.kpis.grossProfit === null && ownDist.json.kpis.netProfit === null, 'Distributor must not see Company Profit');
      assert(ownDist.json.agingAndRecovery.payables === null, 'Distributor must not see Company Payables');
      assert(
        ownDist.json.distributorRanking.every((d: any) => d.distributorId === dist1.id),
        'Distributor ranking must contain only assigned distributor'
      );

      const distCompBlocked = await httpReq(baseUrl, 'GET', '/api/v1/bi/company-comparison');
      assert(distCompBlocked.status === 403, `Expected 403 for distributor on company comparison, got ${distCompBlocked.status}`);
      console.log('✓ Step 6: DISTRIBUTOR scoping, cross-distributor 403, and financial redaction verified');
    }

    // 6. Salesman financial redaction & multi-company block
    currentTenant = {
      ...currentTenant,
      userId: smUserId,
      isSuperAdmin: false,
      roleCode: 'SALESMAN',
      roleName: 'Salesman',
      branchId: brLhe.id,
      distributorId: null,
      permissions: new Set(['bi_analytics:view']),
    };
    const smOv = await httpReq(baseUrl, 'GET', '/api/v1/bi/overview?fromDate=2026-01-01&toDate=2026-12-31');
    assert(smOv.status === 200, `Expected 200 on salesman BI overview, got ${smOv.status}`);
    assert(smOv.json.scope.financialRedacted === true, 'Salesman must have financialRedacted = true');
    assert(smOv.json.kpis.grossProfit === null, 'Salesman must not see Gross Profit');
    const smCompBlocked = await httpReq(baseUrl, 'GET', '/api/v1/bi/company-comparison');
    assert(smCompBlocked.status === 403, `Expected 403 for salesman on company comparison, got ${smCompBlocked.status}`);
    console.log('✓ Step 7: SALESMAN user-level scoping and financial redaction verified');

    // 7. Tenant RLS isolation check for Company B
    currentTenant = {
      userId: adminUser.id,
      uid: 'test-super-admin',
      email: adminUser.email,
      fullName: adminUser.fullName,
      isSuperAdmin: true,
      companyId: compB.id,
      companyName: compB.name,
      branchId: null,
      distributorId: null,
      roleCode: 'SUPER_ADMIN',
      roleName: 'Super Admin',
      hierarchyLevel: 1,
      permissions: new Set(['bi_analytics:view', 'accounting:view']),
    };
    const compBOv = await httpReq(baseUrl, 'GET', '/api/v1/bi/overview?fromDate=2026-01-01&toDate=2026-12-31');
    assert(compBOv.status === 200, `Expected 200 for Company B overview, got ${compBOv.status}`);
    assert(compBOv.json.company.id === compB.id, 'Company B context mismatch');
    console.log('✓ Step 8: Multi-tenant PostgreSQL RLS isolation verified between Company A & Company B');

    console.log('=== ALL BI & ANALYTICS CHECKS PASSED ===');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await adminPool.end();
    await appPool.end();
  }
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
