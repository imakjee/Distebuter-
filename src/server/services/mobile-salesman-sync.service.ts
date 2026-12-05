import crypto from 'crypto';
import { and, asc, desc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import {
  accounts,
  branches,
  customers,
  distributorInventoryBalances,
  employees,
  inventoryBalances,
  mobileSyncLogs,
  priceListItems,
  priceLists,
  productBrands,
  productCategories,
  products,
  productUnits,
  receiptAllocations,
  receipts,
  recoveryTargets,
  routes,
  salesChannelTargets,
  salesInvoices,
  salesmanActivityLogs,
  salesmanVisits,
  salesmen,
  salesOrderItems,
  salesOrders,
  schemeApplications,
  tradeSchemes,
  unitConversions,
  warehouses,
} from '../../db/schema.ts';
import { TenantContext } from '../../middleware/auth.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { getControlAccount, postJournalEntry } from './accounting.service.ts';
import { refreshOverdueAndRiskFlags, todayIsoPKT } from './credit-control.service.ts';
import { convertToBaseUnits } from './inventory.service.ts';
import { evaluateAndCalculateSchemes } from './scheme.service.ts';
import {
  assertBranchAccess,
  assertCompanyRecord,
  assertSalesmanCustomerAccess,
  filterCustomersForSalesman,
  HttpError,
  isBranchScopedRole,
  resolveEffectiveBranchId,
} from './tenant-guard.ts';

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}

export async function resolveCallerSalesman(tx: any, tenant: TenantContext, explicitSalesmanId?: string) {
  if (tenant.roleCode === 'SALESMAN' && !tenant.isSuperAdmin) {
    const [ownSm] = await tx
      .select()
      .from(salesmen)
      .innerJoin(employees, eq(salesmen.employeeId, employees.id))
      .where(and(eq(salesmen.companyId, tenant.companyId), eq(employees.userId, tenant.userId)))
      .limit(1);
    if (!ownSm) {
      throw new HttpError(403, 'Forbidden: Your user account is not linked to an active salesman profile.');
    }
    if (explicitSalesmanId && explicitSalesmanId !== ownSm.salesmen.id) {
      throw new HttpError(403, 'Forbidden: Salesmen can only sync or access their own records.');
    }
    return ownSm.salesmen;
  }

  if (explicitSalesmanId) {
    const sm = await assertCompanyRecord<any>(tx, salesmen, explicitSalesmanId, tenant.companyId, 'Salesman');
    assertBranchAccess(tenant, sm.branchId, 'salesman access');
    return sm;
  }
  return null;
}

export async function getMobileCatalogueSync(tx: any, tenant: TenantContext, updatedSince?: string) {
  const cid = tenant.companyId;
  const branchScoped = isBranchScopedRole(tenant);
  const sinceDate = updatedSince ? new Date(updatedSince) : null;
  const hasValidSince = sinceDate && !Number.isNaN(sinceDate.getTime());

  const callerSm = tenant.roleCode === 'SALESMAN' && !tenant.isSuperAdmin
    ? await resolveCallerSalesman(tx, tenant)
    : null;

  const stockQuery = callerSm?.distributorId
    ? tx
        .select({
          productId: distributorInventoryBalances.productId,
          warehouseId: distributorInventoryBalances.distributorId,
          totalAvailable: sql<string>`SUM(${distributorInventoryBalances.availableQty})`,
        })
        .from(distributorInventoryBalances)
        .where(
          and(
            eq(distributorInventoryBalances.companyId, cid),
            eq(distributorInventoryBalances.distributorId, callerSm.distributorId)
          )
        )
        .groupBy(distributorInventoryBalances.productId, distributorInventoryBalances.distributorId)
    : tx
        .select({
          productId: inventoryBalances.productId,
          warehouseId: inventoryBalances.warehouseId,
          totalAvailable: sql<string>`SUM(${inventoryBalances.availableQty})`,
        })
        .from(inventoryBalances)
        .innerJoin(warehouses, eq(inventoryBalances.warehouseId, warehouses.id))
        .where(
          branchScoped && tenant.branchId
            ? and(eq(inventoryBalances.companyId, cid), eq(warehouses.branchId, tenant.branchId))
            : eq(inventoryBalances.companyId, cid)
        )
        .groupBy(inventoryBalances.productId, inventoryBalances.warehouseId);

  const [prodRows, unitRows, convRows, catRows, brandRows, stockRows, whRows] = await Promise.all([
    tx.select().from(products).where(eq(products.companyId, cid)).orderBy(asc(products.sku)),
    tx.select().from(productUnits).where(eq(productUnits.companyId, cid)),
    tx.select().from(unitConversions).where(eq(unitConversions.companyId, cid)),
    tx.select().from(productCategories).where(eq(productCategories.companyId, cid)),
    tx.select().from(productBrands).where(eq(productBrands.companyId, cid)),
    stockQuery,
    tx
      .select()
      .from(warehouses)
      .where(
        branchScoped && tenant.branchId
          ? and(eq(warehouses.companyId, cid), eq(warehouses.branchId, tenant.branchId))
          : eq(warehouses.companyId, cid)
      ),
  ]);

  const filteredProds = hasValidSince
    ? prodRows.filter((p: any) => new Date(p.updatedAt || p.createdAt) >= sinceDate!)
    : prodRows;

  const catalogueVersion = crypto
    .createHash('sha256')
    .update(prodRows.map((p: any) => `${p.id}:${p.updatedAt || p.createdAt}`).join('|'))
    .digest('hex')
    .slice(0, 16);

  return {
    catalogueVersion,
    syncedAt: new Date().toISOString(),
    incremental: Boolean(hasValidSince),
    products: filteredProds,
    units: unitRows,
    unitConversions: convRows,
    categories: catRows,
    brands: brandRows,
    warehouses: whRows,
    stockSummary: stockRows,
  };
}

export async function getMobilePricesSync(tx: any, tenant: TenantContext) {
  const cid = tenant.companyId;
  const todayStr = todayIsoPKT();
  const [lists, items, prodRows] = await Promise.all([
    tx
      .select()
      .from(priceLists)
      .where(and(eq(priceLists.companyId, cid), eq(priceLists.isActive, true))),
    tx.select().from(priceListItems).where(eq(priceListItems.companyId, cid)),
    tx
      .select({
        id: products.id,
        sku: products.sku,
        name: products.name,
        baseUnitId: products.baseUnitId,
        tradePrice: products.tradePrice,
        wholesalePrice: products.wholesalePrice,
        retailPrice: products.retailPrice,
        distributorPrice: products.distributorPrice,
        mrp: products.mrp,
        minSellingPrice: products.minSellingPrice,
        gstRate: products.gstRate,
      })
      .from(products)
      .where(and(eq(products.companyId, cid), eq(products.status, 'ACTIVE'))),
  ]);

  const activeLists = lists.filter(
    (l: any) => (!l.validFrom || String(l.validFrom) <= todayStr) && (!l.validTo || String(l.validTo) >= todayStr)
  );
  const activeListIds = new Set(activeLists.map((l: any) => l.id));

  return {
    syncedAt: new Date().toISOString(),
    priceLists: activeLists,
    priceListItems: items.filter((i: any) => activeListIds.has(i.priceListId)),
    baseProductPrices: prodRows,
  };
}

export async function getMobileSchemesSync(tx: any, tenant: TenantContext) {
  const cid = tenant.companyId;
  const branchScoped = isBranchScopedRole(tenant);
  const todayStr = todayIsoPKT();

  const activeSchemes = await tx
    .select()
    .from(tradeSchemes)
    .where(
      and(
        eq(tradeSchemes.companyId, cid),
        eq(tradeSchemes.status, 'APPROVED'),
        lte(tradeSchemes.startDate, todayStr),
        gte(tradeSchemes.endDate, todayStr)
      )
    );

  const scoped =
    branchScoped && tenant.branchId
      ? activeSchemes.filter((s: any) => !s.branchId || s.branchId === tenant.branchId)
      : activeSchemes;

  return {
    syncedAt: new Date().toISOString(),
    activeSchemes: scoped,
  };
}

export async function getEnrichedMobileSyncBundle(
  tx: any,
  tenant: TenantContext,
  opts?: { updatedSince?: string; deviceId?: string; appVersion?: string }
) {
  const cid = tenant.companyId;
  const branchScoped = isBranchScopedRole(tenant);
  const callerSm = await resolveCallerSalesman(tx, tenant);

  const custConds: any[] = [eq(customers.companyId, cid)];
  if (branchScoped && tenant.branchId) custConds.push(eq(customers.branchId, tenant.branchId));

  const [custRows, routeRows, smRows, catData, priceData, schemeData, assetAccounts, recentLogs] = await Promise.all([
    tx.select().from(customers).where(and(...custConds)),
    tx.select().from(routes).where(eq(routes.companyId, cid)),
    tx.select({ id: salesmen.id, branchId: salesmen.branchId, salesmanCode: salesmen.salesmanCode }).from(salesmen).where(eq(salesmen.companyId, cid)),
    getMobileCatalogueSync(tx, tenant, opts?.updatedSince),
    getMobilePricesSync(tx, tenant),
    getMobileSchemesSync(tx, tenant),
    tx
      .select({
        id: accounts.id,
        accountCode: accounts.accountCode,
        accountName: accounts.accountName,
        subType: accounts.subType,
      })
      .from(accounts)
      .where(and(eq(accounts.companyId, cid), eq(accounts.accountType, 'ASSET'), eq(accounts.isPostable, true)))
      .orderBy(asc(accounts.accountCode)),
    tx
      .select()
      .from(mobileSyncLogs)
      .where(
        callerSm
          ? and(eq(mobileSyncLogs.companyId, cid), eq(mobileSyncLogs.salesmanId, callerSm.id))
          : eq(mobileSyncLogs.companyId, cid)
      )
      .orderBy(desc(mobileSyncLogs.createdAt))
      .limit(15),
  ]);

  const scopedCustRows = callerSm
    ? await filterCustomersForSalesman(tx, cid, callerSm, custRows)
    : custRows;

  let scopedRoutes =
    branchScoped && tenant.branchId
      ? routeRows.filter((r: any) => smRows.some((s: any) => s.id === r.salesmanId && s.branchId === tenant.branchId))
      : routeRows;
  if (callerSm) {
    scopedRoutes = scopedRoutes.filter((r: any) => r.salesmanId === callerSm.id);
  }

  const depositAccounts = assetAccounts.filter(
    (a: any) => ['1010', '1020', '1021', '1022'].includes(a.accountCode) || a.subType === 'CASH' || a.subType === 'BANK'
  );

  await tx.insert(mobileSyncLogs).values({
    companyId: cid,
    branchId: callerSm?.branchId ?? tenant.branchId ?? null,
    salesmanId: callerSm?.id ?? null,
    userId: tenant.userId,
    syncBatchId: `PULL-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    deviceId: opts?.deviceId ?? null,
    appVersion: opts?.appVersion ?? null,
    syncType: 'BUNDLE_PULL',
    status: 'COMPLETED',
    totalItems: scopedCustRows.length + catData.products.length,
    syncedCount: scopedCustRows.length + catData.products.length,
  });

  // Preserve ALL legacy keys while adding enriched sync metadata
  return {
    serverTimePKT: new Date().toLocaleString('en-PK', { timeZone: 'Asia/Karachi' }),
    syncedAt: catData.syncedAt,
    catalogueVersion: catData.catalogueVersion,
    salesmanProfile: callerSm,
    customers: scopedCustRows,
    products: catData.products,
    units: catData.units,
    unitConversions: catData.unitConversions,
    categories: catData.categories,
    brands: catData.brands,
    warehouses: catData.warehouses,
    routes: scopedRoutes,
    stockSummary: catData.stockSummary,
    priceLists: priceData.priceLists,
    priceListItems: priceData.priceListItems,
    activeSchemes: schemeData.activeSchemes,
    depositAccounts,
    recentSyncLogs: recentLogs,
  };
}

export function resolveAuthoritativeBaseUnitPrice(prod: any, customerCategory?: string): number {
  const cat = (customerCategory || 'RETAILER').toUpperCase();
  if (cat === 'WHOLESALER' || cat === 'KEY_ACCOUNT') {
    const wp = Number(prod.wholesalePrice || 0);
    if (wp > 0) return wp;
  }
  const rp = Number(prod.retailPrice || 0);
  if (rp > 0) return rp;
  const tp = Number(prod.tradePrice || 0);
  if (tp > 0) return tp;
  return Number(prod.distributorPrice || 0);
}

export async function processOfflineOrderWithValidation(
  tx: any,
  tenant: TenantContext,
  input: {
    idempotencyKey: string;
    salesmanId: string;
    customerId: string;
    branchId: string;
    warehouseId: string;
    saleType: 'CASH' | 'CREDIT';
    requestedSchemeIds?: string[];
    applyAutoSchemes?: boolean;
    clientExpectedNetTotal?: number;
    conflictPolicy?: 'SERVER_AUTHORITATIVE' | 'REJECT_ON_MISMATCH';
    useServerPricing?: boolean;
    orderDate?: string;
    items: { productId: string; unitId: string; qty: number; unitPrice?: number }[];
  }
) {
  const existing = await tx
    .select()
    .from(salesOrders)
    .where(and(eq(salesOrders.companyId, tenant.companyId), eq(salesOrders.idempotencyKey, input.idempotencyKey)))
    .limit(1);
  if (existing.length > 0) {
    return { status: 'DEDUPLICATED' as const, deduplicated: true, order: existing[0] };
  }

  assertBranchAccess(tenant, input.branchId, 'offline mobile order');
  const sm = await resolveCallerSalesman(tx, tenant, input.salesmanId);
  if (!sm) throw new HttpError(404, 'Salesman not found.');
  const cust = await assertCompanyRecord<any>(tx, customers, input.customerId, tenant.companyId, 'Customer');
  assertBranchAccess(tenant, cust.branchId, 'customer');
  if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
    if (sm.branchId && input.branchId !== sm.branchId) {
      throw new HttpError(403, 'Forbidden: Salesman cannot book orders outside their assigned branch.');
    }
    await assertSalesmanCustomerAccess(tx, tenant, sm, cust, 'offline order customer');
  }
  await assertCompanyRecord(tx, branches, input.branchId, tenant.companyId, 'Branch');
  await assertCompanyRecord(tx, warehouses, input.warehouseId, tenant.companyId, 'Warehouse');

  const todayStr = todayIsoPKT();
  const orderDate = input.orderDate || todayStr;

  let subtotal = 0;
  const preScheme: any[] = [];
  const priceAdjustments: { sku: string; clientUnitPrice: number; serverUnitPrice: number }[] = [];

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    const prod = await assertCompanyRecord<any>(tx, products, item.productId, tenant.companyId, 'Product');
    if (prod.status !== 'ACTIVE') {
      throw new HttpError(400, `Product ${prod.sku} is inactive.`);
    }

    const baseQty = await convertToBaseUnits(tx, tenant.companyId, item.productId, item.unitId, item.qty);
    const factor = baseQty / (item.qty || 1);
    const serverBasePrice = resolveAuthoritativeBaseUnitPrice(prod, cust.customerCategory);
    const serverUnitPrice = round2(serverBasePrice * factor);

    // Server validation: never blindly accept client unit price below minSellingPrice or tampered
    let effectiveUnitPrice = serverUnitPrice;
    if (item.unitPrice !== undefined && !input.useServerPricing) {
      const effectiveBaseFromClient = item.unitPrice / (factor || 1);
      if (Number(prod.minSellingPrice) > 0 && effectiveBaseFromClient + 0.01 < Number(prod.minSellingPrice)) {
        throw new HttpError(400, `Price below minimum selling price for ${prod.sku}.`);
      }
      if (Math.abs(item.unitPrice - serverUnitPrice) > 0.05) {
        priceAdjustments.push({
          sku: prod.sku,
          clientUnitPrice: item.unitPrice,
          serverUnitPrice,
        });
        // Server enforces authoritative price instead of trusting tampered offline client unit price
        effectiveUnitPrice = serverUnitPrice;
      } else {
        effectiveUnitPrice = item.unitPrice;
      }
    }

    const lineSub = round2(item.qty * effectiveUnitPrice);
    const gstRate = Number(prod.gstRate ?? 18);
    subtotal = round2(subtotal + lineSub);
    preScheme.push({
      ...item,
      unitPrice: effectiveUnitPrice,
      lineIndex: i,
      baseQty,
      lineSub,
      gstRate,
    });
  }

  // Step 1: Preview scheme evaluation WITHOUT reserving budget/usage yet.
  // Reservations happen ONLY after all price/scheme mismatch and credit checks pass.
  const schemeInput = {
    companyId: tenant.companyId,
    branchId: input.branchId,
    orderDate,
    customerId: input.customerId,
    lines: preScheme.map((p) => ({
      lineIndex: p.lineIndex,
      productId: p.productId,
      baseQty: p.baseQty,
      lineGrossBeforeDiscount: p.lineSub,
      manualDiscount: 0,
      gstRate: p.gstRate,
    })),
    requestedSchemeIds: input.requestedSchemeIds,
    applyAutoSchemes: input.applyAutoSchemes ?? true,
  };

  const computeTotalsFromEval = (evalRes: any) => {
    let disc = 0;
    let tax = 0;
    const rows: any[] = [];
    for (let i = 0; i < preScheme.length; i++) {
      const item = preScheme[i];
      const schLine = evalRes.lineResults[i];
      const lineNet = round2(Math.max(0, item.lineSub - schLine.schemeDiscountAmount));
      const lineTax = round2((lineNet * item.gstRate) / 100);
      disc = round2(disc + schLine.schemeDiscountAmount);
      tax = round2(tax + lineTax);
      rows.push({
        ...item,
        freeBaseQty: schLine.freeBaseQty,
        discountAmount: schLine.schemeDiscountAmount,
        appliedSchemeId: schLine.appliedSchemeId,
        appliedSchemeCode: schLine.appliedSchemeCode,
        lineTax,
        lineTotal: round2(lineNet + lineTax),
      });
    }
    return { discountTotal: disc, taxTotal: tax, netTotal: round2(subtotal - disc + tax), prepared: rows };
  };

  const previewEval = await evaluateAndCalculateSchemes(tx, { ...schemeInput, reserve: false });
  const previewTotals = computeTotalsFromEval(previewEval);

  // Conflict check 1: Client vs Server calculation mismatch (no scheme budget mutated on CONFLICT)
  if (
    input.conflictPolicy === 'REJECT_ON_MISMATCH' &&
    ((input.clientExpectedNetTotal !== undefined && Math.abs(input.clientExpectedNetTotal - previewTotals.netTotal) > 1) ||
      priceAdjustments.length > 0)
  ) {
    return {
      status: 'CONFLICT' as const,
      deduplicated: false,
      conflictReason: `Price/Scheme calculation mismatch: client expected Rs. ${input.clientExpectedNetTotal ?? 'N/A'}, server verified Rs. ${previewTotals.netTotal}.`,
      serverSnapshot: {
        subtotal,
        discountTotal: previewTotals.discountTotal,
        taxTotal: previewTotals.taxTotal,
        netTotal: previewTotals.netTotal,
        priceAdjustments,
      },
    };
  }

  // Conflict check 2: Credit hold or credit limit exceeded on CREDIT orders (no scheme budget mutated on CONFLICT)
  let effectiveLimit = 0;
  if (input.saleType === 'CREDIT') {
    if (cust.creditHold) {
      return {
        status: 'CONFLICT' as const,
        deduplicated: false,
        conflictReason: `Customer ${cust.shopName} is on Credit Hold (${cust.creditHoldReason || 'Overdue balance'}).`,
        serverSnapshot: { creditHold: true, currentBalance: Number(cust.currentBalance), creditLimit: Number(cust.creditLimit) },
      };
    }
    const overrideAmt =
      cust.creditOverrideUntil && String(cust.creditOverrideUntil) >= todayStr ? Number(cust.creditOverrideAmount || 0) : 0;
    effectiveLimit = round2(Number(cust.creditLimit) + overrideAmt);
    const projected = round2(Number(cust.currentBalance) + previewTotals.netTotal);
    if (effectiveLimit > 0 && projected > effectiveLimit) {
      return {
        status: 'CONFLICT' as const,
        deduplicated: false,
        conflictReason: `Credit limit exceeded for ${cust.shopName}: projected Rs. ${projected.toLocaleString()} > limit Rs. ${effectiveLimit.toLocaleString()}.`,
        serverSnapshot: { currentBalance: Number(cust.currentBalance), effectiveLimit, orderNetTotal: previewTotals.netTotal },
      };
    }
  }

  // Step 2: All validations passed — atomically reserve scheme budget/usage now right before persisting order
  const schemeEval = await evaluateAndCalculateSchemes(tx, { ...schemeInput, reserve: true });
  const { discountTotal, taxTotal, netTotal, prepared } = computeTotalsFromEval(schemeEval);

  // Guard against concurrent scheme budget exhaustion shifting credit order total over effective limit
  if (input.saleType === 'CREDIT' && effectiveLimit > 0) {
    const projectedAfterReserve = round2(Number(cust.currentBalance) + netTotal);
    if (projectedAfterReserve > effectiveLimit) {
      throw new HttpError(
        409,
        `Credit limit exceeded after scheme budget lock for ${cust.shopName}: projected Rs. ${projectedAfterReserve.toLocaleString()} > limit Rs. ${effectiveLimit.toLocaleString()}.`
      );
    }
  }

  const [so] = await tx
    .insert(salesOrders)
    .values({
      companyId: tenant.companyId,
      branchId: input.branchId,
      warehouseId: input.warehouseId,
      orderNumber: `MOB-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
      orderSource: 'ANDROID_APP',
      customerId: input.customerId,
      salesmanId: sm.id,
      saleType: input.saleType,
      orderDate,
      status: 'PENDING_APPROVAL',
      subtotal: subtotal.toFixed(2),
      discountTotal: discountTotal.toFixed(2),
      taxTotal: taxTotal.toFixed(2),
      netTotal: netTotal.toFixed(2),
      schemeAppliedSummary: schemeEval.summary.length > 0 ? schemeEval.summary : null,
      notes:
        priceAdjustments.length > 0
          ? `Server-validated prices applied (${priceAdjustments.length} SKU adjustment(s))`
          : null,
      idempotencyKey: input.idempotencyKey,
      createdBy: tenant.userId,
    })
    .returning();

  const itemByIdx = new Map<number, string>();
  for (let i = 0; i < prepared.length; i++) {
    const item = prepared[i];
    const [createdItem] = await tx
      .insert(salesOrderItems)
      .values({
        salesOrderId: so.id,
        productId: item.productId,
        unitId: item.unitId,
        qty: item.qty.toFixed(3),
        baseQty: item.baseQty.toFixed(3),
        freeBaseQty: item.freeBaseQty.toFixed(3),
        unitPrice: item.unitPrice.toFixed(4),
        discountAmount: item.discountAmount.toFixed(2),
        taxAmount: item.lineTax.toFixed(2),
        lineTotal: item.lineTotal.toFixed(2),
        appliedSchemeId: item.appliedSchemeId,
        appliedSchemeCode: item.appliedSchemeCode,
      })
      .returning();
    itemByIdx.set(i, createdItem.id);
  }

  for (const app of schemeEval.applications) {
    await tx.insert(schemeApplications).values({
      companyId: tenant.companyId,
      branchId: input.branchId,
      schemeId: app.schemeId,
      salesOrderId: so.id,
      salesOrderItemId: itemByIdx.get(app.lineIndex) ?? null,
      productId: app.productId,
      freeProductId: app.freeProductId,
      distributorId: app.distributorId,
      customerId: app.customerId,
      territoryId: app.territoryId,
      paidBaseQty: app.paidBaseQty.toFixed(3),
      freeBaseQty: app.freeBaseQty.toFixed(3),
      discountAmount: app.discountAmount.toFixed(2),
      freeGoodsCost: app.estimatedFreeGoodsCost.toFixed(2),
      totalExpenseValue: app.totalEstimatedExpense.toFixed(2),
      status: 'RESERVED',
      appliedDate: orderDate,
    });
  }

  return {
    status: 'SYNCED' as const,
    deduplicated: false,
    order: so,
    priceAdjustments,
    serverCalculatedTotal: netTotal,
  };
}

export async function processOfflineCollectionWithValidation(
  tx: any,
  tenant: TenantContext,
  input: {
    idempotencyKey: string;
    salesmanId: string;
    customerId: string;
    accountId: string;
    paymentMethod: 'CASH' | 'BANK_TRANSFER' | 'CHEQUE' | 'ONLINE';
    amount: number;
    receiptDate: string;
    referenceNo?: string;
    salesInvoiceId?: string;
  }
) {
  const existing = await tx
    .select()
    .from(receipts)
    .where(and(eq(receipts.companyId, tenant.companyId), eq(receipts.idempotencyKey, input.idempotencyKey)))
    .limit(1);
  if (existing.length > 0) {
    return { status: 'DEDUPLICATED' as const, deduplicated: true, receipt: existing[0] };
  }

  const sm = await resolveCallerSalesman(tx, tenant, input.salesmanId);
  if (!sm) throw new HttpError(404, 'Salesman not found.');
  const [cust] = await tx
    .select()
    .from(customers)
    .where(and(eq(customers.id, input.customerId), eq(customers.companyId, tenant.companyId)))
    .for('update');
  if (!cust) throw new HttpError(404, 'Customer not found in active company.');
  assertBranchAccess(tenant, cust.branchId, 'salesman collection');
  if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
    await assertSalesmanCustomerAccess(tx, tenant, sm, cust, 'salesman collection customer');
  }
  if (input.salesInvoiceId) {
    const inv = await assertCompanyRecord<any>(tx, salesInvoices, input.salesInvoiceId, tenant.companyId, 'Sales invoice');
    if (inv.customerId !== cust.id) {
      throw new HttpError(403, 'Forbidden: Invoice does not belong to the specified customer.');
    }
  }

  const depositAcc = await assertCompanyRecord<any>(tx, accounts, input.accountId, tenant.companyId, 'Deposit account');
  if (depositAcc.accountType !== 'ASSET') {
    throw new HttpError(400, 'Collection account must be an active Cash/Bank ASSET account.');
  }

  const arAccount = await getControlAccount(tx, tenant.companyId, 'AR');
  const branchId = await resolveEffectiveBranchId(tx, tenant, cust.branchId);
  const amt = round2(input.amount);

  const je = await postJournalEntry(tx, {
    companyId: tenant.companyId,
    branchId,
    voucherType: 'RV',
    entryDate: input.receiptDate,
    description: `Field collection from ${cust.shopName} (${sm.salesmanCode})`,
    referenceType: 'MOBILE_COLLECTION',
    referenceId: cust.id,
    createdBy: tenant.userId,
    lines: [
      { accountId: input.accountId, debit: amt, credit: 0, narration: `Field collection (${input.paymentMethod})` },
      { accountId: arAccount.id, partyType: 'CUSTOMER', partyId: cust.id, debit: 0, credit: amt, narration: `AR credit (${cust.shopName})` },
    ],
  });

  const [rec] = await tx
    .insert(receipts)
    .values({
      companyId: tenant.companyId,
      branchId,
      receiptNumber: `MOB-RV-${Date.now().toString().slice(-6)}-${Math.floor(10 + Math.random() * 90)}`,
      customerId: cust.id,
      salesmanId: sm.id,
      salesInvoiceId: input.salesInvoiceId ?? null,
      accountId: input.accountId,
      paymentMethod: input.paymentMethod,
      amount: amt.toFixed(2),
      receiptDate: input.receiptDate,
      referenceNo: input.referenceNo ?? null,
      journalEntryId: je.id,
      idempotencyKey: input.idempotencyKey,
      createdBy: tenant.userId,
    })
    .returning();

  // Allocate against open customer sales invoices (target invoice first, then FIFO)
  const openInvs = await tx
    .select()
    .from(salesInvoices)
    .where(
      and(
        eq(salesInvoices.companyId, tenant.companyId),
        eq(salesInvoices.customerId, cust.id),
        eq(salesInvoices.status, 'POSTED')
      )
    )
    .orderBy(asc(salesInvoices.invoiceDate), asc(salesInvoices.createdAt))
    .for('update');

  const ordered = [
    ...openInvs.filter((i: any) => i.id === input.salesInvoiceId && i.paymentStatus !== 'PAID'),
    ...openInvs.filter((i: any) => i.id !== input.salesInvoiceId && i.paymentStatus !== 'PAID'),
  ];

  let remaining = amt;
  for (const inv of ordered) {
    if (remaining <= 0.009) break;
    const paidAlready = Number(inv.paidAmount || 0);
    const openAmt = round2(Math.max(0, Number(inv.netTotal) - paidAlready));
    if (openAmt <= 0) continue;
    const alloc = round2(Math.min(remaining, openAmt));
    const nextPaid = round2(paidAlready + alloc);
    const nextStatus = nextPaid + 0.01 >= Number(inv.netTotal) ? 'PAID' : 'PARTIAL';

    await tx
      .update(salesInvoices)
      .set({ paidAmount: nextPaid.toFixed(2), paymentStatus: nextStatus })
      .where(eq(salesInvoices.id, inv.id));

    await tx.insert(receiptAllocations).values({
      companyId: tenant.companyId,
      receiptId: rec.id,
      salesInvoiceId: inv.id,
      allocatedAmount: alloc.toFixed(2),
    });
    remaining = round2(remaining - alloc);
  }

  const newBal = round2(Number(cust.currentBalance) - amt);
  await tx.update(customers).set({ currentBalance: newBal.toFixed(2), updatedAt: new Date() }).where(eq(customers.id, cust.id));

  await refreshOverdueAndRiskFlags(tx, tenant.companyId, {
    partyType: 'CUSTOMER',
    partyId: cust.id,
    actorId: tenant.userId,
    actorName: tenant.fullName,
    createAlerts: false,
  });

  return { status: 'SYNCED' as const, deduplicated: false, receipt: rec, journalEntry: je, newBalance: newBal };
}

export async function processCustomerGpsUpdate(
  tx: any,
  tenant: TenantContext,
  input: {
    customerId: string;
    salesmanId?: string;
    gpsLat: number;
    gpsLng: number;
    isMockGps?: boolean;
    forceUpdate?: boolean;
    recordedAt?: string;
  }
) {
  const sm = await resolveCallerSalesman(tx, tenant, input.salesmanId);
  const cust = await assertCompanyRecord<any>(tx, customers, input.customerId, tenant.companyId, 'Customer');
  assertBranchAccess(tenant, cust.branchId, 'customer GPS update');
  if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN' && sm) {
    await assertSalesmanCustomerAccess(tx, tenant, sm, cust, 'customer GPS update');
  }

  if (input.isMockGps) {
    return {
      status: 'REJECTED' as const,
      salesmanId: sm?.id ?? null,
      branchId: cust.branchId ?? sm?.branchId ?? null,
      conflictReason: 'Mock/spoofed GPS location is blocked by server security policy.',
      retryable: false,
    };
  }

  const existingLat = cust.gpsLat ? Number(cust.gpsLat) : null;
  const existingLng = cust.gpsLng ? Number(cust.gpsLng) : null;
  let driftKm: number | null = null;
  if (existingLat !== null && existingLng !== null) {
    driftKm = haversineKm(existingLat, existingLng, input.gpsLat, input.gpsLng);
    if (driftKm > 5 && !input.forceUpdate) {
      return {
        status: 'CONFLICT' as const,
        salesmanId: sm?.id ?? null,
        branchId: cust.branchId ?? sm?.branchId ?? null,
        conflictReason: `GPS drift conflict: new coordinates are ${driftKm} km away from verified shop location. Pass forceUpdate=true after supervisor check.`,
        serverSnapshot: { existingLat, existingLng, driftKm },
        retryable: false,
      };
    }
  }

  const [updated] = await tx
    .update(customers)
    .set({
      gpsLat: input.gpsLat.toFixed(7),
      gpsLng: input.gpsLng.toFixed(7),
      updatedAt: new Date(),
    })
    .where(and(eq(customers.id, cust.id), eq(customers.companyId, tenant.companyId)))
    .returning();

  if (sm) {
    await tx.insert(salesmanActivityLogs).values({
      companyId: tenant.companyId,
      salesmanId: sm.id,
      eventType: 'CUSTOMER_GPS_CAPTURED',
      gpsLat: input.gpsLat.toFixed(7),
      gpsLng: input.gpsLng.toFixed(7),
      notes: `GPS coordinates updated for ${cust.shopName}${driftKm !== null ? ` (drift ${driftKm} km)` : ''}`,
      recordedAt: input.recordedAt ? new Date(input.recordedAt) : new Date(),
    });
  }

  return {
    status: 'SYNCED' as const,
    salesmanId: sm?.id ?? null,
    branchId: cust.branchId ?? sm?.branchId ?? null,
    customer: updated,
    driftKm,
  };
}

export async function processUnifiedBatchSync(
  tx: any,
  tenant: TenantContext,
  payload: {
    syncBatchId?: string;
    deviceId?: string;
    appVersion?: string;
    clientSyncedAt?: string;
    conflictPolicy?: 'SERVER_AUTHORITATIVE' | 'REJECT_ON_MISMATCH';
    visits: any[];
    breadcrumbs: any[];
    orders: any[];
    collections: any[];
    customerGpsUpdates: any[];
  }
) {
  const cid = tenant.companyId;
  const syncBatchId = payload.syncBatchId || `BATCH-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;

  // Batch-level automatic retry deduplication check
  if (payload.syncBatchId) {
    const [prevBatch] = await tx
      .select()
      .from(mobileSyncLogs)
      .where(and(eq(mobileSyncLogs.companyId, cid), eq(mobileSyncLogs.syncBatchId, payload.syncBatchId)))
      .for('update');

    if (prevBatch && prevBatch.status === 'COMPLETED') {
      const [updatedLog] = await tx
        .update(mobileSyncLogs)
        .set({ retryCount: prevBatch.retryCount + 1, updatedAt: new Date() })
        .where(eq(mobileSyncLogs.id, prevBatch.id))
        .returning();

      return {
        success: true,
        batchDeduplicated: true,
        syncBatchId,
        syncLogId: updatedLog.id,
        retryCount: updatedLog.retryCount,
        visitsSynced: 0,
        visitsDeduplicated: prevBatch.syncedCount,
        visitsRejected: 0,
        breadcrumbsSynced: 0,
        ordersSynced: 0,
        ordersDeduplicated: 0,
        ordersConflict: 0,
        ordersRejected: 0,
        collectionsSynced: 0,
        collectionsDeduplicated: 0,
        collectionsRejected: 0,
        gpsUpdatesSynced: 0,
        conflicts: [],
        itemResults: prevBatch.itemResults || [],
        retryPolicy: { retryable: false, retryAfterMs: 0 },
        serverTime: new Date().toISOString(),
      };
    }
  }

  const callerSm = await resolveCallerSalesman(tx, tenant);
  let resolvedSalesmanId: string | null = callerSm?.id || null;
  let resolvedBranchId: string | null = callerSm?.branchId || tenant.branchId || null;

  let visitsSynced = 0;
  let visitsDeduplicated = 0;
  let visitsRejected = 0;
  let breadcrumbsSynced = 0;
  let ordersSynced = 0;
  let ordersDeduplicated = 0;
  let ordersConflict = 0;
  let ordersRejected = 0;
  let collectionsSynced = 0;
  let collectionsDeduplicated = 0;
  let collectionsRejected = 0;
  let gpsUpdatesSynced = 0;

  const itemResults: any[] = [];
  const conflicts: any[] = [];

  // 1. Visits
  for (const v of payload.visits) {
    if (v.isMockGps) {
      visitsRejected++;
      const resItem = { entity: 'VISIT', idempotencyKey: v.idempotencyKey, status: 'REJECTED', conflictReason: 'Mock GPS blocked', retryable: false };
      itemResults.push(resItem);
      conflicts.push(resItem);
      continue;
    }

    const existing = await tx
      .select()
      .from(salesmanVisits)
      .where(and(eq(salesmanVisits.companyId, cid), eq(salesmanVisits.idempotencyKey, v.idempotencyKey)))
      .limit(1);
    if (existing.length > 0) {
      visitsDeduplicated++;
      itemResults.push({ entity: 'VISIT', idempotencyKey: v.idempotencyKey, status: 'DEDUPLICATED', entityId: existing[0].id, retryable: false });
      continue;
    }

    const sm = await resolveCallerSalesman(tx, tenant, v.salesmanId);
    assertBranchAccess(tenant, sm.branchId, 'salesman visit');
    resolvedSalesmanId = resolvedSalesmanId || sm.id;
    resolvedBranchId = resolvedBranchId || sm.branchId;
    const cust = await assertCompanyRecord<any>(tx, customers, v.customerId, cid, 'Customer');
    assertBranchAccess(tenant, cust.branchId, 'customer visit');
    if (!tenant.isSuperAdmin && tenant.roleCode === 'SALESMAN') {
      await assertSalesmanCustomerAccess(tx, tenant, sm, cust, 'customer visit');
    }

    if (v.routeId) {
      const route = await assertCompanyRecord<any>(tx, routes, v.routeId, cid, 'Route');
      if (tenant.roleCode === 'SALESMAN' && route.salesmanId !== sm.id) {
        throw new HttpError(403, 'Forbidden: Offline visit route is not assigned to this salesman.');
      }
    }

    const [createdVisit] = await tx
      .insert(salesmanVisits)
      .values({
        companyId: cid,
        salesmanId: sm.id,
        customerId: v.customerId,
        routeId: v.routeId ?? null,
        beatId: v.beatId ?? null,
        checkInAt: new Date(v.checkInAt),
        checkOutAt: v.checkOutAt ? new Date(v.checkOutAt) : null,
        gpsLat: Number(v.gpsLat).toFixed(7),
        gpsLng: Number(v.gpsLng).toFixed(7),
        checkOutGpsLat: v.checkOutGpsLat ? Number(v.checkOutGpsLat).toFixed(7) : null,
        checkOutGpsLng: v.checkOutGpsLng ? Number(v.checkOutGpsLng).toFixed(7) : null,
        durationSeconds: v.durationSeconds ?? 0,
        isProductive: Boolean(v.isProductive),
        visitOutcome: v.visitOutcome || 'ORDER_BOOKED',
        nonProductiveReason: v.nonProductiveReason ?? null,
        notes: v.notes ?? null,
        idempotencyKey: v.idempotencyKey,
      })
      .returning();

    visitsSynced++;
    itemResults.push({ entity: 'VISIT', idempotencyKey: v.idempotencyKey, status: 'SYNCED', entityId: createdVisit.id, retryable: false });
  }

  // 2. Breadcrumbs
  for (const b of payload.breadcrumbs) {
    const sm = await resolveCallerSalesman(tx, tenant, b.salesmanId);
    assertBranchAccess(tenant, sm.branchId, 'salesman breadcrumb');
    resolvedSalesmanId = resolvedSalesmanId || sm.id;
    resolvedBranchId = resolvedBranchId || sm.branchId;
    await tx.insert(salesmanActivityLogs).values({
      companyId: cid,
      salesmanId: sm.id,
      routeId: b.routeId ?? null,
      eventType: b.eventType || 'BREADCRUMB',
      gpsLat: Number(b.gpsLat).toFixed(7),
      gpsLng: Number(b.gpsLng).toFixed(7),
      recordedAt: new Date(b.recordedAt),
    });
    breadcrumbsSynced++;
  }

  // 3. Offline Orders (each guarded by SAVEPOINT so any error rolls back scheme reservations cleanly)
  for (let ordIdx = 0; ordIdx < payload.orders.length; ordIdx++) {
    const ord = payload.orders[ordIdx];
    const spName = `mob_ord_${ordIdx}`;
    await tx.execute(sql.raw(`SAVEPOINT ${spName}`));
    try {
      const resOrd = await processOfflineOrderWithValidation(tx, tenant, {
        ...ord,
        conflictPolicy: ord.conflictPolicy || payload.conflictPolicy || 'SERVER_AUTHORITATIVE',
      });
      resolvedSalesmanId = resolvedSalesmanId || ord.salesmanId;
      resolvedBranchId = resolvedBranchId || ord.branchId;

      if (resOrd.status === 'DEDUPLICATED') {
        await tx.execute(sql.raw(`RELEASE SAVEPOINT ${spName}`));
        ordersDeduplicated++;
        itemResults.push({ entity: 'ORDER', idempotencyKey: ord.idempotencyKey, status: 'DEDUPLICATED', entityId: resOrd.order.id, retryable: false });
      } else if (resOrd.status === 'CONFLICT') {
        await tx.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${spName}`));
        await tx.execute(sql.raw(`RELEASE SAVEPOINT ${spName}`));
        ordersConflict++;
        const conflictItem = {
          entity: 'ORDER',
          idempotencyKey: ord.idempotencyKey,
          status: 'CONFLICT',
          conflictReason: resOrd.conflictReason,
          serverSnapshot: resOrd.serverSnapshot,
          retryable: false,
        };
        itemResults.push(conflictItem);
        conflicts.push(conflictItem);
      } else {
        await tx.execute(sql.raw(`RELEASE SAVEPOINT ${spName}`));
        ordersSynced++;
        itemResults.push({
          entity: 'ORDER',
          idempotencyKey: ord.idempotencyKey,
          status: 'SYNCED',
          entityId: resOrd.order.id,
          serverCalculatedTotal: resOrd.serverCalculatedTotal,
          priceAdjustments: resOrd.priceAdjustments,
          retryable: false,
        });
      }
    } catch (err: any) {
      await tx.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${spName}`));
      await tx.execute(sql.raw(`RELEASE SAVEPOINT ${spName}`));
      if (err instanceof HttpError && err.status === 403) throw err;
      if (err instanceof HttpError && err.status === 409) {
        ordersConflict++;
        const conflictItem = {
          entity: 'ORDER',
          idempotencyKey: ord.idempotencyKey,
          status: 'CONFLICT',
          conflictReason: err.message,
          retryable: false,
        };
        itemResults.push(conflictItem);
        conflicts.push(conflictItem);
        continue;
      }
      ordersRejected++;
      const rejItem = {
        entity: 'ORDER',
        idempotencyKey: ord.idempotencyKey,
        status: 'REJECTED',
        conflictReason: err?.message || 'Order validation failed',
        retryable: false,
      };
      itemResults.push(rejItem);
      conflicts.push(rejItem);
    }
  }

  // 4. Offline Collections (each guarded by SAVEPOINT so partial failures never abort the batch)
  for (let colIdx = 0; colIdx < payload.collections.length; colIdx++) {
    const col = payload.collections[colIdx];
    const spName = `mob_col_${colIdx}`;
    await tx.execute(sql.raw(`SAVEPOINT ${spName}`));
    try {
      const resCol = await processOfflineCollectionWithValidation(tx, tenant, col);
      await tx.execute(sql.raw(`RELEASE SAVEPOINT ${spName}`));
      resolvedSalesmanId = resolvedSalesmanId || col.salesmanId;
      if (resCol.status === 'DEDUPLICATED') {
        collectionsDeduplicated++;
        itemResults.push({ entity: 'COLLECTION', idempotencyKey: col.idempotencyKey, status: 'DEDUPLICATED', entityId: resCol.receipt.id, retryable: false });
      } else {
        collectionsSynced++;
        itemResults.push({ entity: 'COLLECTION', idempotencyKey: col.idempotencyKey, status: 'SYNCED', entityId: resCol.receipt.id, retryable: false });
      }
    } catch (err: any) {
      await tx.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${spName}`));
      await tx.execute(sql.raw(`RELEASE SAVEPOINT ${spName}`));
      if (err instanceof HttpError && err.status === 403) throw err;
      collectionsRejected++;
      const rejItem = {
        entity: 'COLLECTION',
        idempotencyKey: col.idempotencyKey,
        status: 'REJECTED',
        conflictReason: err?.message || 'Collection validation failed',
        retryable: false,
      };
      itemResults.push(rejItem);
      conflicts.push(rejItem);
    }
  }

  // 5. Customer GPS Updates
  for (const gps of payload.customerGpsUpdates) {
    const resGps = await processCustomerGpsUpdate(tx, tenant, gps);
    resolvedSalesmanId = resolvedSalesmanId || resGps.salesmanId || gps.salesmanId || null;
    resolvedBranchId = resolvedBranchId || resGps.branchId || null;
    if (resGps.status === 'SYNCED') {
      gpsUpdatesSynced++;
      itemResults.push({ entity: 'CUSTOMER_GPS', customerId: gps.customerId, status: 'SYNCED', driftKm: resGps.driftKm, retryable: false });
    } else {
      const item = {
        entity: 'CUSTOMER_GPS',
        customerId: gps.customerId,
        status: resGps.status,
        conflictReason: resGps.conflictReason,
        serverSnapshot: (resGps as any).serverSnapshot,
        retryable: false,
      };
      itemResults.push(item);
      conflicts.push(item);
    }
  }

  const totalItems =
    payload.visits.length +
    payload.orders.length +
    payload.collections.length +
    payload.customerGpsUpdates.length;
  const totalSynced = visitsSynced + ordersSynced + collectionsSynced + gpsUpdatesSynced;
  const totalDedup = visitsDeduplicated + ordersDeduplicated + collectionsDeduplicated;
  const totalConflict = conflicts.filter((c) => c.status === 'CONFLICT').length;
  const totalRejected = conflicts.filter((c) => c.status === 'REJECTED').length;

  const batchStatus = conflicts.length > 0 ? 'PARTIAL_CONFLICT' : 'COMPLETED';

  const [syncLog] = await tx
    .insert(mobileSyncLogs)
    .values({
      companyId: cid,
      branchId: resolvedBranchId,
      salesmanId: resolvedSalesmanId,
      userId: tenant.userId,
      syncBatchId,
      deviceId: payload.deviceId ?? null,
      appVersion: payload.appVersion ?? null,
      syncType: 'BATCH_PUSH',
      status: batchStatus,
      totalItems,
      syncedCount: totalSynced,
      deduplicatedCount: totalDedup,
      conflictCount: totalConflict,
      rejectedCount: totalRejected,
      itemResults,
      clientSyncedAt: payload.clientSyncedAt ? new Date(payload.clientSyncedAt) : null,
    })
    .onConflictDoUpdate({
      target: [mobileSyncLogs.companyId, mobileSyncLogs.syncBatchId],
      set: {
        retryCount: sql`${mobileSyncLogs.retryCount} + 1`,
        status: batchStatus,
        syncedCount: totalSynced,
        deduplicatedCount: totalDedup,
        conflictCount: totalConflict,
        rejectedCount: totalRejected,
        itemResults,
        updatedAt: new Date(),
      },
    })
    .returning();

  return {
    success: true,
    batchDeduplicated: false,
    syncBatchId,
    syncLogId: syncLog.id,
    retryCount: syncLog.retryCount,
    visitsSynced,
    visitsDeduplicated,
    visitsRejected,
    breadcrumbsSynced,
    ordersSynced,
    ordersDeduplicated,
    ordersConflict,
    ordersRejected,
    collectionsSynced,
    collectionsDeduplicated,
    collectionsRejected,
    gpsUpdatesSynced,
    conflicts,
    itemResults,
    retryPolicy: {
      retryable: false,
      retryAfterMs: 0,
      idempotentBatchKey: syncBatchId,
    },
    serverTime: new Date().toISOString(),
  };
}
