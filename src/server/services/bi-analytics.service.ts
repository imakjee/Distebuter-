import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import {
  branches,
  commissionStatements,
  companies,
  customers,
  distributors,
  employees,
  goodsReceipts,
  inventoryBalances,
  paymentFollowups,
  productBrands,
  productCategories,
  products,
  purchaseItems,
  purchases,
  receipts,
  recoveryTargets,
  regions,
  returns,
  salesChannelTargets,
  salesInvoiceItems,
  salesInvoices,
  salesmanVisits,
  salesmen,
  secondaryInvoiceItems,
  secondaryInvoices,
  secondaryReceipts,
  secondaryReturns,
  stockBatches,
  stockMovements,
  territories,
  tertiarySalesReports,
  userRoles,
  warehouses,
} from '../../db/schema.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { TenantContext } from '../../middleware/auth.ts';
import { computeAccountingAgingReports, computeProfitAndLoss } from './accounting-reports.service.ts';
import { todayIsoPKT } from './accounting.service.ts';
import { HttpError, isBranchScopedRole, resolveAuthenticatedSalesman, withTenantTx } from './tenant-guard.ts';

export interface BiQueryParams {
  fromDate?: string;
  toDate?: string;
  branchId?: string;
  regionId?: string;
  distributorId?: string;
  salesmanId?: string;
  brandId?: string;
  deadStockDays?: number;
  expiryHorizonDays?: number;
}

export interface BiMethodologyItem {
  key: string;
  title: string;
  category: 'SALES' | 'PROFITABILITY' | 'INVENTORY' | 'RECEIVABLES' | 'FORECASTING';
  formula: string;
  verifiedSources: string[];
  doubleCountGuard: string;
  notes?: string;
}

export interface BiResolvedScope {
  fromDate: string;
  toDate: string;
  prevFromDate: string;
  prevToDate: string;
  periodDays: number;
  branchId: string | null;
  regionId: string | null;
  distributorId: string | null;
  salesmanId: string | null;
  brandId: string | null;
  deadStockDays: number;
  expiryHorizonDays: number;
  canViewCompanyFinancials: boolean;
  canViewPayables: boolean;
  isDistributorScoped: boolean;
  isSalesmanScoped: boolean;
  isBranchScoped: boolean;
}

function addDaysIso(dateStr: string, delta: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function diffDaysIso(fromStr: string, toStr: string): number {
  const a = new Date(`${fromStr}T00:00:00Z`).getTime();
  const b = new Date(`${toStr}T00:00:00Z`).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return 1;
  return Math.max(1, Math.round((b - a) / 86_400_000) + 1);
}

function firstDayOfMonthIso(dateStr: string): string {
  return `${dateStr.slice(0, 7)}-01`;
}

function enumerateMonths(fromDate: string, toDate: string): string[] {
  const startY = Number(fromDate.slice(0, 4));
  const startM = Number(fromDate.slice(5, 7));
  const endY = Number(toDate.slice(0, 4));
  const endM = Number(toDate.slice(5, 7));
  const out: string[] = [];
  let y = startY;
  let m = startM;
  for (let i = 0; i < 60; i++) {
    const code = `${y}-${String(m).padStart(2, '0')}`;
    out.push(code);
    if (y > endY || (y === endY && m >= endM)) break;
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

export const BI_METHODOLOGY_CATALOG: BiMethodologyItem[] = [
  {
    key: 'primary_sales',
    title: 'Primary Sales (Net)',
    category: 'SALES',
    formula: 'SUM(sales_invoices.net_total WHERE status = POSTED AND distributor_id IS NOT NULL) − SUM(approved distributor returns)',
    verifiedSources: ['sales_invoices (POSTED)', 'returns (APPROVED)'],
    doubleCountGuard: 'Strictly isolated from Secondary Sales & Tertiary Offtake; represents factory/company billing to distributors.',
  },
  {
    key: 'secondary_sales',
    title: 'Secondary Sales (Distributor → Retailer)',
    category: 'SALES',
    formula: 'SUM(secondary_invoices.net_total WHERE status = POSTED) − SUM(secondary_returns.total_amount WHERE status = APPROVED)',
    verifiedSources: ['secondary_invoices (POSTED)', 'secondary_returns (APPROVED)'],
    doubleCountGuard: 'Tracked solely as channel sell-through from distributor stock; NEVER summed into Company Primary Sales or Company GL Revenue.',
  },
  {
    key: 'sales_growth',
    title: 'Period-over-Period Sales Growth %',
    category: 'SALES',
    formula: '((Current Period Net Sales − Prior Equal-Length Period Net Sales) / Prior Period Net Sales) × 100',
    verifiedSources: ['sales_invoices (POSTED)', 'secondary_invoices (POSTED)', 'returns (APPROVED)'],
    doubleCountGuard: 'Primary Growth and Secondary Growth are calculated independently on their respective ledgers.',
  },
  {
    key: 'gross_net_profit',
    title: 'Gross Profit & Net Profit (GL-Derived)',
    category: 'PROFITABILITY',
    formula: 'Gross Profit = GL Revenue − GL COGS; Net Profit = Gross Profit − GL Operating Expenses − GL Tax Expense',
    verifiedSources: ['journal_entries (POSTED/REVERSED excluding CLOSING)', 'accounts (INCOME, EXPENSE)'],
    doubleCountGuard: 'Derived from Double-Entry Accounting P&L service (or posted sales_invoice_items when brand/region sliced) — excludes secondary invoices.',
  },
  {
    key: 'product_profitability',
    title: 'Product Profitability',
    category: 'PROFITABILITY',
    formula: 'Net Excl. Tax = SUM(line_total − tax_amount); COGS = SUM((base_qty + free_base_qty) × cost_price); Margin % = (Gross Profit / Net Excl. Tax) × 100',
    verifiedSources: ['sales_invoice_items', 'sales_invoices (POSTED)', 'products'],
    doubleCountGuard: 'Only company posted sales_invoice_items contribute to Company Margin; Secondary Qty is displayed as a separate velocity column.',
  },
  {
    key: 'distributor_territory_salesman',
    title: 'Distributor, Territory & Salesman Performance',
    category: 'SALES',
    formula: 'Distributor Score = Primary Intake + Secondary Sell-Through Ratio + Collection Rate %; Salesman Strike Rate = (Productive Visits / Total Check-ins) × 100',
    verifiedSources: ['distributors', 'territories', 'regions', 'salesmen', 'salesman_visits', 'commission_statements'],
    doubleCountGuard: 'Salesman Primary and Secondary revenues are shown in separate columns without cross-tier inflation.',
  },
  {
    key: 'target_achievement',
    title: 'Target vs Achievement %',
    category: 'SALES',
    formula: '(Actual Verified Period Value / Channel or Recovery Target for Overlapping Months) × 100',
    verifiedSources: ['sales_channel_targets', 'recovery_targets', 'salesmen.monthly_sales_target'],
    doubleCountGuard: 'Each channel target (PRIMARY, SECONDARY, TERTIARY, RECOVERY) is matched exclusively against its own verified ledger.',
  },
  {
    key: 'stock_turnover',
    title: 'Stock Turnover Ratio & DIO',
    category: 'INVENTORY',
    formula: 'Annualized COGS = Period Outbound COGS × (365 / Period Days); Turnover = Annualized COGS / Current Inventory Value; DIO = 365 / Turnover',
    verifiedSources: ['inventory_balances (available_qty × weighted_avg_cost)', 'sales_invoices.cogs_total', 'stock_movements (SALE_OUT, PRODUCTION_ISSUE)'],
    doubleCountGuard: 'Uses company warehouse balances only (excludes distributor-owned stock in distributor_inventory_balances).',
  },
  {
    key: 'dead_slow_fast_stock',
    title: 'Dead, Slow-Moving & Fast-Moving Stock',
    category: 'INVENTORY',
    formula: 'Dead = On-hand > 0 with 0 outbound units for ≥ N days (default 90d); Slow = Days of Cover > 90d; Fast = Days of Cover ≤ 45d or Top Velocity Quartile',
    verifiedSources: ['inventory_balances', 'stock_movements (SALE_OUT, PRODUCTION_ISSUE)', 'sales_invoice_items'],
    doubleCountGuard: 'Deduplicates outbound velocity strictly on company stock_movements / posted sales_invoice_items.',
  },
  {
    key: 'expiry_risk',
    title: 'Batch Expiry Risk',
    category: 'INVENTORY',
    formula: 'Sum of (available_qty + reserved_qty + damaged_qty) × weighted_avg_cost grouped by days to batch expiry: Expired (≤0d), Critical (1–30d), Warning (31–60d), Watch (61–90d)',
    verifiedSources: ['stock_batches (expiry_date)', 'inventory_balances', 'warehouses'],
    doubleCountGuard: 'Aggregates strictly on live non-zero batch balances scoped by active warehouse/branch.',
  },
  {
    key: 'aging_recovery',
    title: 'Outstanding Aging & Recovery Performance',
    category: 'RECEIVABLES',
    formula: 'FIFO Open Document Aging (0–30, 31–60, 61–90, 90+ days) reconciled to GL AR/AP Control; Recovery % = Period Receipts / (Recovery Target or Billed Net)',
    verifiedSources: ['receipts', 'secondary_receipts', 'payment_followups', 'accounting_aging_reports'],
    doubleCountGuard: 'Company Receipts and Distributor Secondary Receipts are reported separately; AR/AP matches posted GL control accounts.',
  },
  {
    key: 'forecasting_models',
    title: 'Statistical Forecasting (Sales, Demand, Purchase & Seasonal)',
    category: 'FORECASTING',
    formula: 'Forecast[t+h] = max(0, (WMA(recent 3m) + 0.35 × OLS_Slope × h) × SeasonalIndex[month]); 90% CI = Forecast ± 1.645 × σ × √h',
    verifiedSources: ['Trailing 12m sales_invoices', 'secondary_invoices', 'stock_movements', 'purchases', 'goods_receipts', 'trade_schemes'],
    doubleCountGuard: 'Forecast figures are strictly flagged (isForecast: true) and never blended into Actual totals; Primary and Secondary models run independently.',
  },
];

export async function resolveBiScope(
  tx: any,
  tenant: TenantContext,
  params: BiQueryParams
): Promise<BiResolvedScope> {
  const today = todayIsoPKT();
  const toDate = params.toDate && /^\d{4}-\d{2}-\d{2}$/.test(params.toDate) ? params.toDate : today;
  const fromDate =
    params.fromDate && /^\d{4}-\d{2}-\d{2}$/.test(params.fromDate)
      ? params.fromDate
      : firstDayOfMonthIso(toDate);

  if (fromDate > toDate) {
    throw new HttpError(400, 'Invalid date range: fromDate cannot be after toDate.');
  }

  const periodDays = diffDaysIso(fromDate, toDate);
  const prevToDate = addDaysIso(fromDate, -1);
  const prevFromDate = addDaysIso(prevToDate, -(periodDays - 1));

  // Branch access enforcement
  const branchScoped = isBranchScopedRole(tenant);
  if (branchScoped && params.branchId && params.branchId !== tenant.branchId) {
    throw new HttpError(
      403,
      `Forbidden: ${tenant.roleCode} cannot access BI analytics outside assigned branch.`
    );
  }
  const branchId = branchScoped ? tenant.branchId! : params.branchId || null;

  // Distributor user-level enforcement
  const isDistributorScoped = tenant.roleCode === 'DISTRIBUTOR' && !tenant.isSuperAdmin;
  if (isDistributorScoped) {
    if (!tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: Distributor user is not linked to a distributor profile.');
    }
    if (params.distributorId && params.distributorId !== tenant.distributorId) {
      throw new HttpError(403, 'Forbidden: Cannot access BI analytics for another distributor.');
    }
  }
  if (!tenant.isSuperAdmin && tenant.roleCode === 'CUSTOMER') {
    throw new HttpError(403, 'Forbidden: Customers cannot access company BI analytics.');
  }

  let distributorId: string | null = isDistributorScoped
    ? tenant.distributorId!
    : params.distributorId || null;

  // Salesman user-level enforcement (pin both salesmanId and linked distributorId)
  const isSalesmanScoped = tenant.roleCode === 'SALESMAN' && !tenant.isSuperAdmin;
  let salesmanId: string | null = params.salesmanId || null;
  if (isSalesmanScoped) {
    const callerSm = await resolveAuthenticatedSalesman(tx, tenant);
    const linkedSalesmanId = callerSm.id;
    const linkedDistributorId = callerSm.distributorId ?? null;
    if (params.salesmanId && params.salesmanId !== linkedSalesmanId) {
      throw new HttpError(403, 'Forbidden: Salesman cannot view performance analytics for another salesman.');
    }
    if (linkedDistributorId && params.distributorId && params.distributorId !== linkedDistributorId) {
      throw new HttpError(403, 'Forbidden: Salesman cannot view BI analytics for another distributor.');
    }
    if (linkedDistributorId) {
      distributorId = linkedDistributorId;
    }
    salesmanId = linkedSalesmanId;
  }

  const canViewCompanyFinancials =
    !isDistributorScoped &&
    !isSalesmanScoped &&
    tenant.roleCode !== 'CUSTOMER' &&
    (tenant.isSuperAdmin ||
      tenant.permissions.has('accounting:view') ||
      ['GROUP_ADMIN', 'COMPANY_ADMIN', 'GENERAL_MANAGER', 'REGIONAL_MANAGER', 'BRANCH_MANAGER', 'ACCOUNTANT'].includes(
        tenant.roleCode
      ));

  const canViewPayables = canViewCompanyFinancials;

  return {
    fromDate,
    toDate,
    prevFromDate,
    prevToDate,
    periodDays,
    branchId,
    regionId: params.regionId || null,
    distributorId,
    salesmanId,
    brandId: params.brandId || null,
    deadStockDays: Math.max(15, Math.min(365, Number(params.deadStockDays || 90))),
    expiryHorizonDays: Math.max(15, Math.min(365, Number(params.expiryHorizonDays || 90))),
    canViewCompanyFinancials,
    canViewPayables,
    isDistributorScoped,
    isSalesmanScoped,
    isBranchScoped: branchScoped,
  };
}

export async function computeBiOverview(tenant: TenantContext, params: BiQueryParams = {}) {
  return await withTenantTx(tenant, async (tx) => {
    const scope = await resolveBiScope(tx, tenant, params);
    const cid = tenant.companyId;

    // Reference master records
    const [
      companyRow,
      branchRows,
      regionRows,
      territoryRows,
      whRows,
      brandRows,
      catRows,
      productRows,
      distRows,
      custRows,
      salesmanRows,
      employeeRows,
    ] = await Promise.all([
      tx.select().from(companies).where(eq(companies.id, cid)).limit(1).then((r: any[]) => r[0]),
      tx.select().from(branches).where(eq(branches.companyId, cid)).orderBy(asc(branches.name)),
      tx.select().from(regions).where(eq(regions.companyId, cid)).orderBy(asc(regions.name)),
      tx.select().from(territories).where(eq(territories.companyId, cid)).orderBy(asc(territories.name)),
      tx.select().from(warehouses).where(eq(warehouses.companyId, cid)).orderBy(asc(warehouses.name)),
      tx.select().from(productBrands).where(eq(productBrands.companyId, cid)).orderBy(asc(productBrands.name)),
      tx.select().from(productCategories).where(eq(productCategories.companyId, cid)),
      tx.select().from(products).where(eq(products.companyId, cid)).orderBy(asc(products.name)),
      tx.select().from(distributors).where(eq(distributors.companyId, cid)).orderBy(asc(distributors.businessName)),
      tx.select().from(customers).where(eq(customers.companyId, cid)),
      tx.select().from(salesmen).where(eq(salesmen.companyId, cid)),
      tx.select().from(employees).where(eq(employees.companyId, cid)),
    ]);

    const branchMap = new Map<string, any>(branchRows.map((b: any) => [b.id, b]));
    const regionMap = new Map<string, any>(regionRows.map((r: any) => [r.id, r]));
    const territoryMap = new Map<string, any>(territoryRows.map((t: any) => [t.id, t]));
    const whMap = new Map<string, any>(whRows.map((w: any) => [w.id, w]));
    const brandMap = new Map<string, any>(brandRows.map((b: any) => [b.id, b]));
    const catMap = new Map<string, any>(catRows.map((c: any) => [c.id, c]));
    const productMap = new Map<string, any>(productRows.map((p: any) => [p.id, p]));
    const distMap = new Map<string, any>(distRows.map((d: any) => [d.id, d]));
    const custMap = new Map<string, any>(custRows.map((c: any) => [c.id, c]));
    const empMap = new Map<string, any>(employeeRows.map((e: any) => [e.id, e]));
    const salesmanMap = new Map<string, any>(
      salesmanRows.map((s: any) => [
        s.id,
        {
          ...s,
          fullName: empMap.get(s.employeeId)?.fullName ?? s.salesmanCode,
        },
      ])
    );

    const resolveRegionIdForBranch = (branchId?: string | null): string | null => {
      if (!branchId) return null;
      return branchMap.get(branchId)?.regionId ?? null;
    };
    const resolveTerritoryId = (distId?: string | null, custId?: string | null, explicitTerrId?: string | null): string | null => {
      if (explicitTerrId) return explicitTerrId;
      if (custId && custMap.get(custId)?.territoryId) return custMap.get(custId).territoryId;
      if (distId && distMap.get(distId)?.territoryId) return distMap.get(distId).territoryId;
      return null;
    };
    const resolveRegionIdForRecord = (
      branchId?: string | null,
      distId?: string | null,
      custId?: string | null,
      explicitTerrId?: string | null
    ): string | null => {
      const terrId = resolveTerritoryId(distId, custId, explicitTerrId);
      if (terrId && territoryMap.get(terrId)?.regionId) return territoryMap.get(terrId).regionId;
      return resolveRegionIdForBranch(branchId);
    };

    const matchesScopeFilters = (rec: {
      branchId?: string | null;
      distributorId?: string | null;
      salesmanId?: string | null;
      customerId?: string | null;
      territoryId?: string | null;
    }) => {
      if (scope.branchId && rec.branchId !== scope.branchId) return false;
      if (scope.distributorId && rec.distributorId !== scope.distributorId) return false;
      if (scope.salesmanId && rec.salesmanId !== scope.salesmanId) return false;
      if (scope.regionId) {
        const regId = resolveRegionIdForRecord(
          rec.branchId,
          rec.distributorId,
          rec.customerId,
          rec.territoryId
        );
        if (regId !== scope.regionId) return false;
      }
      return true;
    };

    // Fetch operational ledgers for current + previous comparison windows
    const [
      allPrimaryInvoices,
      allReturns,
      allSecondaryInvoices,
      allSecondaryReturns,
      allTertiary,
      allReceipts,
      allSecondaryReceipts,
      allFollowups,
      allChannelTargets,
      allRecoveryTargets,
      allVisits,
      allCommissionStmts,
      invBalRows,
      batchRows,
      movementRows,
    ] = await Promise.all([
      tx
        .select()
        .from(salesInvoices)
        .where(and(eq(salesInvoices.companyId, cid), eq(salesInvoices.status, 'POSTED'))),
      tx
        .select()
        .from(returns)
        .where(and(eq(returns.companyId, cid), eq(returns.status, 'APPROVED'))),
      tx
        .select()
        .from(secondaryInvoices)
        .where(and(eq(secondaryInvoices.companyId, cid), eq(secondaryInvoices.status, 'POSTED'))),
      tx
        .select()
        .from(secondaryReturns)
        .where(and(eq(secondaryReturns.companyId, cid), eq(secondaryReturns.status, 'APPROVED'))),
      tx.select().from(tertiarySalesReports).where(eq(tertiarySalesReports.companyId, cid)),
      tx.select().from(receipts).where(eq(receipts.companyId, cid)),
      tx.select().from(secondaryReceipts).where(eq(secondaryReceipts.companyId, cid)),
      tx.select().from(paymentFollowups).where(eq(paymentFollowups.companyId, cid)),
      tx.select().from(salesChannelTargets).where(eq(salesChannelTargets.companyId, cid)),
      tx.select().from(recoveryTargets).where(eq(recoveryTargets.companyId, cid)),
      tx.select().from(salesmanVisits).where(eq(salesmanVisits.companyId, cid)),
      tx.select().from(commissionStatements).where(eq(commissionStatements.companyId, cid)),
      tx.select().from(inventoryBalances).where(eq(inventoryBalances.companyId, cid)),
      tx.select().from(stockBatches).where(eq(stockBatches.companyId, cid)),
      tx
        .select()
        .from(stockMovements)
        .where(eq(stockMovements.companyId, cid))
        .orderBy(desc(stockMovements.createdAt)),
    ]);

    const curPrimaryInvoicesAll = allPrimaryInvoices.filter(
      (i: any) => i.invoiceDate >= scope.fromDate && i.invoiceDate <= scope.toDate && matchesScopeFilters(i)
    );
    const prevPrimaryInvoicesAll = allPrimaryInvoices.filter(
      (i: any) => i.invoiceDate >= scope.prevFromDate && i.invoiceDate <= scope.prevToDate && matchesScopeFilters(i)
    );

    const curInvIds = curPrimaryInvoicesAll.map((i: any) => i.id);
    const prevInvIds = prevPrimaryInvoicesAll.map((i: any) => i.id);
    const curSecAll = allSecondaryInvoices.filter(
      (i: any) => i.invoiceDate >= scope.fromDate && i.invoiceDate <= scope.toDate && matchesScopeFilters(i)
    );
    const prevSecAll = allSecondaryInvoices.filter(
      (i: any) => i.invoiceDate >= scope.prevFromDate && i.invoiceDate <= scope.prevToDate && matchesScopeFilters(i)
    );

    const [curPrimaryItems, prevPrimaryItems, curSecondaryItems] = await Promise.all([
      curInvIds.length > 0
        ? tx.select().from(salesInvoiceItems).where(inArray(salesInvoiceItems.salesInvoiceId, curInvIds))
        : Promise.resolve([]),
      prevInvIds.length > 0
        ? tx.select().from(salesInvoiceItems).where(inArray(salesInvoiceItems.salesInvoiceId, prevInvIds))
        : Promise.resolve([]),
      curSecAll.length > 0
        ? tx
            .select()
            .from(secondaryInvoiceItems)
            .where(inArray(secondaryInvoiceItems.secondaryInvoiceId, curSecAll.map((s: any) => s.id)))
        : Promise.resolve([]),
    ]);

    // When brandId filter is applied, derive invoice totals from matching product lines
    const buildInvoiceBrandTotals = (invList: any[], itemList: any[]) => {
      if (!scope.brandId) {
        return new Map<string, { net: number; gross: number; tax: number; cogs: number }>(
          invList.map((i: any) => [
            i.id,
            {
              net: Number(i.netTotal || 0),
              gross: Number(i.subtotal || 0),
              tax: Number(i.taxTotal || 0),
              cogs: Number(i.cogsTotal || 0),
            },
          ])
        );
      }
      const m = new Map<string, { net: number; gross: number; tax: number; cogs: number }>();
      for (const it of itemList) {
        const prod = productMap.get(it.productId);
        if (!prod || prod.brandId !== scope.brandId) continue;
        const invId = it.salesInvoiceId ?? it.secondaryInvoiceId;
        const cur = m.get(invId) || { net: 0, gross: 0, tax: 0, cogs: 0 };
        const lineTot = Number(it.lineTotal || 0);
        const tax = Number(it.taxAmount || 0);
        const qtyAll = Number(it.baseQty || 0) + Number(it.freeBaseQty || 0);
        const cogs = qtyAll * Number(it.costPrice || 0);
        cur.net = round2(cur.net + lineTot);
        cur.gross = round2(cur.gross + (lineTot - tax));
        cur.tax = round2(cur.tax + tax);
        cur.cogs = round2(cur.cogs + cogs);
        m.set(invId, cur);
      }
      return m;
    };

    const curPrimaryBrandMap = buildInvoiceBrandTotals(curPrimaryInvoicesAll, curPrimaryItems);
    const prevPrimaryBrandMap = buildInvoiceBrandTotals(prevPrimaryInvoicesAll, prevPrimaryItems);
    const curPrimaryInvoices = scope.brandId
      ? curPrimaryInvoicesAll.filter((i: any) => curPrimaryBrandMap.has(i.id))
      : curPrimaryInvoicesAll;
    const prevPrimaryInvoices = scope.brandId
      ? prevPrimaryInvoicesAll.filter((i: any) => prevPrimaryBrandMap.has(i.id))
      : prevPrimaryInvoicesAll;

    // Secondary items needed for brand filtering in prev window if brandId specified
    let prevSecItems: any[] = [];
    if (scope.brandId && prevSecAll.length > 0) {
      prevSecItems = await tx
        .select()
        .from(secondaryInvoiceItems)
        .where(inArray(secondaryInvoiceItems.secondaryInvoiceId, prevSecAll.map((s: any) => s.id)));
    }
    const curSecBrandMap = buildInvoiceBrandTotals(curSecAll, curSecondaryItems);
    const prevSecBrandMap = buildInvoiceBrandTotals(prevSecAll, prevSecItems);
    const curSecInvoices = scope.brandId
      ? curSecAll.filter((i: any) => curSecBrandMap.has(i.id))
      : curSecAll;
    const prevSecInvoices = scope.brandId
      ? prevSecAll.filter((i: any) => prevSecBrandMap.has(i.id))
      : prevSecAll;

    const SALES_RETURN_TYPES = new Set([
      'SALES_RETURN',
      'DISTRIBUTOR_RETURN',
      'DAMAGED_CLAIM',
      'EXPIRED_CLAIM',
      'SHORT_SUPPLY',
    ]);
    const filterReturnsWindow = (from: string, to: string) =>
      allReturns.filter((r: any) => {
        const dt = r.createdAt ? new Date(r.createdAt).toISOString().slice(0, 10) : '';
        if (dt < from || dt > to) return false;
        if (!SALES_RETURN_TYPES.has(r.returnType)) return false;
        return matchesScopeFilters({
          branchId: r.branchId,
          distributorId: r.distributorId,
          customerId: r.customerId,
        });
      });

    const curReturns = scope.brandId ? [] : filterReturnsWindow(scope.fromDate, scope.toDate);
    const prevReturns = scope.brandId ? [] : filterReturnsWindow(scope.prevFromDate, scope.prevToDate);

    const curSecReturns = scope.brandId
      ? []
      : allSecondaryReturns.filter(
          (r: any) => r.returnDate >= scope.fromDate && r.returnDate <= scope.toDate && matchesScopeFilters(r)
        );
    const prevSecReturns = scope.brandId
      ? []
      : allSecondaryReturns.filter(
          (r: any) =>
            r.returnDate >= scope.prevFromDate && r.returnDate <= scope.prevToDate && matchesScopeFilters(r)
        );

    // 1. Primary Sales vs Direct Company Retail vs Secondary Sales vs Tertiary Offtake
    let primarySalesGross = 0;
    let directRetailGross = 0;
    let companyInvoiceCogs = 0;
    let companyInvoiceNetExclTax = 0;

    for (const inv of curPrimaryInvoices) {
      const t = curPrimaryBrandMap.get(inv.id)!;
      if (inv.distributorId) {
        primarySalesGross = round2(primarySalesGross + t.net);
      } else {
        directRetailGross = round2(directRetailGross + t.net);
      }
      companyInvoiceCogs = round2(companyInvoiceCogs + t.cogs);
      companyInvoiceNetExclTax = round2(companyInvoiceNetExclTax + (t.net - t.tax));
    }

    const primaryReturnsAmount = round2(
      curReturns.filter((r: any) => r.distributorId).reduce((s: number, r: any) => s + Number(r.totalAmount || 0), 0)
    );
    const directReturnsAmount = round2(
      curReturns.filter((r: any) => !r.distributorId).reduce((s: number, r: any) => s + Number(r.totalAmount || 0), 0)
    );
    const primarySalesNet = round2(primarySalesGross - primaryReturnsAmount);
    const directRetailNet = round2(directRetailGross - directReturnsAmount);
    const companyTotalSalesNet = round2(primarySalesNet + directRetailNet);

    let prevPrimaryGross = 0;
    let prevDirectGross = 0;
    for (const inv of prevPrimaryInvoices) {
      const t = prevPrimaryBrandMap.get(inv.id)!;
      if (inv.distributorId) prevPrimaryGross = round2(prevPrimaryGross + t.net);
      else prevDirectGross = round2(prevDirectGross + t.net);
    }
    const prevPrimaryReturns = round2(
      prevReturns.filter((r: any) => r.distributorId).reduce((s: number, r: any) => s + Number(r.totalAmount || 0), 0)
    );
    const prevDirectReturns = round2(
      prevReturns.filter((r: any) => !r.distributorId).reduce((s: number, r: any) => s + Number(r.totalAmount || 0), 0)
    );
    const prevPrimaryNet = round2(prevPrimaryGross - prevPrimaryReturns);
    const prevCompanyTotalNet = round2(prevPrimaryNet + (prevDirectGross - prevDirectReturns));

    const secondarySalesGross = round2(
      curSecInvoices.reduce((s: number, inv: any) => s + (curSecBrandMap.get(inv.id)?.net ?? 0), 0)
    );
    const secondaryReturnsAmount = round2(
      curSecReturns.reduce((s: number, r: any) => s + Number(r.totalAmount || 0), 0)
    );
    const secondarySalesNet = round2(secondarySalesGross - secondaryReturnsAmount);

    const prevSecondaryGross = round2(
      prevSecInvoices.reduce((s: number, inv: any) => s + (prevSecBrandMap.get(inv.id)?.net ?? 0), 0)
    );
    const prevSecondaryReturns = round2(
      prevSecReturns.reduce((s: number, r: any) => s + Number(r.totalAmount || 0), 0)
    );
    const prevSecondaryNet = round2(prevSecondaryGross - prevSecondaryReturns);

    const curTertiaryRows = scope.brandId
      ? []
      : allTertiary.filter(
          (t: any) => t.saleDate >= scope.fromDate && t.saleDate <= scope.toDate && matchesScopeFilters(t)
        );
    const tertiaryOfftakeAmount = round2(
      curTertiaryRows.reduce((s: number, t: any) => s + Number(t.totalAmount || 0), 0)
    );
    const tertiaryOfftakeQty = round2(
      curTertiaryRows.reduce((s: number, t: any) => s + Number(t.totalQtyBase || 0), 0)
    );

    const calcGrowthPct = (cur: number, prev: number): number | null => {
      if (prev === 0) return cur > 0 ? 100 : 0;
      return round2(((cur - prev) / Math.abs(prev)) * 100);
    };
    const primaryGrowthPct = calcGrowthPct(primarySalesNet, prevPrimaryNet);
    const secondaryGrowthPct = calcGrowthPct(secondarySalesNet, prevSecondaryNet);
    const companySalesGrowthPct = calcGrowthPct(companyTotalSalesNet, prevCompanyTotalNet);

    // 2. Profitability (GL P&L when company/branch level, redacted for Distributor/Salesman)
    let grossProfit: number | null = null;
    let grossMarginPct: number | null = null;
    let netProfit: number | null = null;
    let netMarginPct: number | null = null;
    let glRevenue: number | null = null;
    let glCogs: number | null = null;
    let operatingExpenses: number | null = null;
    let profitSourceMode: 'GL_LEDGER' | 'SCOPED_INVOICE_MARGIN' | 'REDACTED' = 'REDACTED';

    if (scope.canViewCompanyFinancials) {
      const canUseDirectGl = !scope.distributorId && !scope.salesmanId && !scope.brandId && !scope.regionId;
      if (canUseDirectGl) {
        const pnl = await computeProfitAndLoss(tx, cid, {
          fromDate: scope.fromDate,
          toDate: scope.toDate,
          branchId: scope.branchId || undefined,
        });
        glRevenue = pnl.summary.totalRevenue;
        glCogs = pnl.summary.totalCogs;
        grossProfit = pnl.summary.grossProfit;
        grossMarginPct = pnl.summary.grossMarginPct;
        operatingExpenses = round2(pnl.summary.totalOperatingExpenses + pnl.summary.totalTaxExpense);
        netProfit = pnl.summary.netProfit;
        netMarginPct = pnl.summary.netMarginPct;
        profitSourceMode = 'GL_LEDGER';
      } else {
        glRevenue = companyInvoiceNetExclTax;
        glCogs = companyInvoiceCogs;
        grossProfit = round2(companyInvoiceNetExclTax - companyInvoiceCogs);
        grossMarginPct =
          companyInvoiceNetExclTax > 0 ? round2((grossProfit / companyInvoiceNetExclTax) * 100) : 0;
        operatingExpenses = null;
        netProfit = null;
        netMarginPct = null;
        profitSourceMode = 'SCOPED_INVOICE_MARGIN';
      }
    }

    // 3. Monthly Trend (Actuals only, Primary vs Secondary vs Direct Retail)
    const monthsInRange = enumerateMonths(scope.fromDate, scope.toDate);
    const monthlyTrendMap = new Map<
      string,
      {
        periodMonth: string;
        recordType: 'ACTUAL';
        isForecast: false;
        primarySales: number;
        directRetailSales: number;
        secondarySales: number;
        tertiaryOfftake: number;
        receiptsCollected: number;
      }
    >();
    for (const pm of monthsInRange) {
      monthlyTrendMap.set(pm, {
        periodMonth: pm,
        recordType: 'ACTUAL',
        isForecast: false,
        primarySales: 0,
        directRetailSales: 0,
        secondarySales: 0,
        tertiaryOfftake: 0,
        receiptsCollected: 0,
      });
    }
    const ensureMonthBucket = (pm: string) => {
      if (!monthlyTrendMap.has(pm)) {
        monthlyTrendMap.set(pm, {
          periodMonth: pm,
          recordType: 'ACTUAL',
          isForecast: false,
          primarySales: 0,
          directRetailSales: 0,
          secondarySales: 0,
          tertiaryOfftake: 0,
          receiptsCollected: 0,
        });
      }
      return monthlyTrendMap.get(pm)!;
    };

    for (const inv of curPrimaryInvoices) {
      const b = ensureMonthBucket(inv.invoiceDate.slice(0, 7));
      const t = curPrimaryBrandMap.get(inv.id)!;
      if (inv.distributorId) b.primarySales = round2(b.primarySales + t.net);
      else b.directRetailSales = round2(b.directRetailSales + t.net);
    }
    for (const r of curReturns) {
      const dt = new Date(r.createdAt).toISOString().slice(0, 7);
      const b = ensureMonthBucket(dt);
      const amt = Number(r.totalAmount || 0);
      if (r.distributorId) b.primarySales = round2(b.primarySales - amt);
      else b.directRetailSales = round2(b.directRetailSales - amt);
    }
    for (const inv of curSecInvoices) {
      const b = ensureMonthBucket(inv.invoiceDate.slice(0, 7));
      b.secondarySales = round2(b.secondarySales + (curSecBrandMap.get(inv.id)?.net ?? 0));
    }
    for (const r of curSecReturns) {
      const b = ensureMonthBucket(r.returnDate.slice(0, 7));
      b.secondarySales = round2(b.secondarySales - Number(r.totalAmount || 0));
    }
    for (const t of curTertiaryRows) {
      const b = ensureMonthBucket(t.saleDate.slice(0, 7));
      b.tertiaryOfftake = round2(b.tertiaryOfftake + Number(t.totalAmount || 0));
    }

    const curReceipts = allReceipts.filter((r: any) => {
      if (r.receiptDate < scope.fromDate || r.receiptDate > scope.toDate) return false;
      return matchesScopeFilters({
        branchId: r.branchId,
        distributorId: r.distributorId,
        salesmanId: r.salesmanId,
        customerId: r.customerId,
      });
    });
    for (const r of curReceipts) {
      const b = ensureMonthBucket(r.receiptDate.slice(0, 7));
      b.receiptsCollected = round2(b.receiptsCollected + Number(r.amount || 0));
    }
    const monthlyTrend = Array.from(monthlyTrendMap.values()).sort((a, b) =>
      a.periodMonth.localeCompare(b.periodMonth)
    );

    // 4. Product Profitability & Brand Ranking
    const prodStatsMap = new Map<
      string,
      {
        productId: string;
        sku: string;
        name: string;
        brandId: string | null;
        brandName: string;
        categoryName: string;
        primaryQty: number;
        freeQty: number;
        primaryRevenueExclTax: number;
        primaryRevenueInclTax: number;
        cogs: number;
        secondaryQty: number;
        secondaryRevenue: number;
      }
    >();

    const ensureProdStat = (prodId: string) => {
      if (!prodStatsMap.has(prodId)) {
        const p = productMap.get(prodId);
        const br = p?.brandId ? brandMap.get(p.brandId) : null;
        const cat = p?.categoryId ? catMap.get(p.categoryId) : null;
        prodStatsMap.set(prodId, {
          productId: prodId,
          sku: p?.sku ?? 'SKU',
          name: p?.name ?? 'Unknown Product',
          brandId: p?.brandId ?? null,
          brandName: br?.name ?? 'Unbranded',
          categoryName: cat?.name ?? 'Uncategorized',
          primaryQty: 0,
          freeQty: 0,
          primaryRevenueExclTax: 0,
          primaryRevenueInclTax: 0,
          cogs: 0,
          secondaryQty: 0,
          secondaryRevenue: 0,
        });
      }
      return prodStatsMap.get(prodId)!;
    };

    for (const it of curPrimaryItems) {
      const p = productMap.get(it.productId);
      if (scope.brandId && p?.brandId !== scope.brandId) continue;
      const st = ensureProdStat(it.productId);
      const qty = Number(it.baseQty || 0);
      const freeQ = Number(it.freeBaseQty || 0);
      const lineTot = Number(it.lineTotal || 0);
      const tax = Number(it.taxAmount || 0);
      const cost = (qty + freeQ) * Number(it.costPrice || 0);
      st.primaryQty = round2(st.primaryQty + qty);
      st.freeQty = round2(st.freeQty + freeQ);
      st.primaryRevenueExclTax = round2(st.primaryRevenueExclTax + (lineTot - tax));
      st.primaryRevenueInclTax = round2(st.primaryRevenueInclTax + lineTot);
      st.cogs = round2(st.cogs + cost);
    }

    for (const it of curSecondaryItems) {
      const p = productMap.get(it.productId);
      if (scope.brandId && p?.brandId !== scope.brandId) continue;
      const st = ensureProdStat(it.productId);
      st.secondaryQty = round2(st.secondaryQty + Number(it.baseQty || 0));
      st.secondaryRevenue = round2(st.secondaryRevenue + Number(it.lineTotal || 0));
    }

    const productProfitability = Array.from(prodStatsMap.values())
      .map((s) => {
        const gp = round2(s.primaryRevenueExclTax - s.cogs);
        const margin = s.primaryRevenueExclTax > 0 ? round2((gp / s.primaryRevenueExclTax) * 100) : 0;
        return {
          productId: s.productId,
          sku: s.sku,
          name: s.name,
          brandName: s.brandName,
          categoryName: s.categoryName,
          primaryQty: s.primaryQty,
          freeQty: s.freeQty,
          primaryRevenueExclTax: s.primaryRevenueExclTax,
          primaryRevenueInclTax: s.primaryRevenueInclTax,
          secondaryQty: s.secondaryQty,
          secondaryRevenue: s.secondaryRevenue,
          cogs: scope.canViewCompanyFinancials ? s.cogs : null,
          grossProfit: scope.canViewCompanyFinancials ? gp : null,
          grossMarginPct: scope.canViewCompanyFinancials ? margin : null,
        };
      })
      .sort((a, b) => b.primaryRevenueInclTax - a.primaryRevenueInclTax)
      .map((r, idx) => ({ ...r, rank: idx + 1 }));

    const brandMapAgg = new Map<
      string,
      {
        brandId: string;
        brandName: string;
        skuCount: Set<string>;
        primaryRevenue: number;
        primaryNetExclTax: number;
        cogs: number;
        secondaryRevenue: number;
        primaryQty: number;
      }
    >();
    for (const s of prodStatsMap.values()) {
      const bKey = s.brandId || '__UNBRANDED__';
      const entry = brandMapAgg.get(bKey) || {
        brandId: bKey,
        brandName: s.brandName,
        skuCount: new Set<string>(),
        primaryRevenue: 0,
        primaryNetExclTax: 0,
        cogs: 0,
        secondaryRevenue: 0,
        primaryQty: 0,
      };
      entry.skuCount.add(s.productId);
      entry.primaryRevenue = round2(entry.primaryRevenue + s.primaryRevenueInclTax);
      entry.primaryNetExclTax = round2(entry.primaryNetExclTax + s.primaryRevenueExclTax);
      entry.cogs = round2(entry.cogs + s.cogs);
      entry.secondaryRevenue = round2(entry.secondaryRevenue + s.secondaryRevenue);
      entry.primaryQty = round2(entry.primaryQty + s.primaryQty);
      brandMapAgg.set(bKey, entry);
    }

    const totalBrandPrimary = Array.from(brandMapAgg.values()).reduce((s, b) => s + b.primaryRevenue, 0);
    const brandRanking = Array.from(brandMapAgg.values())
      .map((b) => {
        const gp = round2(b.primaryNetExclTax - b.cogs);
        const margin = b.primaryNetExclTax > 0 ? round2((gp / b.primaryNetExclTax) * 100) : 0;
        return {
          brandId: b.brandId,
          brandName: b.brandName,
          skuCount: b.skuCount.size,
          primaryQty: b.primaryQty,
          primaryRevenue: b.primaryRevenue,
          sharePct: totalBrandPrimary > 0 ? round2((b.primaryRevenue / totalBrandPrimary) * 100) : 0,
          secondaryRevenue: b.secondaryRevenue,
          grossProfit: scope.canViewCompanyFinancials ? gp : null,
          grossMarginPct: scope.canViewCompanyFinancials ? margin : null,
        };
      })
      .sort((a, b) => b.primaryRevenue - a.primaryRevenue)
      .map((b, idx) => ({ ...b, rank: idx + 1 }));

    // 5. Distributor Performance & Ranking
    const monthSet = new Set(monthsInRange);
    const scopedDists = distRows.filter((d: any) =>
      matchesScopeFilters({
        branchId: d.branchId,
        distributorId: d.id,
        territoryId: d.territoryId,
      })
    );
    const distributorRanking = scopedDists
      .map((d: any) => {
        const pInvs = curPrimaryInvoices.filter((i: any) => i.distributorId === d.id);
        const pGross = round2(
          pInvs.reduce((s: number, i: any) => s + (curPrimaryBrandMap.get(i.id)?.net ?? 0), 0)
        );
        const pRet = round2(
          curReturns
            .filter((r: any) => r.distributorId === d.id)
            .reduce((s: number, r: any) => s + Number(r.totalAmount || 0), 0)
        );
        const pNet = round2(pGross - pRet);

        const sInvs = curSecInvoices.filter((i: any) => i.distributorId === d.id);
        const sGross = round2(
          sInvs.reduce((s: number, i: any) => s + (curSecBrandMap.get(i.id)?.net ?? 0), 0)
        );
        const sRet = round2(
          curSecReturns
            .filter((r: any) => r.distributorId === d.id)
            .reduce((s: number, r: any) => s + Number(r.totalAmount || 0), 0)
        );
        const sNet = round2(sGross - sRet);

        const collected = round2(
          curReceipts
            .filter((r: any) => r.distributorId === d.id)
            .reduce((s: number, r: any) => s + Number(r.amount || 0), 0)
        );
        const targetAmt = round2(
          allChannelTargets
            .filter(
              (t: any) =>
                t.channel === 'PRIMARY' &&
                t.distributorId === d.id &&
                monthSet.has(t.periodMonth)
            )
            .reduce((s: number, t: any) => s + Number(t.targetAmount || 0), 0)
        );
        const creditLimit = Number(d.creditLimit || 0);
        const outstanding = Number(d.currentBalance || 0);
        const sellThroughRatio = pNet > 0 ? round2((sNet / pNet) * 100) : 0;
        const collectionEfficiencyPct = pNet > 0 ? round2((collected / pNet) * 100) : collected > 0 ? 100 : 0;
        const targetAchPct = targetAmt > 0 ? round2((pNet / targetAmt) * 100) : null;
        const terr = d.territoryId ? territoryMap.get(d.territoryId) : null;
        const br = branchMap.get(d.branchId);
        return {
          distributorId: d.id,
          code: d.code,
          businessName: d.businessName,
          city: d.city,
          branchName: br?.name ?? 'Branch',
          territoryName: terr?.name ?? 'Unassigned',
          primarySalesNet: pNet,
          secondarySalesNet: sNet,
          sellThroughPct: sellThroughRatio,
          receiptsCollected: collected,
          collectionRatePct: collectionEfficiencyPct,
          targetAmount: targetAmt,
          targetAchievementPct: targetAchPct,
          outstanding,
          overdueAmount: Number(d.overdueAmount || 0),
          maxOverdueDays: Number(d.maxOverdueDays || 0),
          creditUtilizationPct: creditLimit > 0 ? round2((outstanding / creditLimit) * 100) : 0,
          riskCategory: d.riskCategory,
        };
      })
      .sort((a: any, b: any) => b.primarySalesNet - a.primarySalesNet || b.secondarySalesNet - a.secondarySalesNet)
      .map((row: any, idx: number) => ({ ...row, rank: idx + 1 }));

    // 6. Territory Performance & Region Comparison
    const territoryAgg = new Map<
      string,
      {
        territoryId: string;
        territoryName: string;
        city: string;
        regionId: string | null;
        regionName: string;
        province: string;
        primarySales: number;
        secondarySales: number;
        tertiaryOfftake: number;
        receiptsCollected: number;
        targetAmount: number;
        activeOutlets: Set<string>;
      }
    >();

    for (const t of territoryRows) {
      if (scope.branchId && t.branchId && t.branchId !== scope.branchId) continue;
      if (scope.regionId && t.regionId !== scope.regionId) continue;
      const reg = t.regionId ? regionMap.get(t.regionId) : null;
      territoryAgg.set(t.id, {
        territoryId: t.id,
        territoryName: t.name,
        city: t.city,
        regionId: t.regionId ?? null,
        regionName: reg?.name ?? 'Unassigned Region',
        province: reg?.province ?? 'Pakistan',
        primarySales: 0,
        secondarySales: 0,
        tertiaryOfftake: 0,
        receiptsCollected: 0,
        targetAmount: 0,
        activeOutlets: new Set<string>(),
      });
    }

    const ensureTerrBucket = (terrId: string | null, branchId?: string | null) => {
      if (terrId && territoryAgg.has(terrId)) return territoryAgg.get(terrId)!;
      const fallbackRegId = resolveRegionIdForBranch(branchId);
      const reg = fallbackRegId ? regionMap.get(fallbackRegId) : null;
      const key = terrId || `__UNASSIGNED_${branchId || 'HQ'}`;
      if (!territoryAgg.has(key)) {
        territoryAgg.set(key, {
          territoryId: key,
          territoryName: terrId
            ? territoryMap.get(terrId)?.name ?? 'Territory'
            : `${(branchId ? branchMap.get(branchId)?.name : null) ?? 'General'} Zone`,
          city: (branchId ? branchMap.get(branchId)?.city : null) ?? '—',
          regionId: fallbackRegId,
          regionName: reg?.name ?? 'Unassigned Region',
          province: reg?.province ?? (branchId ? branchMap.get(branchId)?.province : null) ?? 'Pakistan',
          primarySales: 0,
          secondarySales: 0,
          tertiaryOfftake: 0,
          receiptsCollected: 0,
          targetAmount: 0,
          activeOutlets: new Set<string>(),
        });
      }
      return territoryAgg.get(key)!;
    };

    for (const inv of curPrimaryInvoices) {
      const terrId = resolveTerritoryId(inv.distributorId, inv.customerId, null);
      const b = ensureTerrBucket(terrId, inv.branchId);
      b.primarySales = round2(b.primarySales + (curPrimaryBrandMap.get(inv.id)?.net ?? 0));
      if (inv.customerId) b.activeOutlets.add(inv.customerId);
    }
    for (const inv of curSecInvoices) {
      const terrId = resolveTerritoryId(inv.distributorId, inv.customerId, inv.territoryId);
      const b = ensureTerrBucket(terrId, inv.branchId);
      b.secondarySales = round2(b.secondarySales + (curSecBrandMap.get(inv.id)?.net ?? 0));
      if (inv.customerId) b.activeOutlets.add(inv.customerId);
    }
    for (const t of curTertiaryRows) {
      const terrId = resolveTerritoryId(t.distributorId, t.customerId, t.territoryId);
      const b = ensureTerrBucket(terrId, t.branchId);
      b.tertiaryOfftake = round2(b.tertiaryOfftake + Number(t.totalAmount || 0));
    }
    for (const r of curReceipts) {
      const terrId = resolveTerritoryId(r.distributorId, r.customerId, null);
      const b = ensureTerrBucket(terrId, r.branchId);
      b.receiptsCollected = round2(b.receiptsCollected + Number(r.amount || 0));
    }
    for (const tgt of allChannelTargets) {
      if (tgt.channel !== 'PRIMARY' || !monthSet.has(tgt.periodMonth)) continue;
      if (!tgt.territoryId) continue;
      if (scope.branchId && tgt.branchId && tgt.branchId !== scope.branchId) continue;
      const b = ensureTerrBucket(tgt.territoryId, tgt.branchId);
      b.targetAmount = round2(b.targetAmount + Number(tgt.targetAmount || 0));
    }

    const territoryPerformance = Array.from(territoryAgg.values())
      .map((t) => ({
        territoryId: t.territoryId,
        territoryName: t.territoryName,
        city: t.city,
        regionId: t.regionId,
        regionName: t.regionName,
        province: t.province,
        primarySales: t.primarySales,
        secondarySales: t.secondarySales,
        tertiaryOfftake: t.tertiaryOfftake,
        receiptsCollected: t.receiptsCollected,
        targetAmount: t.targetAmount,
        achievementPct: t.targetAmount > 0 ? round2((t.primarySales / t.targetAmount) * 100) : null,
        activeOutlets: t.activeOutlets.size,
      }))
      .sort((a, b) => b.primarySales - a.primarySales || b.secondarySales - a.secondarySales)
      .map((r, idx) => ({ ...r, rank: idx + 1 }));

    const regionAggMap = new Map<
      string,
      {
        regionId: string;
        regionName: string;
        province: string;
        primarySales: number;
        secondarySales: number;
        tertiaryOfftake: number;
        receiptsCollected: number;
        targetAmount: number;
        territoryCount: number;
        activeOutlets: number;
      }
    >();
    for (const tp of territoryPerformance) {
      const rKey = tp.regionId || `__${tp.province}`;
      const cur = regionAggMap.get(rKey) || {
        regionId: rKey,
        regionName: tp.regionName,
        province: tp.province,
        primarySales: 0,
        secondarySales: 0,
        tertiaryOfftake: 0,
        receiptsCollected: 0,
        targetAmount: 0,
        territoryCount: 0,
        activeOutlets: 0,
      };
      cur.primarySales = round2(cur.primarySales + tp.primarySales);
      cur.secondarySales = round2(cur.secondarySales + tp.secondarySales);
      cur.tertiaryOfftake = round2(cur.tertiaryOfftake + tp.tertiaryOfftake);
      cur.receiptsCollected = round2(cur.receiptsCollected + tp.receiptsCollected);
      cur.targetAmount = round2(cur.targetAmount + tp.targetAmount);
      cur.territoryCount += 1;
      cur.activeOutlets += tp.activeOutlets;
      regionAggMap.set(rKey, cur);
    }
    const regionComparison = Array.from(regionAggMap.values())
      .map((r) => ({
        ...r,
        achievementPct: r.targetAmount > 0 ? round2((r.primarySales / r.targetAmount) * 100) : null,
      }))
      .sort((a, b) => b.primarySales - a.primarySales || b.secondarySales - a.secondarySales);

    // 7. Salesman Performance & Commission Integration
    const monthCount = Math.max(1, monthsInRange.length);
    const scopedSalesmen = salesmanRows.filter((s: any) => {
      if (scope.branchId && s.branchId !== scope.branchId) return false;
      if (scope.salesmanId && s.id !== scope.salesmanId) return false;
      if (scope.distributorId && s.distributorId !== scope.distributorId) return false;
      if (scope.regionId) {
        const regId = resolveRegionIdForRecord(s.branchId, s.distributorId, null, s.territoryId);
        if (regId !== scope.regionId) return false;
      }
      return true;
    });

    const salesmanPerformance = scopedSalesmen
      .map((s: any) => {
        const meta = salesmanMap.get(s.id);
        const pSales = round2(
          curPrimaryInvoices
            .filter((i: any) => i.salesmanId === s.id)
            .reduce((sum: number, i: any) => sum + (curPrimaryBrandMap.get(i.id)?.net ?? 0), 0)
        );
        const sSales = round2(
          curSecInvoices
            .filter((i: any) => i.salesmanId === s.id)
            .reduce((sum: number, i: any) => sum + (curSecBrandMap.get(i.id)?.net ?? 0), 0)
        );
        const recAmt = round2(
          curReceipts
            .filter((r: any) => r.salesmanId === s.id)
            .reduce((sum: number, r: any) => sum + Number(r.amount || 0), 0)
        );
        const sVisits = allVisits.filter((v: any) => {
          if (v.salesmanId !== s.id) return false;
          const dt = v.checkInAt ? new Date(v.checkInAt).toISOString().slice(0, 10) : '';
          return dt >= scope.fromDate && dt <= scope.toDate;
        });
        const productiveVisits = sVisits.filter((v: any) => v.isProductive).length;
        const strikeRatePct = sVisits.length > 0 ? round2((productiveVisits / sVisits.length) * 100) : 0;

        // Channel target if explicitly set, else salesman monthly target * months
        const explicitSalesTgt = allChannelTargets
          .filter((t: any) => t.channel === 'PRIMARY' && t.salesmanId === s.id && monthSet.has(t.periodMonth))
          .reduce((sum: number, t: any) => sum + Number(t.targetAmount || 0), 0);
        const salesTarget = round2(
          explicitSalesTgt > 0 ? explicitSalesTgt : Number(s.monthlySalesTarget || 0) * monthCount
        );
        const explicitRecTgt = allRecoveryTargets
          .filter((t: any) => t.salesmanId === s.id && monthSet.has(t.periodMonth))
          .reduce((sum: number, t: any) => sum + Number(t.targetAmount || 0), 0);
        const recoveryTarget = round2(
          explicitRecTgt > 0 ? explicitRecTgt : Number(s.monthlyRecoveryTarget || 0) * monthCount
        );

        const salesAchievementPct = salesTarget > 0 ? round2((pSales / salesTarget) * 100) : 0;
        const recoveryAchievementPct = recoveryTarget > 0 ? round2((recAmt / recoveryTarget) * 100) : 0;

        const commPayable = round2(
          allCommissionStmts
            .filter(
              (cs: any) =>
                cs.salesmanId === s.id &&
                monthSet.has(cs.periodMonth) &&
                cs.status !== 'REJECTED'
            )
            .reduce((sum: number, cs: any) => sum + Number(cs.totalCommissionPayable || 0), 0)
        );

        const terr = s.territoryId ? territoryMap.get(s.territoryId) : null;
        const br = branchMap.get(s.branchId);
        return {
          salesmanId: s.id,
          salesmanCode: s.salesmanCode,
          fullName: meta?.fullName ?? s.salesmanCode,
          branchName: br?.name ?? 'Branch',
          territoryName: terr?.name ?? 'General',
          primarySales: pSales,
          secondarySales: sSales,
          receiptsCollected: recAmt,
          salesTarget,
          salesAchievementPct,
          recoveryTarget,
          recoveryAchievementPct,
          totalVisits: sVisits.length,
          productiveVisits,
          strikeRatePct,
          commissionPayable: commPayable,
        };
      })
      .sort((a: any, b: any) => b.primarySales - a.primarySales || b.receiptsCollected - a.receiptsCollected)
      .map((row: any, idx: number) => ({ ...row, rank: idx + 1 }));

    // 8. Target vs Achievement Summary (Strictly per channel)
    const sumChannelTargets = (channel: string) =>
      round2(
        allChannelTargets
          .filter((t: any) => {
            if (t.channel !== channel || !monthSet.has(t.periodMonth)) return false;
            if (scope.branchId && t.branchId && t.branchId !== scope.branchId) return false;
            if (scope.distributorId && t.distributorId !== scope.distributorId) return false;
            if (scope.salesmanId && t.salesmanId !== scope.salesmanId) return false;
            if (scope.brandId && t.brandId !== scope.brandId) return false;
            return true;
          })
          .reduce((s: number, t: any) => s + Number(t.targetAmount || 0), 0)
      );

    const explicitPrimaryTarget = sumChannelTargets('PRIMARY');
    const fallbackPrimaryTarget = round2(
      salesmanPerformance.reduce((s: number, sm: any) => s + sm.salesTarget, 0)
    );
    const primaryTarget = explicitPrimaryTarget > 0 ? explicitPrimaryTarget : fallbackPrimaryTarget;
    const secondaryTarget = sumChannelTargets('SECONDARY');
    const tertiaryTarget = sumChannelTargets('TERTIARY');

    const explicitRecoveryTargets = allRecoveryTargets.filter((t: any) => {
      if (!monthSet.has(t.periodMonth)) return false;
      if (scope.branchId && t.branchId && t.branchId !== scope.branchId) return false;
      if (scope.distributorId && t.distributorId !== scope.distributorId) return false;
      if (scope.salesmanId && t.salesmanId !== scope.salesmanId) return false;
      return true;
    });
    const recoveryTargetAmount =
      explicitRecoveryTargets.length > 0
        ? round2(explicitRecoveryTargets.reduce((s: number, t: any) => s + Number(t.targetAmount || 0), 0))
        : round2(salesmanPerformance.reduce((s: number, sm: any) => s + sm.recoveryTarget, 0));

    const targetVsAchievement = [
      {
        channel: 'PRIMARY',
        label: 'Primary Sales Target',
        targetAmount: primaryTarget,
        actualAmount: primarySalesNet,
        achievementPct: primaryTarget > 0 ? round2((primarySalesNet / primaryTarget) * 100) : null,
        variance: round2(primarySalesNet - primaryTarget),
      },
      {
        channel: 'SECONDARY',
        label: 'Secondary Sell-Through Target',
        targetAmount: secondaryTarget,
        actualAmount: secondarySalesNet,
        achievementPct: secondaryTarget > 0 ? round2((secondarySalesNet / secondaryTarget) * 100) : null,
        variance: round2(secondarySalesNet - secondaryTarget),
      },
      {
        channel: 'TERTIARY',
        label: 'Tertiary Retail Offtake Target',
        targetAmount: tertiaryTarget,
        actualAmount: tertiaryOfftakeAmount,
        achievementPct: tertiaryTarget > 0 ? round2((tertiaryOfftakeAmount / tertiaryTarget) * 100) : null,
        variance: round2(tertiaryOfftakeAmount - tertiaryTarget),
      },
      {
        channel: 'RECOVERY',
        label: 'Company Recovery Target',
        targetAmount: recoveryTargetAmount,
        actualAmount: round2(curReceipts.reduce((s: number, r: any) => s + Number(r.amount || 0), 0)),
        achievementPct:
          recoveryTargetAmount > 0
            ? round2(
                (curReceipts.reduce((s: number, r: any) => s + Number(r.amount || 0), 0) /
                  recoveryTargetAmount) *
                  100
              )
            : null,
        variance: round2(
          curReceipts.reduce((s: number, r: any) => s + Number(r.amount || 0), 0) - recoveryTargetAmount
        ),
      },
    ];

    // 9. Inventory Health: Stock Turnover, Dead Stock, Slow Moving, Fast Moving, Expiry Risk
    const scopedWarehouseIds = new Set(
      whRows
        .filter((w: any) => {
          if (scope.branchId && w.branchId !== scope.branchId) return false;
          if (scope.regionId && resolveRegionIdForBranch(w.branchId) !== scope.regionId) return false;
          return true;
        })
        .map((w: any) => w.id)
    );
    const batchMap = new Map<string, any>(batchRows.map((b: any) => [b.id, b]));

    const skuInvMap = new Map<
      string,
      {
        productId: string;
        availableQty: number;
        reservedQty: number;
        damagedQty: number;
        stockValue: number;
        avgUnitCost: number;
      }
    >();

    let totalInventoryValue = 0;
    let totalOnHandQty = 0;
    const expiryBatches: any[] = [];
    const expirySummary = {
      expiredQty: 0,
      expiredValue: 0,
      expiredCount: 0,
      critical30Qty: 0,
      critical30Value: 0,
      critical30Count: 0,
      warning60Qty: 0,
      warning60Value: 0,
      warning60Count: 0,
      watch90Qty: 0,
      watch90Value: 0,
      watch90Count: 0,
      totalAtRiskValue: 0,
      totalAtRiskBatches: 0,
    };

    const asOfMs = new Date(`${scope.toDate}T00:00:00Z`).getTime();

    for (const ib of invBalRows) {
      if (!scopedWarehouseIds.has(ib.warehouseId)) continue;
      const prod = productMap.get(ib.productId);
      if (!prod) continue;
      if (scope.brandId && prod.brandId !== scope.brandId) continue;

      const avail = Number(ib.availableQty || 0);
      const resv = Number(ib.reservedQty || 0);
      const dmg = Number(ib.damagedQty || 0);
      const wac = Number(ib.weightedAvgCost || prod.purchasePrice || 0);
      const rowTotalQty = avail + resv + dmg;
      const availVal = round2(avail * wac);

      totalInventoryValue = round2(totalInventoryValue + availVal);
      totalOnHandQty = round2(totalOnHandQty + avail);

      const cur = skuInvMap.get(ib.productId) || {
        productId: ib.productId,
        availableQty: 0,
        reservedQty: 0,
        damagedQty: 0,
        stockValue: 0,
        avgUnitCost: wac,
      };
      cur.availableQty = round2(cur.availableQty + avail);
      cur.reservedQty = round2(cur.reservedQty + resv);
      cur.damagedQty = round2(cur.damagedQty + dmg);
      cur.stockValue = round2(cur.stockValue + availVal);
      cur.avgUnitCost = cur.availableQty > 0 ? round2(cur.stockValue / cur.availableQty) : wac;
      skuInvMap.set(ib.productId, cur);

      if (rowTotalQty > 0) {
        const batch = batchMap.get(ib.batchId);
        if (batch?.expiryDate) {
          const expMs = new Date(`${batch.expiryDate}T00:00:00Z`).getTime();
          const daysToExpiry = Math.round((expMs - asOfMs) / 86_400_000);
          if (daysToExpiry <= scope.expiryHorizonDays) {
            const batchVal = round2(rowTotalQty * wac);
            let riskTier: 'EXPIRED' | 'CRITICAL_30D' | 'WARNING_60D' | 'WATCH_90D' = 'WATCH_90D';
            if (daysToExpiry <= 0) {
              riskTier = 'EXPIRED';
              expirySummary.expiredQty = round2(expirySummary.expiredQty + rowTotalQty);
              expirySummary.expiredValue = round2(expirySummary.expiredValue + batchVal);
              expirySummary.expiredCount += 1;
            } else if (daysToExpiry <= 30) {
              riskTier = 'CRITICAL_30D';
              expirySummary.critical30Qty = round2(expirySummary.critical30Qty + rowTotalQty);
              expirySummary.critical30Value = round2(expirySummary.critical30Value + batchVal);
              expirySummary.critical30Count += 1;
            } else if (daysToExpiry <= 60) {
              riskTier = 'WARNING_60D';
              expirySummary.warning60Qty = round2(expirySummary.warning60Qty + rowTotalQty);
              expirySummary.warning60Value = round2(expirySummary.warning60Value + batchVal);
              expirySummary.warning60Count += 1;
            } else {
              riskTier = 'WATCH_90D';
              expirySummary.watch90Qty = round2(expirySummary.watch90Qty + rowTotalQty);
              expirySummary.watch90Value = round2(expirySummary.watch90Value + batchVal);
              expirySummary.watch90Count += 1;
            }
            expirySummary.totalAtRiskValue = round2(expirySummary.totalAtRiskValue + batchVal);
            expirySummary.totalAtRiskBatches += 1;
            expiryBatches.push({
              batchId: batch.id,
              batchNumber: batch.batchNumber,
              productId: prod.id,
              sku: prod.sku,
              productName: prod.name,
              warehouseName: whMap.get(ib.warehouseId)?.name ?? 'Warehouse',
              expiryDate: batch.expiryDate,
              daysToExpiry,
              riskTier,
              qtyOnHand: rowTotalQty,
              atRiskValue: scope.canViewCompanyFinancials ? batchVal : null,
            });
          }
        }
      }
    }
    expiryBatches.sort((a, b) => a.daysToExpiry - b.daysToExpiry);

    // Stock velocity & Dead/Slow/Fast classification
    const deadCutoffIso = addDaysIso(scope.toDate, -scope.deadStockDays);
    const trailing90StartIso = addDaysIso(scope.toDate, -89);
    const outboundInDeadWindow = new Map<string, { qty: number; lastDate: string | null }>();
    const outbound90d = new Map<string, number>();

    for (const mv of movementRows) {
      if (!scopedWarehouseIds.has(mv.warehouseId)) continue;
      if (mv.movementType !== 'SALE_OUT' && mv.movementType !== 'PRODUCTION_ISSUE') continue;
      const dt = mv.createdAt ? new Date(mv.createdAt).toISOString().slice(0, 10) : '';
      if (!dt || dt > scope.toDate) continue;
      const qtyAbs = Math.abs(Number(mv.qtyBaseUnits || 0));

      const rec = outboundInDeadWindow.get(mv.productId) || { qty: 0, lastDate: null };
      if (!rec.lastDate || dt > rec.lastDate) rec.lastDate = dt;
      if (dt >= deadCutoffIso) {
        rec.qty = round2(rec.qty + qtyAbs);
      }
      outboundInDeadWindow.set(mv.productId, rec);

      if (dt >= trailing90StartIso) {
        outbound90d.set(mv.productId, round2((outbound90d.get(mv.productId) || 0) + qtyAbs));
      }
    }

    // Fallback supplement from curPrimaryItems for products without movement entries in period
    for (const ps of prodStatsMap.values()) {
      const totQty = round2(ps.primaryQty + ps.freeQty);
      if (totQty > 0 && !outbound90d.has(ps.productId)) {
        outbound90d.set(ps.productId, totQty);
        const rec = outboundInDeadWindow.get(ps.productId) || { qty: 0, lastDate: scope.toDate };
        rec.qty = round2(rec.qty + totQty);
        if (!rec.lastDate) rec.lastDate = scope.toDate;
        outboundInDeadWindow.set(ps.productId, rec);
      }
    }

    const deadStockItems: any[] = [];
    const slowMovingItems: any[] = [];
    const fastMovingItems: any[] = [];

    for (const prod of productRows) {
      if (scope.brandId && prod.brandId !== scope.brandId) continue;
      const inv = skuInvMap.get(prod.id);
      const onHand = inv?.availableQty ?? 0;
      const stockVal = inv?.stockValue ?? 0;
      const outDead = outboundInDeadWindow.get(prod.id) || { qty: 0, lastDate: null };
      const out90 = outbound90d.get(prod.id) || 0;
      const avgDailyOut = round2(out90 / 90);
      const daysSinceLastMove = outDead.lastDate
        ? Math.max(0, Math.round((asOfMs - new Date(`${outDead.lastDate}T00:00:00Z`).getTime()) / 86_400_000))
        : null;
      const daysOfCover = avgDailyOut > 0 ? round2(onHand / avgDailyOut) : onHand > 0 ? 999 : 0;

      const row = {
        productId: prod.id,
        sku: prod.sku,
        name: prod.name,
        brandName: prod.brandId ? brandMap.get(prod.brandId)?.name ?? '—' : '—',
        onHandQty: onHand,
        stockValue: scope.canViewCompanyFinancials ? stockVal : null,
        outbound90dQty: out90,
        avgDailyOut,
        daysSinceLastMove,
        lastMovementDate: outDead.lastDate,
        daysOfCover,
        classification: 'NORMAL' as 'DEAD' | 'SLOW_MOVING' | 'FAST_MOVING' | 'NORMAL',
      };

      if (onHand > 0 && (outDead.qty === 0 || (daysSinceLastMove !== null && daysSinceLastMove >= scope.deadStockDays))) {
        row.classification = 'DEAD';
        deadStockItems.push(row);
      } else if (onHand > 0 && (daysOfCover > 90 || avgDailyOut < 0.5)) {
        row.classification = 'SLOW_MOVING';
        slowMovingItems.push(row);
      } else if (out90 > 0 && (daysOfCover <= 45 || avgDailyOut >= 2)) {
        row.classification = 'FAST_MOVING';
        fastMovingItems.push(row);
      }
    }

    deadStockItems.sort((a, b) => (b.stockValue ?? b.onHandQty) - (a.stockValue ?? a.onHandQty));
    slowMovingItems.sort((a, b) => (b.stockValue ?? b.onHandQty) - (a.stockValue ?? a.onHandQty));
    fastMovingItems.sort((a, b) => b.outbound90dQty - a.outbound90dQty);

    const periodOutboundCogs = scope.canViewCompanyFinancials ? companyInvoiceCogs : 0;
    const annualizedCogs = round2(periodOutboundCogs * (365 / scope.periodDays));
    const stockTurnoverRatio =
      totalInventoryValue > 0 && scope.canViewCompanyFinancials
        ? round2(annualizedCogs / totalInventoryValue)
        : 0;
    const daysInventoryOutstanding = stockTurnoverRatio > 0 ? round2(365 / stockTurnoverRatio) : 0;

    // 10. Outstanding Aging & Recovery Performance
    const agingRaw = await computeAccountingAgingReports(
      tx,
      cid,
      scope.toDate,
      scope.branchId || undefined
    );

    const filteredRecParties = agingRaw.receivables.parties.filter((p: any) => {
      if (scope.distributorId) {
        return p.partyType === 'DISTRIBUTOR' && p.partyId === scope.distributorId;
      }
      if (scope.salesmanId) {
        // Check if party has invoices/receipts linked to this salesman
        return curPrimaryInvoices.some(
          (i: any) => i.distributorId === p.partyId || i.customerId === p.partyId
        );
      }
      return true;
    });

    const receivablesAgingSummary =
      scope.distributorId || scope.salesmanId
        ? {
            d0_30: round2(filteredRecParties.reduce((s: number, p: any) => s + p.d0_30, 0)),
            d31_60: round2(filteredRecParties.reduce((s: number, p: any) => s + p.d31_60, 0)),
            d61_90: round2(filteredRecParties.reduce((s: number, p: any) => s + p.d61_90, 0)),
            d90Plus: round2(filteredRecParties.reduce((s: number, p: any) => s + p.d90Plus, 0)),
            total: round2(filteredRecParties.reduce((s: number, p: any) => s + p.outstanding, 0)),
            glControlBalance: null as number | null,
            variance: null as number | null,
          }
        : agingRaw.receivables.summary;

    const companyReceiptsTotal = round2(
      curReceipts.reduce((s: number, r: any) => s + Number(r.amount || 0), 0)
    );
    const secondaryReceiptsTotal = round2(
      allSecondaryReceipts
        .filter((r: any) => r.receiptDate >= scope.fromDate && r.receiptDate <= scope.toDate && matchesScopeFilters(r))
        .reduce((s: number, r: any) => s + Number(r.amount || 0), 0)
    );

    const periodFollowups = allFollowups.filter((f: any) => {
      if (f.followupDate < scope.fromDate || f.followupDate > scope.toDate) return false;
      return matchesScopeFilters(f);
    });
    const commitmentsFulfilled = periodFollowups.filter((f: any) => f.commitmentStatus === 'FULFILLED').length;
    const commitmentsTotal = periodFollowups.filter((f: any) => f.commitmentStatus !== 'NONE').length;

    const recoveryEfficiencyPct =
      companyTotalSalesNet > 0
        ? round2((companyReceiptsTotal / companyTotalSalesNet) * 100)
        : companyReceiptsTotal > 0
          ? 100
          : 0;
    const recoveryTargetAchPct =
      recoveryTargetAmount > 0 ? round2((companyReceiptsTotal / recoveryTargetAmount) * 100) : null;

    return {
      company: {
        id: companyRow?.id ?? cid,
        name: companyRow?.name ?? 'Company',
        code: companyRow?.code ?? '',
        industryType: companyRow?.industryType ?? '',
      },
      scope: {
        ...scope,
        financialRedacted: !scope.canViewCompanyFinancials,
      },
      filters: {
        branches: branchRows
          .filter((b: any) => !scope.isBranchScoped || b.id === scope.branchId)
          .map((b: any) => ({ id: b.id, name: b.name, code: b.code, regionId: b.regionId })),
        regions: regionRows.map((r: any) => ({ id: r.id, name: r.name, province: r.province })),
        distributors: scopedDists.map((d: any) => ({ id: d.id, name: d.businessName, code: d.code })),
        salesmen: scopedSalesmen.map((s: any) => ({
          id: s.id,
          name: salesmanMap.get(s.id)?.fullName ?? s.salesmanCode,
          code: s.salesmanCode,
        })),
        brands: brandRows.map((b: any) => ({ id: b.id, name: b.name })),
      },
      doubleCountingAudit: {
        isolatedTiers: true,
        primaryPlusDirectTopLine: companyTotalSalesNet,
        secondaryChannelExcludedFromTopLine: secondarySalesNet,
        tertiaryOfftakeExcludedFromTopLine: tertiaryOfftakeAmount,
        rule: 'Primary Sales + Direct Company Retail = Company Top-Line; Secondary & Tertiary tracked separately without double counting.',
      },
      kpis: {
        primarySalesNet,
        primarySalesGross,
        primaryReturnsAmount,
        directRetailNet,
        companyTotalSalesNet,
        secondarySalesNet,
        secondarySalesGross,
        secondaryReturnsAmount,
        tertiaryOfftakeAmount,
        tertiaryOfftakeQty,
        primaryGrowthPct,
        secondaryGrowthPct,
        companySalesGrowthPct,
        glRevenue,
        glCogs,
        grossProfit,
        grossMarginPct,
        operatingExpenses,
        netProfit,
        netMarginPct,
        profitSourceMode,
        totalInventoryValue: scope.canViewCompanyFinancials ? totalInventoryValue : null,
        totalOnHandQty,
        stockTurnoverRatio,
        daysInventoryOutstanding,
        deadStockCount: deadStockItems.length,
        deadStockValue: scope.canViewCompanyFinancials
          ? round2(deadStockItems.reduce((s, d) => s + (d.stockValue || 0), 0))
          : null,
        slowMovingCount: slowMovingItems.length,
        slowMovingValue: scope.canViewCompanyFinancials
          ? round2(slowMovingItems.reduce((s, d) => s + (d.stockValue || 0), 0))
          : null,
        fastMovingCount: fastMovingItems.length,
        expiryRiskBatches: expirySummary.totalAtRiskBatches,
        expiryRiskValue: scope.canViewCompanyFinancials ? expirySummary.totalAtRiskValue : null,
        receivablesTotal: receivablesAgingSummary.total,
        receivablesOverdue90Plus: receivablesAgingSummary.d90Plus,
        payablesTotal: scope.canViewPayables ? agingRaw.payables.summary.total : null,
        companyReceiptsTotal,
        secondaryReceiptsTotal,
        recoveryEfficiencyPct,
        recoveryTargetAmount,
        recoveryTargetAchPct,
      },
      monthlyTrend,
      productProfitability,
      brandRanking,
      distributorRanking,
      territoryPerformance,
      regionComparison,
      salesmanPerformance,
      targetVsAchievement,
      inventoryAnalytics: {
        turnoverRatio: stockTurnoverRatio,
        daysInventoryOutstanding,
        totalInventoryValue: scope.canViewCompanyFinancials ? totalInventoryValue : null,
        deadStock: deadStockItems,
        slowMovingStock: slowMovingItems,
        fastMovingProducts: fastMovingItems,
        expiryRisk: {
          summary: {
            ...expirySummary,
            expiredValue: scope.canViewCompanyFinancials ? expirySummary.expiredValue : null,
            critical30Value: scope.canViewCompanyFinancials ? expirySummary.critical30Value : null,
            warning60Value: scope.canViewCompanyFinancials ? expirySummary.warning60Value : null,
            watch90Value: scope.canViewCompanyFinancials ? expirySummary.watch90Value : null,
            totalAtRiskValue: scope.canViewCompanyFinancials ? expirySummary.totalAtRiskValue : null,
          },
          batches: expiryBatches,
        },
      },
      agingAndRecovery: {
        receivables: {
          summary: receivablesAgingSummary,
          parties: filteredRecParties.slice(0, 50),
        },
        payables: scope.canViewPayables
          ? {
              summary: agingRaw.payables.summary,
              parties: agingRaw.payables.parties.slice(0, 50),
            }
          : null,
        recovery: {
          companyReceiptsTotal,
          secondaryReceiptsTotal,
          recoveryEfficiencyPct,
          recoveryTargetAmount,
          recoveryTargetAchPct,
          followupsLogged: periodFollowups.length,
          commitmentsTotal,
          commitmentsFulfilled,
          commitmentFulfillmentPct:
            commitmentsTotal > 0 ? round2((commitmentsFulfilled / commitmentsTotal) * 100) : 0,
        },
      },
      methodologyCatalog: BI_METHODOLOGY_CATALOG,
    };
  });
}

export async function computeCompanyComparison(
  tenant: TenantContext,
  params: { fromDate?: string; toDate?: string } = {}
) {
  if (['DISTRIBUTOR', 'SALESMAN', 'CUSTOMER'].includes(tenant.roleCode) && !tenant.isSuperAdmin) {
    throw new HttpError(403, 'Forbidden: Multi-company comparison requires management or finance privileges.');
  }

  // Determine strictly authorized companies for the caller
  const authorizedCompanies = await withTenantTx(tenant, async (tx) => {
    if (tenant.isSuperAdmin || tenant.roleCode === 'GROUP_ADMIN') {
      return await tx.select().from(companies).where(eq(companies.status, 'ACTIVE')).orderBy(asc(companies.name));
    }
    const assigned = await tx
      .select({ companyId: userRoles.companyId })
      .from(userRoles)
      .where(eq(userRoles.userId, tenant.userId));
    const allowedIds: string[] = Array.from(
      new Set(assigned.map((a: any) => String(a.companyId)))
    );
    if (allowedIds.length === 0) allowedIds.push(tenant.companyId);
    return await tx
      .select()
      .from(companies)
      .where(inArray(companies.id, allowedIds))
      .orderBy(asc(companies.name));
  });

  if (authorizedCompanies.length === 0) {
    throw new HttpError(403, 'Forbidden: No accessible companies for comparison.');
  }

  const today = todayIsoPKT();
  const toDate = params.toDate && /^\d{4}-\d{2}-\d{2}$/.test(params.toDate) ? params.toDate : today;
  const fromDate =
    params.fromDate && /^\d{4}-\d{2}-\d{2}$/.test(params.fromDate)
      ? params.fromDate
      : firstDayOfMonthIso(toDate);

  const canViewFinancials =
    tenant.isSuperAdmin ||
    tenant.permissions.has('accounting:view') ||
    ['GROUP_ADMIN', 'COMPANY_ADMIN', 'GENERAL_MANAGER', 'ACCOUNTANT'].includes(tenant.roleCode);

  const rows: any[] = [];
  for (const comp of authorizedCompanies) {
    // Run each authorized company strictly inside its own RLS transaction
    const compTenant: TenantContext = {
      ...tenant,
      companyId: comp.id,
      branchId: tenant.isSuperAdmin || tenant.roleCode === 'GROUP_ADMIN' ? null : tenant.branchId,
    };
    const metric = await withTenantTx(compTenant, async (tx) => {
      const [invs, secInvs, rets, recs, bals] = await Promise.all([
        tx
          .select()
          .from(salesInvoices)
          .where(and(eq(salesInvoices.companyId, comp.id), eq(salesInvoices.status, 'POSTED'))),
        tx
          .select()
          .from(secondaryInvoices)
          .where(and(eq(secondaryInvoices.companyId, comp.id), eq(secondaryInvoices.status, 'POSTED'))),
        tx
          .select()
          .from(returns)
          .where(and(eq(returns.companyId, comp.id), eq(returns.status, 'APPROVED'))),
        tx.select().from(receipts).where(eq(receipts.companyId, comp.id)),
        tx.select().from(inventoryBalances).where(eq(inventoryBalances.companyId, comp.id)),
      ]);

      const scopedInvs = invs.filter(
        (i: any) =>
          i.invoiceDate >= fromDate &&
          i.invoiceDate <= toDate &&
          (!compTenant.branchId || i.branchId === compTenant.branchId)
      );
      const primaryNet = round2(
        scopedInvs.reduce((s: number, i: any) => s + Number(i.netTotal || 0), 0) -
          rets
            .filter((r: any) => {
              const dt = r.createdAt ? new Date(r.createdAt).toISOString().slice(0, 10) : '';
              return dt >= fromDate && dt <= toDate && (!compTenant.branchId || r.branchId === compTenant.branchId);
            })
            .reduce((s: number, r: any) => s + Number(r.totalAmount || 0), 0)
      );
      const secondaryNet = round2(
        secInvs
          .filter(
            (i: any) =>
              i.invoiceDate >= fromDate &&
              i.invoiceDate <= toDate &&
              (!compTenant.branchId || i.branchId === compTenant.branchId)
          )
          .reduce((s: number, i: any) => s + Number(i.netTotal || 0), 0)
      );
      const receiptsAmt = round2(
        recs
          .filter(
            (r: any) =>
              r.receiptDate >= fromDate &&
              r.receiptDate <= toDate &&
              (!compTenant.branchId || r.branchId === compTenant.branchId)
          )
          .reduce((s: number, r: any) => s + Number(r.amount || 0), 0)
      );
      const invValue = round2(
        bals.reduce(
          (s: number, b: any) => s + Number(b.availableQty || 0) * Number(b.weightedAvgCost || 0),
          0
        )
      );

      let grossProfit: number | null = null;
      let netProfit: number | null = null;
      let grossMarginPct: number | null = null;
      if (canViewFinancials) {
        const pnl = await computeProfitAndLoss(tx, comp.id, {
          fromDate,
          toDate,
          branchId: compTenant.branchId || undefined,
        });
        grossProfit = pnl.summary.grossProfit;
        netProfit = pnl.summary.netProfit;
        grossMarginPct = pnl.summary.grossMarginPct;
      }

      return {
        companyId: comp.id,
        companyCode: comp.code,
        companyName: comp.name,
        industryType: comp.industryType,
        primaryAndDirectSales: primaryNet,
        secondarySales: secondaryNet,
        grossProfit,
        grossMarginPct,
        netProfit,
        receiptsCollected: receiptsAmt,
        inventoryValue: canViewFinancials ? invValue : null,
      };
    });
    rows.push(metric);
  }

  return {
    fromDate,
    toDate,
    financialRedacted: !canViewFinancials,
    companies: rows.sort((a, b) => b.primaryAndDirectSales - a.primaryAndDirectSales),
  };
}
