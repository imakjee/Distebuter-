import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import {
  branches,
  inventoryBalances,
  productBrands,
  products,
  purchaseItems,
  purchases,
  goodsReceipts,
  salesInvoiceItems,
  salesInvoices,
  secondaryInvoiceItems,
  secondaryInvoices,
  stockMovements,
  suppliers,
  tradeSchemes,
  warehouses,
} from '../../db/schema.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { TenantContext } from '../../middleware/auth.ts';
import { todayIsoPKT } from './accounting.service.ts';
import { BiQueryParams, resolveBiScope } from './bi-analytics.service.ts';
import { withTenantTx } from './tenant-guard.ts';

export interface BiForecastQueryParams extends BiQueryParams {
  horizonMonths?: number;
  lookbackMonths?: number;
}

function addMonths(yyyyMm: string, delta: number): string {
  const [y0, m0] = yyyyMm.split('-').map(Number);
  const idx = y0 * 12 + (m0 - 1) + delta;
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  return `${y}-${String(m).padStart(2, '0')}`;
}

function addDaysIso(dateStr: string, delta: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function monthLabel(yyyyMm: string): string {
  const [y, m] = yyyyMm.split('-').map(Number);
  const d = new Date(Date.UTC(y, (m || 1) - 1, 1));
  return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function buildSeasonalIndices(history: { periodMonth: string; value: number }[]): Map<number, number> {
  const nonZero = history.filter((h) => h.value > 0);
  const overallAvg =
    nonZero.length > 0 ? nonZero.reduce((s, h) => s + h.value, 0) / nonZero.length : 0;

  const byCalMonth = new Map<number, number[]>();
  for (let m = 1; m <= 12; m++) byCalMonth.set(m, []);
  for (const h of nonZero) {
    const mNum = Number(h.periodMonth.slice(5, 7));
    if (mNum >= 1 && mNum <= 12) byCalMonth.get(mNum)!.push(h.value);
  }

  const indices = new Map<number, number>();
  for (let m = 1; m <= 12; m++) {
    const vals = byCalMonth.get(m)!;
    if (overallAvg <= 0 || vals.length === 0) {
      indices.set(m, 1.0);
    } else {
      const rawIdx = vals.reduce((s, v) => s + v, 0) / vals.length / overallAvg;
      // Dampened seasonal index to prevent overfitting on sparse months
      const dampened = Math.max(0.65, Math.min(1.45, 0.4 + 0.6 * rawIdx));
      indices.set(m, round2(dampened));
    }
  }
  return indices;
}

function runTimeSeriesForecast(
  history: { periodMonth: string; value: number }[],
  horizonMonths: number,
  seasonalIndices: Map<number, number>
) {
  const activeVals = history.map((h) => h.value);
  const nonZero = activeVals.filter((v) => v > 0);
  const mean = nonZero.length > 0 ? nonZero.reduce((s, v) => s + v, 0) / nonZero.length : 0;

  // Deseasonalized series for trend + weighted moving average
  const deseasonalized = history.map((h) => {
    const mNum = Number(h.periodMonth.slice(5, 7));
    const idx = seasonalIndices.get(mNum) || 1;
    return idx > 0 ? h.value / idx : h.value;
  });

  // Recent 3-month weighted average over non-empty window (fallback to overall mean)
  const tail = deseasonalized.slice(-3);
  const weights = [0.2, 0.3, 0.5];
  let wSum = 0;
  let wDenom = 0;
  for (let i = 0; i < tail.length; i++) {
    const w = weights[weights.length - tail.length + i];
    wSum += tail[i] * w;
    wDenom += w;
  }
  const recentWma = wDenom > 0 ? wSum / wDenom : mean;
  const baseLevel = nonZero.length === 0 ? 0 : Math.max(mean * 0.4, recentWma);

  // OLS slope over non-zero span (damped by 0.35)
  let slope = 0;
  if (nonZero.length >= 3) {
    const n = deseasonalized.length;
    const xMean = (n - 1) / 2;
    const yMean = deseasonalized.reduce((s, v) => s + v, 0) / n;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      num += (i - xMean) * (deseasonalized[i] - yMean);
      den += (i - xMean) ** 2;
    }
    slope = den > 0 ? (num / den) * 0.35 : 0;
  }

  // Residual std dev for 90% confidence intervals
  let varianceSum = 0;
  for (const v of nonZero) {
    varianceSum += (v - mean) ** 2;
  }
  const sigma =
    nonZero.length >= 2
      ? Math.sqrt(varianceSum / (nonZero.length - 1))
      : mean * 0.15;

  const lastMonth = history[history.length - 1]?.periodMonth ?? todayIsoPKT().slice(0, 7);
  const projections: {
    periodMonth: string;
    label: string;
    recordType: 'FORECAST';
    isForecast: true;
    actualAmount: null;
    forecastAmount: number;
    lowerBound: number;
    upperBound: number;
    seasonalIndex: number;
  }[] = [];

  for (let h = 1; h <= horizonMonths; h++) {
    const pm = addMonths(lastMonth, h);
    const mNum = Number(pm.slice(5, 7));
    const sIdx = seasonalIndices.get(mNum) || 1.0;
    const rawProjected = Math.max(0, (baseLevel + slope * h) * sIdx);
    const ciHalf = 1.645 * sigma * Math.sqrt(h) * 0.65;
    projections.push({
      periodMonth: pm,
      label: monthLabel(pm),
      recordType: 'FORECAST',
      isForecast: true,
      actualAmount: null,
      forecastAmount: round2(rawProjected),
      lowerBound: round2(Math.max(0, rawProjected - ciHalf)),
      upperBound: round2(rawProjected + ciHalf),
      seasonalIndex: sIdx,
    });
  }

  return {
    baseMonthlyLevel: round2(baseLevel),
    monthlyTrendSlope: round2(slope),
    projections,
  };
}

export async function computeBiForecasting(tenant: TenantContext, params: BiForecastQueryParams = {}) {
  return await withTenantTx(tenant, async (tx) => {
    const scope = await resolveBiScope(tx, tenant, params);
    const cid = tenant.companyId;
    const horizonMonths = Math.max(1, Math.min(12, Number(params.horizonMonths || 3)));
    const lookbackMonths = Math.max(6, Math.min(24, Number(params.lookbackMonths || 12)));
    const anchorMonth = scope.toDate.slice(0, 7);
    const historyStartMonth = addMonths(anchorMonth, -(lookbackMonths - 1));
    const historyStartDate = `${historyStartMonth}-01`;

    const [
      branchRows,
      whRows,
      brandRows,
      productRows,
      invBalRows,
      movementRows,
      allPrimaryInvs,
      allSecondaryInvs,
      purchaseRows,
      purchaseItemRows,
      grnRows,
      supplierRows,
      schemeRows,
    ] = await Promise.all([
      tx.select().from(branches).where(eq(branches.companyId, cid)),
      tx.select().from(warehouses).where(eq(warehouses.companyId, cid)),
      tx.select().from(productBrands).where(eq(productBrands.companyId, cid)),
      tx.select().from(products).where(eq(products.companyId, cid)).orderBy(asc(products.name)),
      tx.select().from(inventoryBalances).where(eq(inventoryBalances.companyId, cid)),
      tx
        .select()
        .from(stockMovements)
        .where(eq(stockMovements.companyId, cid))
        .orderBy(desc(stockMovements.createdAt)),
      tx
        .select()
        .from(salesInvoices)
        .where(and(eq(salesInvoices.companyId, cid), eq(salesInvoices.status, 'POSTED'))),
      tx
        .select()
        .from(secondaryInvoices)
        .where(and(eq(secondaryInvoices.companyId, cid), eq(secondaryInvoices.status, 'POSTED'))),
      tx.select().from(purchases).where(eq(purchases.companyId, cid)),
      tx
        .select({
          id: purchaseItems.id,
          purchaseId: purchaseItems.purchaseId,
          productId: purchaseItems.productId,
          unitId: purchaseItems.unitId,
          orderedQty: purchaseItems.orderedQty,
          baseQty: purchaseItems.baseQty,
          receivedBaseQty: purchaseItems.receivedBaseQty,
          unitPrice: purchaseItems.unitPrice,
          taxAmount: purchaseItems.taxAmount,
          lineTotal: purchaseItems.lineTotal,
        })
        .from(purchaseItems)
        .innerJoin(purchases, eq(purchaseItems.purchaseId, purchases.id))
        .where(eq(purchases.companyId, cid)),
      tx.select().from(goodsReceipts).where(eq(goodsReceipts.companyId, cid)),
      tx.select().from(suppliers).where(eq(suppliers.companyId, cid)),
      tx.select().from(tradeSchemes).where(eq(tradeSchemes.companyId, cid)),
    ]);

    const branchMap = new Map<string, any>(branchRows.map((b: any) => [b.id, b]));
    const brandMap = new Map<string, any>(brandRows.map((b: any) => [b.id, b]));
    const productMap = new Map<string, any>(productRows.map((p: any) => [p.id, p]));
    const supplierMap = new Map<string, any>(supplierRows.map((s: any) => [s.id, s]));

    const matchesScope = (rec: any) => {
      if (scope.branchId && rec.branchId !== scope.branchId) return false;
      if (scope.distributorId && rec.distributorId !== scope.distributorId) return false;
      if (scope.salesmanId && rec.salesmanId !== scope.salesmanId) return false;
      if (scope.regionId && rec.branchId) {
        if (branchMap.get(rec.branchId)?.regionId !== scope.regionId) return false;
      }
      return true;
    };

    const histPrimary = allPrimaryInvs.filter(
      (i: any) => i.invoiceDate >= historyStartDate && i.invoiceDate <= scope.toDate && matchesScope(i)
    );
    const histSecondary = allSecondaryInvs.filter(
      (i: any) => i.invoiceDate >= historyStartDate && i.invoiceDate <= scope.toDate && matchesScope(i)
    );

    // Brand slicing if requested
    let brandPrimaryTotals: Map<string, number> | null = null;
    let brandSecondaryTotals: Map<string, number> | null = null;
    if (scope.brandId) {
      brandPrimaryTotals = new Map();
      brandSecondaryTotals = new Map();
      if (histPrimary.length > 0) {
        const items = await tx
          .select()
          .from(salesInvoiceItems)
          .where(inArray(salesInvoiceItems.salesInvoiceId, histPrimary.map((i: any) => i.id)));
        for (const it of items) {
          if (productMap.get(it.productId)?.brandId !== scope.brandId) continue;
          brandPrimaryTotals.set(
            it.salesInvoiceId,
            round2((brandPrimaryTotals.get(it.salesInvoiceId) || 0) + Number(it.lineTotal || 0))
          );
        }
      }
      if (histSecondary.length > 0) {
        const items = await tx
          .select()
          .from(secondaryInvoiceItems)
          .where(inArray(secondaryInvoiceItems.secondaryInvoiceId, histSecondary.map((i: any) => i.id)));
        for (const it of items) {
          if (productMap.get(it.productId)?.brandId !== scope.brandId) continue;
          brandSecondaryTotals.set(
            it.secondaryInvoiceId,
            round2((brandSecondaryTotals.get(it.secondaryInvoiceId) || 0) + Number(it.lineTotal || 0))
          );
        }
      }
    }

    // Build contiguous month buckets from historyStartMonth to anchorMonth
    const monthBuckets: string[] = [];
    for (let i = 0; i < lookbackMonths; i++) {
      monthBuckets.push(addMonths(historyStartMonth, i));
    }
    const pMonthMap = new Map<string, number>(monthBuckets.map((m) => [m, 0]));
    const sMonthMap = new Map<string, number>(monthBuckets.map((m) => [m, 0]));

    for (const inv of histPrimary) {
      const m = inv.invoiceDate.slice(0, 7);
      if (!pMonthMap.has(m)) continue;
      const val = brandPrimaryTotals ? brandPrimaryTotals.get(inv.id) || 0 : Number(inv.netTotal || 0);
      pMonthMap.set(m, round2((pMonthMap.get(m) || 0) + val));
    }
    for (const inv of histSecondary) {
      const m = inv.invoiceDate.slice(0, 7);
      if (!sMonthMap.has(m)) continue;
      const val = brandSecondaryTotals ? brandSecondaryTotals.get(inv.id) || 0 : Number(inv.netTotal || 0);
      sMonthMap.set(m, round2((sMonthMap.get(m) || 0) + val));
    }

    const primaryHistSeries = monthBuckets.map((m) => ({ periodMonth: m, value: pMonthMap.get(m) || 0 }));
    const secondaryHistSeries = monthBuckets.map((m) => ({ periodMonth: m, value: sMonthMap.get(m) || 0 }));

    const primarySeasonIndices = buildSeasonalIndices(primaryHistSeries);
    const secondarySeasonIndices = buildSeasonalIndices(secondaryHistSeries);

    const primaryModel = runTimeSeriesForecast(primaryHistSeries, horizonMonths, primarySeasonIndices);
    const secondaryModel = runTimeSeriesForecast(secondaryHistSeries, horizonMonths, secondarySeasonIndices);

    const salesForecastTimeline = [
      ...monthBuckets.map((m) => ({
        periodMonth: m,
        label: monthLabel(m),
        recordType: 'ACTUAL' as const,
        isForecast: false,
        primaryActual: pMonthMap.get(m) || 0,
        primaryForecast: null as number | null,
        primaryLower: null as number | null,
        primaryUpper: null as number | null,
        secondaryActual: sMonthMap.get(m) || 0,
        secondaryForecast: null as number | null,
        secondaryLower: null as number | null,
        secondaryUpper: null as number | null,
      })),
      ...primaryModel.projections.map((pProj, idx) => {
        const sProj = secondaryModel.projections[idx];
        return {
          periodMonth: pProj.periodMonth,
          label: pProj.label,
          recordType: 'FORECAST' as const,
          isForecast: true,
          primaryActual: null as number | null,
          primaryForecast: pProj.forecastAmount,
          primaryLower: pProj.lowerBound,
          primaryUpper: pProj.upperBound,
          secondaryActual: null as number | null,
          secondaryForecast: sProj?.forecastAmount ?? 0,
          secondaryLower: sProj?.lowerBound ?? 0,
          secondaryUpper: sProj?.upperBound ?? 0,
        };
      }),
    ];

    // 4. Seasonal Demand Analysis + Trade Scheme Season Tag Lift
    const seasonalProfile = Array.from({ length: 12 }, (_, idx) => {
      const mNum = idx + 1;
      const pIdx = primarySeasonIndices.get(mNum) ?? 1.0;
      const sIdx = secondarySeasonIndices.get(mNum) ?? 1.0;
      const classification =
        pIdx >= 1.15 ? 'PEAK_SEASON' : pIdx >= 1.03 ? 'ABOVE_BASELINE' : pIdx <= 0.88 ? 'LOW_SEASON' : 'BASELINE';
      return {
        monthNumber: mNum,
        monthName: MONTH_NAMES[idx],
        primarySeasonalIndex: pIdx,
        secondarySeasonalIndex: sIdx,
        classification,
      };
    });

    const seasonTagsMap = new Map<
      string,
      { seasonTag: string; schemeCount: number; utilizedBudget: number; activeSchemes: number }
    >();
    for (const sc of schemeRows) {
      if (scope.branchId && sc.branchId && sc.branchId !== scope.branchId) continue;
      if (sc.status !== 'APPROVED') continue;
      const tag = sc.seasonTag || sc.campaignPeriod || 'GENERAL';
      const cur = seasonTagsMap.get(tag) || {
        seasonTag: tag,
        schemeCount: 0,
        utilizedBudget: 0,
        activeSchemes: 0,
      };
      cur.schemeCount += 1;
      cur.utilizedBudget = round2(cur.utilizedBudget + Number(sc.utilizedBudget || 0));
      if (sc.startDate <= scope.toDate && sc.endDate >= scope.fromDate) cur.activeSchemes += 1;
      seasonTagsMap.set(tag, cur);
    }

    // 2. Stock Demand Forecasting & 5. Reorder Recommendations
    const scopedWhIds = new Set(
      whRows
        .filter((w: any) => {
          if (scope.branchId && w.branchId !== scope.branchId) return false;
          if (scope.regionId && branchMap.get(w.branchId)?.regionId !== scope.regionId) return false;
          return true;
        })
        .map((w: any) => w.id)
    );

    // Lead time per supplier and company fallback
    const poMap = new Map<string, any>(purchaseRows.map((p: any) => [p.id, p]));
    const leadTimes: number[] = [];
    const supplierLeadTimes = new Map<string, number[]>();
    for (const grn of grnRows) {
      const po = poMap.get(grn.purchaseId);
      if (!po?.orderDate || !grn.receivedDate) continue;
      const days = Math.max(
        1,
        Math.round(
          (new Date(`${grn.receivedDate}T00:00:00Z`).getTime() -
            new Date(`${po.orderDate}T00:00:00Z`).getTime()) /
            86_400_000
        )
      );
      leadTimes.push(days);
      const arr = supplierLeadTimes.get(po.supplierId) || [];
      arr.push(days);
      supplierLeadTimes.set(po.supplierId, arr);
    }
    const avgCompanyLeadTimeDays =
      leadTimes.length > 0 ? Math.max(3, Math.round(leadTimes.reduce((s, d) => s + d, 0) / leadTimes.length)) : 7;

    // Open PO pipeline & preferred supplier per SKU
    const openPoQtyByProduct = new Map<string, number>();
    const preferredSupplierByProduct = new Map<string, { supplierId: string; supplierName: string; unitCost: number }>();
    const openPoIds = new Set(
      purchaseRows
        .filter(
          (p: any) =>
            (p.status === 'APPROVED' || p.status === 'PO_ISSUED' || p.status === 'REQUISITION') &&
            (!scope.branchId || p.branchId === scope.branchId)
        )
        .map((p: any) => p.id)
    );

    for (const pi of purchaseItemRows) {
      const po = poMap.get(pi.purchaseId);
      if (!po || po.companyId !== cid) continue;
      if (!preferredSupplierByProduct.has(pi.productId)) {
        const sup = supplierMap.get(po.supplierId);
        preferredSupplierByProduct.set(pi.productId, {
          supplierId: po.supplierId,
          supplierName: sup?.name ?? 'Default Supplier',
          unitCost: Number(pi.unitPrice || 0) / Math.max(1, Number(pi.baseQty || 1) / Math.max(1, Number(pi.orderedQty || 1))),
        });
      }
      if (openPoIds.has(pi.purchaseId)) {
        const rem = Math.max(0, Number(pi.baseQty || 0) - Number(pi.receivedBaseQty || 0));
        openPoQtyByProduct.set(pi.productId, round2((openPoQtyByProduct.get(pi.productId) || 0) + rem));
      }
    }

    // Current on-hand per SKU
    const skuStock = new Map<string, { availableQty: number; wac: number }>();
    for (const ib of invBalRows) {
      if (!scopedWhIds.has(ib.warehouseId)) continue;
      const cur = skuStock.get(ib.productId) || { availableQty: 0, wac: Number(ib.weightedAvgCost || 0) };
      cur.availableQty = round2(cur.availableQty + Number(ib.availableQty || 0));
      if (Number(ib.weightedAvgCost || 0) > 0) cur.wac = Number(ib.weightedAvgCost);
      skuStock.set(ib.productId, cur);
    }

    // Trailing 90-day outbound demand per SKU
    const demandWindowStart = addDaysIso(scope.toDate, -89);
    const out90Map = new Map<string, number>();
    for (const mv of movementRows) {
      if (!scopedWhIds.has(mv.warehouseId)) continue;
      if (mv.movementType !== 'SALE_OUT' && mv.movementType !== 'PRODUCTION_ISSUE') continue;
      const dt = mv.createdAt ? new Date(mv.createdAt).toISOString().slice(0, 10) : '';
      if (!dt || dt < demandWindowStart || dt > scope.toDate) continue;
      out90Map.set(mv.productId, round2((out90Map.get(mv.productId) || 0) + Math.abs(Number(mv.qtyBaseUnits || 0))));
    }

    const curMonthNum = Number(anchorMonth.slice(5, 7));
    const currentSeasonFactor = primarySeasonIndices.get(curMonthNum) || 1.0;

    const stockDemandForecast: any[] = [];
    const reorderRecommendations: any[] = [];

    for (const prod of productRows) {
      if (prod.status !== 'ACTIVE') continue;
      if (scope.brandId && prod.brandId !== scope.brandId) continue;
      const inv = skuStock.get(prod.id) || { availableQty: 0, wac: Number(prod.purchasePrice || 0) };
      const unitCost = inv.wac > 0 ? inv.wac : Number(prod.purchasePrice || 0);
      const trailing90 = out90Map.get(prod.id) || 0;
      const baseDailyDemand = trailing90 / 90;
      const avgDailyDemand = round2(baseDailyDemand * currentSeasonFactor);

      const forecast30d = Math.ceil(avgDailyDemand * 30);
      const forecast60d = Math.ceil(avgDailyDemand * 60);
      const forecast90d = Math.ceil(avgDailyDemand * 90);
      const openPoQty = openPoQtyByProduct.get(prod.id) || 0;
      const netPosition = round2(inv.availableQty + openPoQty);

      const daysOfCover = avgDailyDemand > 0 ? round2(inv.availableQty / avgDailyDemand) : inv.availableQty > 0 ? 999 : 0;
      const projectedStockoutDate =
        avgDailyDemand > 0 && daysOfCover < 365
          ? addDaysIso(scope.toDate, Math.floor(daysOfCover))
          : null;

      const prefSup = preferredSupplierByProduct.get(prod.id);
      const supLeads = prefSup ? supplierLeadTimes.get(prefSup.supplierId) : null;
      const leadTimeDays =
        supLeads && supLeads.length > 0
          ? Math.max(2, Math.round(supLeads.reduce((s, d) => s + d, 0) / supLeads.length))
          : avgCompanyLeadTimeDays;

      const minFloor = Number(prod.minStockQty || 0);
      const maxCap = Number(prod.maxStockQty || 0);
      const safetyStock = Math.max(Math.round(minFloor * 0.5), Math.ceil(avgDailyDemand * leadTimeDays * 0.5));
      const reorderPoint = Math.max(minFloor, Math.ceil(avgDailyDemand * leadTimeDays + safetyStock));

      const targetCoverQty = Math.max(reorderPoint + Math.ceil(avgDailyDemand * 30), Math.ceil(avgDailyDemand * 45 + safetyStock));
      let suggestedOrderQty = Math.max(0, Math.ceil(targetCoverQty - netPosition));
      if (maxCap > 0 && netPosition + suggestedOrderQty > maxCap) {
        suggestedOrderQty = Math.max(0, Math.floor(maxCap - netPosition));
      }

      let urgency: 'CRITICAL_OUT_OF_STOCK' | 'REORDER_NOW' | 'APPROACHING_REORDER' | 'OVERSTOCKED' | 'ADEQUATE' = 'ADEQUATE';
      if (inv.availableQty <= 0 && (avgDailyDemand > 0 || minFloor > 0)) {
        urgency = 'CRITICAL_OUT_OF_STOCK';
      } else if (netPosition <= reorderPoint) {
        urgency = 'REORDER_NOW';
      } else if (avgDailyDemand > 0 && daysOfCover <= leadTimeDays + 14) {
        urgency = 'APPROACHING_REORDER';
      } else if (maxCap > 0 && inv.availableQty > maxCap) {
        urgency = 'OVERSTOCKED';
      }

      stockDemandForecast.push({
        productId: prod.id,
        sku: prod.sku,
        name: prod.name,
        brandName: prod.brandId ? brandMap.get(prod.brandId)?.name ?? '—' : '—',
        availableQty: inv.availableQty,
        openPoQty,
        trailing90dOut: trailing90,
        avgDailyDemand,
        forecast30d,
        forecast60d,
        forecast90d,
        daysOfCover,
        projectedStockoutDate,
      });

      reorderRecommendations.push({
        productId: prod.id,
        sku: prod.sku,
        name: prod.name,
        brandName: prod.brandId ? brandMap.get(prod.brandId)?.name ?? '—' : '—',
        availableQty: inv.availableQty,
        openPoQty,
        safetyStock,
        reorderPoint,
        leadTimeDays,
        avgDailyDemand,
        daysOfCover,
        urgency,
        suggestedOrderQty: urgency === 'OVERSTOCKED' ? 0 : suggestedOrderQty,
        unitCost: scope.canViewCompanyFinancials ? round2(unitCost) : null,
        estimatedOrderCost: scope.canViewCompanyFinancials
          ? round2((urgency === 'OVERSTOCKED' ? 0 : suggestedOrderQty) * unitCost)
          : null,
        preferredSupplier: prefSup?.supplierName ?? 'Open Vendor',
      });
    }

    stockDemandForecast.sort((a, b) => b.forecast30d - a.forecast30d);
    const urgencyOrder: Record<string, number> = {
      CRITICAL_OUT_OF_STOCK: 1,
      REORDER_NOW: 2,
      APPROACHING_REORDER: 3,
      ADEQUATE: 4,
      OVERSTOCKED: 5,
    };
    reorderRecommendations.sort(
      (a, b) => urgencyOrder[a.urgency] - urgencyOrder[b.urgency] || a.daysOfCover - b.daysOfCover
    );

    // 3. Purchase Budget Forecast (Monthly procurement projection)
    const histPoByMonth = new Map<string, number>(monthBuckets.map((m) => [m, 0]));
    for (const po of purchaseRows) {
      if (po.status === 'REJECTED' || po.status === 'CANCELLED') continue;
      if (scope.branchId && po.branchId !== scope.branchId) continue;
      const m = po.orderDate.slice(0, 7);
      if (histPoByMonth.has(m)) {
        histPoByMonth.set(m, round2((histPoByMonth.get(m) || 0) + Number(po.netTotal || 0)));
      }
    }
    const immediateReorderBudget = round2(
      reorderRecommendations.reduce((s, r) => s + (r.estimatedOrderCost || 0), 0)
    );
    const monthlyDemandCostBaseline = round2(
      stockDemandForecast.reduce((s, d) => {
        const prod = productMap.get(d.productId);
        const wac = skuStock.get(d.productId)?.wac || Number(prod?.purchasePrice || 0);
        return s + d.forecast30d * wac;
      }, 0)
    );

    const openPoPipelineValue = round2(
      purchaseRows
        .filter((p: any) => openPoIds.has(p.id))
        .reduce((s: number, p: any) => s + Number(p.netTotal || 0), 0)
    );

    const purchaseForecast = primaryModel.projections.map((proj, idx) => {
      const demandScaled = round2(monthlyDemandCostBaseline * proj.seasonalIndex);
      const grossBudget = idx === 0 ? Math.max(demandScaled, immediateReorderBudget) : demandScaled;
      const openPoOffset = idx === 0 ? openPoPipelineValue : 0;
      const netProcurementNeed = round2(Math.max(0, grossBudget - openPoOffset));
      return {
        periodMonth: proj.periodMonth,
        label: proj.label,
        isForecast: true as const,
        recordType: 'FORECAST' as const,
        seasonalIndex: proj.seasonalIndex,
        projectedDemandCost: scope.canViewCompanyFinancials ? demandScaled : null,
        openPoOffset: scope.canViewCompanyFinancials ? openPoOffset : null,
        recommendedPurchaseBudget: scope.canViewCompanyFinancials ? netProcurementNeed : null,
      };
    });

    return {
      scope: {
        ...scope,
        horizonMonths,
        lookbackMonths,
        financialRedacted: !scope.canViewCompanyFinancials,
      },
      summary: {
        primaryNextMonthForecast: primaryModel.projections[0]?.forecastAmount ?? 0,
        primaryHorizonTotal: round2(
          primaryModel.projections.reduce((s, p) => s + p.forecastAmount, 0)
        ),
        secondaryNextMonthForecast: secondaryModel.projections[0]?.forecastAmount ?? 0,
        secondaryHorizonTotal: round2(
          secondaryModel.projections.reduce((s, p) => s + p.forecastAmount, 0)
        ),
        primaryTrendSlope: primaryModel.monthlyTrendSlope,
        secondaryTrendSlope: secondaryModel.monthlyTrendSlope,
        criticalReorderCount: reorderRecommendations.filter(
          (r) => r.urgency === 'CRITICAL_OUT_OF_STOCK' || r.urgency === 'REORDER_NOW'
        ).length,
        immediateReorderBudget: scope.canViewCompanyFinancials ? immediateReorderBudget : null,
        avgSupplierLeadTimeDays: avgCompanyLeadTimeDays,
      },
      salesForecastTimeline,
      seasonalAnalysis: {
        monthlyIndices: seasonalProfile,
        tradeSchemeSeasons: Array.from(seasonTagsMap.values()),
      },
      stockDemandForecast,
      purchaseForecast,
      reorderRecommendations,
      methodology: {
        salesForecast:
          'Weighted 3-month deseasonalized moving average + damped OLS trend slope × Calendar Seasonal Index with 90% confidence intervals.',
        stockDemand:
          'Trailing 90-day outbound unit velocity (SALE_OUT + PRODUCTION_ISSUE) adjusted by active calendar seasonal index.',
        purchaseForecast:
          'Projected 30/60/90-day SKU demand valued at WAC/Purchase Price less incoming open Purchase Orders.',
        reorderRule:
          'Reorder Point = (Avg Daily Demand × Supplier Lead Time) + Safety Stock (floored by SKU minStockQty).',
      },
    };
  });
}
