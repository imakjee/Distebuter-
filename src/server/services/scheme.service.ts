import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm';
import {
  accounts,
  customers,
  distributors,
  products,
  schemeApplications,
  tradeSchemes,
  type QuantitySlabRule,
} from '../../db/schema.ts';
import { round2 } from '../../lib/pk-validators.ts';
import { HttpError } from './tenant-guard.ts';

export interface SchemeEvaluationLineInput {
  lineIndex: number;
  productId: string;
  baseQty: number;
  lineGrossBeforeDiscount: number; // qty * unitPrice
  manualDiscount?: number;
  gstRate: number;
}

export interface EvaluatedSchemeApplicationDraft {
  lineIndex: number;
  schemeId: string;
  schemeCode: string;
  schemeName: string;
  productId: string;
  freeProductId: string | null;
  distributorId: string | null;
  customerId: string | null;
  territoryId: string | null;
  paidBaseQty: number;
  freeBaseQty: number;
  discountAmount: number;
  estimatedFreeGoodsCost: number;
  totalEstimatedExpense: number;
  expenseAccountId: string | null;
  qtyConsumed: number;
}

export interface EvaluatedSchemeLineResult {
  lineIndex: number;
  schemeDiscountAmount: number;
  freeBaseQty: number;
  freeProductId: string | null;
  appliedSchemeId: string | null;
  appliedSchemeCode: string | null;
  appliedSchemes: {
    schemeId: string;
    schemeCode: string;
    schemeName: string;
    discountAmount: number;
    freeBaseQty: number;
    freeProductId: string | null;
  }[];
}

export interface SchemeEvaluationSummaryItem {
  schemeId: string;
  schemeCode: string;
  schemeName: string;
  discountAmount: number;
  freeQty: number;
}

export interface SchemeEvaluationResult {
  lineResults: EvaluatedSchemeLineResult[];
  applications: EvaluatedSchemeApplicationDraft[];
  summary: SchemeEvaluationSummaryItem[];
  totalSchemeDiscount: number;
  totalFreeQty: number;
  totalEstimatedFreeGoodsCost: number;
}

export async function getSchemeExpenseAccount(tx: any, companyId: string, preferredAccountId?: string | null) {
  if (preferredAccountId) {
    const [preferred] = await tx
      .select()
      .from(accounts)
      .where(and(eq(accounts.id, preferredAccountId), eq(accounts.companyId, companyId)))
      .limit(1);
    if (preferred && preferred.accountType === 'EXPENSE' && preferred.isPostable) {
      return preferred;
    }
  }

  const [code6030] = await tx
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), eq(accounts.accountCode, '6030')))
    .limit(1);
  if (code6030) return code6030;

  const [anyExpense] = await tx
    .select()
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), eq(accounts.accountType, 'EXPENSE'), eq(accounts.isPostable, true)))
    .limit(1);

  if (!anyExpense) {
    throw new HttpError(400, 'Chart of Accounts missing EXPENSE account for Trade Scheme posting.');
  }
  return anyExpense;
}

function doesSchemeMatchParty(
  scheme: any,
  party: {
    distributorId: string | null;
    customerId: string | null;
    customerCategory: string | null;
    territoryId: string | null;
  }
): boolean {
  if (scheme.partyScope === 'DISTRIBUTOR') {
    if (!party.distributorId) return false;
    if (scheme.distributorId && scheme.distributorId !== party.distributorId) return false;
    return true;
  }
  if (scheme.partyScope === 'RETAILER') {
    if (!party.customerId) return false;
    if (scheme.customerId && scheme.customerId !== party.customerId) return false;
    if (scheme.customerCategory && party.customerCategory !== scheme.customerCategory) return false;
    return true;
  }
  if (scheme.partyScope === 'TERRITORY') {
    if (!party.territoryId) return false;
    if (scheme.territoryId && scheme.territoryId !== party.territoryId) return false;
    return true;
  }
  // partyScope === 'ALL'
  if (scheme.distributorId && scheme.distributorId !== party.distributorId) return false;
  if (scheme.customerId && scheme.customerId !== party.customerId) return false;
  if (scheme.territoryId && scheme.territoryId !== party.territoryId) return false;
  if (scheme.customerCategory && party.customerCategory !== scheme.customerCategory) return false;
  return true;
}

function doesSchemeMatchProduct(scheme: any, prod: any): boolean {
  if (scheme.targetScope === 'PRODUCT') {
    return scheme.productId === prod.id;
  }
  if (scheme.targetScope === 'BRAND') {
    return Boolean(prod.brandId) && scheme.brandId === prod.brandId;
  }
  if (scheme.targetScope === 'CATEGORY') {
    return Boolean(prod.categoryId) && scheme.categoryId === prod.categoryId;
  }
  return true; // ALL
}

function computeRawBenefit(
  scheme: any,
  line: SchemeEvaluationLineInput,
  remainingNet: number
): { discount: number; freeQty: number; freeProductId: string | null } {
  let discount = 0;
  let freeQty = 0;
  const freeProductId = scheme.freeProductId || line.productId;

  if (scheme.schemeType === 'BUY_X_GET_Y') {
    const buyQty = Number(scheme.buyQty || 0);
    const perBundleFree = Number(scheme.freeQty || 0);
    if (buyQty > 0 && perBundleFree > 0 && line.baseQty >= buyQty) {
      const bundles = Math.floor(line.baseQty / buyQty);
      freeQty = Number((bundles * perBundleFree).toFixed(3));
    }
  } else if (scheme.schemeType === 'QUANTITY_DISCOUNT') {
    const slabs = Array.isArray(scheme.quantitySlabs) ? (scheme.quantitySlabs as QuantitySlabRule[]) : [];
    const sorted = [...slabs].sort((a, b) => Number(b.minQty) - Number(a.minQty));
    const matched = sorted.find(
      (s) => line.baseQty >= Number(s.minQty) && (s.maxQty == null || line.baseQty <= Number(s.maxQty))
    );
    if (matched) {
      if (Number(matched.discountPercent || 0) > 0) {
        discount = round2(discount + (remainingNet * Number(matched.discountPercent)) / 100);
      }
      if (Number(matched.discountFixed || 0) > 0) {
        discount = round2(discount + Number(matched.discountFixed));
      }
      if (Number(matched.freeQty || 0) > 0) {
        freeQty = Number(Number(matched.freeQty).toFixed(3));
      }
    }
  } else if (scheme.schemeType === 'PERCENTAGE_DISCOUNT') {
    discount = round2((remainingNet * Number(scheme.discountPercent || 0)) / 100);
  } else if (scheme.schemeType === 'FIXED_DISCOUNT') {
    discount = round2(Number(scheme.discountFixed || 0));
  }

  discount = round2(Math.min(remainingNet, Math.max(0, discount)));
  freeQty = Math.max(0, Number(freeQty.toFixed(3)));
  return { discount, freeQty, freeProductId: freeQty > 0 ? freeProductId : null };
}

export async function evaluateAndCalculateSchemes(
  tx: any,
  params: {
    companyId: string;
    branchId: string;
    orderDate: string;
    distributorId?: string | null;
    customerId?: string | null;
    lines: SchemeEvaluationLineInput[];
    requestedSchemeIds?: string[];
    applyAutoSchemes?: boolean;
    reserve?: boolean;
  }
): Promise<SchemeEvaluationResult> {
  const lineResults: EvaluatedSchemeLineResult[] = params.lines.map((l) => ({
    lineIndex: l.lineIndex,
    schemeDiscountAmount: 0,
    freeBaseQty: 0,
    freeProductId: null,
    appliedSchemeId: null,
    appliedSchemeCode: null,
    appliedSchemes: [],
  }));

  const requestedIds = Array.from(new Set((params.requestedSchemeIds || []).filter(Boolean)));
  const applyAuto = params.applyAutoSchemes !== false;

  if (!applyAuto && requestedIds.length === 0) {
    return {
      lineResults,
      applications: [],
      summary: [],
      totalSchemeDiscount: 0,
      totalFreeQty: 0,
      totalEstimatedFreeGoodsCost: 0,
    };
  }

  // Load party metadata (territory & customer category)
  let territoryId: string | null = null;
  let customerCategory: string | null = null;
  if (params.customerId) {
    const [cust] = await tx
      .select()
      .from(customers)
      .where(and(eq(customers.id, params.customerId), eq(customers.companyId, params.companyId)))
      .limit(1);
    if (cust) {
      territoryId = cust.territoryId ?? null;
      customerCategory = cust.customerCategory ?? null;
    }
  }
  if (!territoryId && params.distributorId) {
    const [dist] = await tx
      .select()
      .from(distributors)
      .where(and(eq(distributors.id, params.distributorId), eq(distributors.companyId, params.companyId)))
      .limit(1);
    if (dist) {
      territoryId = dist.territoryId ?? null;
    }
  }

  const partyInfo = {
    distributorId: params.distributorId ?? null,
    customerId: params.customerId ?? null,
    customerCategory,
    territoryId,
  };

  // Load products involved
  const prodIds = Array.from(new Set(params.lines.map((l) => l.productId)));
  const prodRows = prodIds.length
    ? await tx
        .select()
        .from(products)
        .where(and(eq(products.companyId, params.companyId), inArray(products.id, prodIds)))
    : [];
  const prodMap = new Map<string, any>(prodRows.map((p: any) => [p.id, p]));

  // Load candidate schemes (lock rows when reserving!)
  const schemeQuery = tx
    .select()
    .from(tradeSchemes)
    .where(
      requestedIds.length > 0
        ? and(eq(tradeSchemes.companyId, params.companyId), inArray(tradeSchemes.id, requestedIds))
        : and(
            eq(tradeSchemes.companyId, params.companyId),
            eq(tradeSchemes.status, 'APPROVED'),
            lte(tradeSchemes.startDate, params.orderDate),
            gte(tradeSchemes.endDate, params.orderDate)
          )
    )
    .orderBy(asc(tradeSchemes.priority), asc(tradeSchemes.createdAt));

  const candidateSchemes = params.reserve ? await schemeQuery.for('update') : await schemeQuery;

  // Validate explicit requested schemes & enforce anti-stacking
  if (requestedIds.length > 0) {
    const foundMap = new Map<string, any>(candidateSchemes.map((s: any) => [s.id, s]));
    for (const reqId of requestedIds) {
      const s = foundMap.get(reqId);
      if (!s) {
        throw new HttpError(404, `Requested trade scheme (${reqId}) not found in active company.`);
      }
      if (s.status !== 'APPROVED') {
        throw new HttpError(400, `Trade scheme '${s.schemeCode}' is not approved (status: ${s.status}).`);
      }
      if (params.orderDate < s.startDate || params.orderDate > s.endDate) {
        throw new HttpError(400, `Trade scheme '${s.schemeCode}' is outside its active campaign dates (${s.startDate} to ${s.endDate}).`);
      }
      if (s.branchId && s.branchId !== params.branchId) {
        throw new HttpError(400, `Trade scheme '${s.schemeCode}' is restricted to a different branch.`);
      }
      if (!doesSchemeMatchParty(s, partyInfo)) {
        throw new HttpError(400, `Order party/territory is not eligible for trade scheme '${s.schemeCode}'.`);
      }
    }

    if (candidateSchemes.length > 1) {
      const nonStackable = candidateSchemes.find((s: any) => !s.stackable);
      if (nonStackable) {
        throw new HttpError(
          400,
          `Unauthorized scheme stacking blocked: '${nonStackable.schemeCode}' (${nonStackable.name}) cannot be stacked with other schemes.`
        );
      }
      const seenGroups = new Map<string, string>();
      for (const s of candidateSchemes) {
        const grp = String(s.exclusivityGroup || 'DEFAULT').trim().toUpperCase();
        if (seenGroups.has(grp)) {
          throw new HttpError(
            400,
            `Unauthorized scheme stacking blocked: '${s.schemeCode}' conflicts with '${seenGroups.get(grp)}' in exclusivity group '${grp}'.`
          );
        }
        seenGroups.set(grp, s.schemeCode);
      }
    }
  }

  // Filter branch & party eligibility for auto mode
  const eligibleSchemes = candidateSchemes.filter(
    (s: any) => (!s.branchId || s.branchId === params.branchId) && doesSchemeMatchParty(s, partyInfo)
  );

  // Load any cross-product free gift purchase prices
  const freeProdIds: string[] = Array.from(
    new Set<string>(
      eligibleSchemes
        .map((s: any) => s.freeProductId)
        .filter((id: any): id is string => typeof id === 'string' && id.length > 0)
    )
  );
  if (freeProdIds.length > 0) {
    const extraProds = await tx
      .select()
      .from(products)
      .where(and(eq(products.companyId, params.companyId), inArray(products.id, freeProdIds)));
    for (const p of extraProds) {
      if (!prodMap.has(p.id)) prodMap.set(p.id, p);
    }
  }

  const orderGrossSubtotal = round2(params.lines.reduce((s, l) => s + l.lineGrossBeforeDiscount, 0));

  // Track running order-level usage across lines
  const schemeOrderFreeQtyUsed = new Map<string, number>();
  const schemeRemainingQty = new Map<string, number | null>();
  const schemeRemainingBudget = new Map<string, number | null>();
  for (const s of eligibleSchemes) {
    schemeRemainingQty.set(
      s.id,
      s.maxSchemeQty != null ? Math.max(0, Number((Number(s.maxSchemeQty) - Number(s.usedSchemeQty || 0)).toFixed(3))) : null
    );
    schemeRemainingBudget.set(
      s.id,
      s.budgetAmount != null ? Math.max(0, round2(Number(s.budgetAmount) - Number(s.utilizedBudget || 0))) : null
    );
  }

  // Track active exclusivity groups / non-stackable state across the order to avoid illegal combinations
  const orderNonStackablePicked = { schemeId: null as string | null };
  const orderUsedGroups = new Map<string, string>(); // group -> schemeId

  const applications: EvaluatedSchemeApplicationDraft[] = [];
  const summaryMap = new Map<string, SchemeEvaluationSummaryItem>();
  const schemeDeltaUsage = new Map<string, { qtyDelta: number; budgetDelta: number }>();

  for (let i = 0; i < params.lines.length; i++) {
    const line = params.lines[i];
    const prod = prodMap.get(line.productId);
    if (!prod) continue;

    let remainingNet = round2(Math.max(0, line.lineGrossBeforeDiscount - (line.manualDiscount || 0)));

    // Candidate schemes for this specific line
    const matchingForLine = eligibleSchemes.filter((s: any) => {
      if (!doesSchemeMatchProduct(s, prod)) return false;
      if (line.baseQty < Number(s.minQtyBase || 1)) return false;
      if (orderGrossSubtotal < Number(s.minOrderAmount || 0)) return false;
      return true;
    });

    // Rank candidates by priority ASC, then highest total estimated PKR value DESC
    const scored = matchingForLine
      .map((s: any) => {
        const raw = computeRawBenefit(s, line, remainingNet);
        const freeProd = raw.freeProductId ? prodMap.get(raw.freeProductId) : null;
        const estFreeUnitCost = freeProd ? Number(freeProd.purchasePrice || 0) : 0;
        const estValue = round2(raw.discount + raw.freeQty * estFreeUnitCost);
        return { scheme: s, raw, estFreeUnitCost, estValue };
      })
      .filter((x: any) => x.raw.discount > 0 || x.raw.freeQty > 0)
      .sort((a: any, b: any) => a.scheme.priority - b.scheme.priority || b.estValue - a.estValue);

    const lineAppliedSchemes: any[] = [];
    const lineUsedGroups = new Set<string>();
    let lineHasNonStackable = false;

    for (const candidate of scored) {
      const s = candidate.scheme;
      const grp = String(s.exclusivityGroup || 'DEFAULT').trim().toUpperCase();

      // Anti-stacking checks
      if (lineHasNonStackable) break;
      if (!s.stackable && lineAppliedSchemes.length > 0) continue;
      if (orderNonStackablePicked.schemeId && orderNonStackablePicked.schemeId !== s.id) continue;
      if (lineUsedGroups.has(grp)) continue;
      if (orderUsedGroups.has(grp) && orderUsedGroups.get(grp) !== s.id) continue;

      const raw = computeRawBenefit(s, line, remainingNet);
      let discount = raw.discount;
      let freeQty = raw.freeQty;
      const freeProductId = raw.freeProductId;
      const freeProd = freeProductId ? prodMap.get(freeProductId) : null;
      const estFreeUnitCost = freeProd ? Number(freeProd.purchasePrice || 0) : 0;

      // Apply per-order free qty cap
      if (freeQty > 0 && s.maxFreeQtyPerOrder != null) {
        const usedOrder = schemeOrderFreeQtyUsed.get(s.id) || 0;
        const capLeft = Math.max(0, Number((Number(s.maxFreeQtyPerOrder) - usedOrder).toFixed(3)));
        freeQty = Math.min(freeQty, capLeft);
      }

      // Apply campaign-wide maxSchemeQty cap
      const remCampaignQty = schemeRemainingQty.get(s.id);
      if (remCampaignQty !== null && remCampaignQty !== undefined) {
        if (remCampaignQty <= 0) {
          if (requestedIds.includes(s.id)) {
            throw new HttpError(400, `Trade scheme '${s.schemeCode}' maximum campaign quantity (${s.maxSchemeQty}) has been exhausted.`);
          }
          continue;
        }
        if (freeQty > 0) {
          freeQty = Math.min(freeQty, remCampaignQty);
        } else if (discount > 0 && line.baseQty > remCampaignQty) {
          // Prorate discount proportionally when remaining campaign qty is smaller than line paid qty
          const ratio = remCampaignQty / line.baseQty;
          discount = round2(discount * ratio);
        }
      }

      // Apply campaign budget cap
      let estFreeCost = round2(freeQty * estFreeUnitCost);
      let totalEstCost = round2(discount + estFreeCost);
      const remBudget = schemeRemainingBudget.get(s.id);
      if (remBudget !== null && remBudget !== undefined) {
        if (remBudget <= 0.009) {
          if (requestedIds.includes(s.id)) {
            throw new HttpError(400, `Trade scheme '${s.schemeCode}' budget (Rs. ${s.budgetAmount}) is exhausted.`);
          }
          continue;
        }
        if (totalEstCost > remBudget) {
          // Clamp discount first, then freeQty if needed
          if (discount >= remBudget) {
            discount = round2(remBudget);
            freeQty = 0;
            estFreeCost = 0;
          } else {
            const availForFree = round2(remBudget - discount);
            if (estFreeUnitCost > 0 && freeQty > 0) {
              freeQty = Math.floor(availForFree / estFreeUnitCost);
              estFreeCost = round2(freeQty * estFreeUnitCost);
            } else {
              freeQty = 0;
              estFreeCost = 0;
            }
          }
          totalEstCost = round2(discount + estFreeCost);
        }
      }

      if (discount <= 0 && freeQty <= 0) {
        if (requestedIds.includes(s.id)) {
          throw new HttpError(400, `Trade scheme '${s.schemeCode}' cannot be applied within remaining budget or quantity limits.`);
        }
        continue;
      }

      const qtyConsumed = freeQty > 0 ? freeQty : Math.min(line.baseQty, remCampaignQty ?? line.baseQty);

      // Commit usage in memory
      remainingNet = round2(Math.max(0, remainingNet - discount));
      if (freeQty > 0) {
        schemeOrderFreeQtyUsed.set(s.id, Number(((schemeOrderFreeQtyUsed.get(s.id) || 0) + freeQty).toFixed(3)));
      }
      if (remCampaignQty !== null && remCampaignQty !== undefined) {
        schemeRemainingQty.set(s.id, Math.max(0, Number((remCampaignQty - qtyConsumed).toFixed(3))));
      }
      if (remBudget !== null && remBudget !== undefined) {
        schemeRemainingBudget.set(s.id, Math.max(0, round2(remBudget - totalEstCost)));
      }

      const delta = schemeDeltaUsage.get(s.id) || { qtyDelta: 0, budgetDelta: 0 };
      delta.qtyDelta = Number((delta.qtyDelta + qtyConsumed).toFixed(3));
      delta.budgetDelta = round2(delta.budgetDelta + totalEstCost);
      schemeDeltaUsage.set(s.id, delta);

      lineAppliedSchemes.push({
        schemeId: s.id,
        schemeCode: s.schemeCode,
        schemeName: s.name,
        discountAmount: discount,
        freeBaseQty: freeQty,
        freeProductId: freeQty > 0 ? freeProductId : null,
      });

      applications.push({
        lineIndex: line.lineIndex,
        schemeId: s.id,
        schemeCode: s.schemeCode,
        schemeName: s.name,
        productId: line.productId,
        freeProductId: freeQty > 0 ? freeProductId : null,
        distributorId: params.distributorId ?? null,
        customerId: params.customerId ?? null,
        territoryId,
        paidBaseQty: line.baseQty,
        freeBaseQty: freeQty,
        discountAmount: discount,
        estimatedFreeGoodsCost: estFreeCost,
        totalEstimatedExpense: totalEstCost,
        expenseAccountId: s.expenseAccountId ?? null,
        qtyConsumed,
      });

      const sumItem = summaryMap.get(s.id) || {
        schemeId: s.id,
        schemeCode: s.schemeCode,
        schemeName: s.name,
        discountAmount: 0,
        freeQty: 0,
      };
      sumItem.discountAmount = round2(sumItem.discountAmount + discount);
      sumItem.freeQty = Number((sumItem.freeQty + freeQty).toFixed(3));
      summaryMap.set(s.id, sumItem);

      lineResults[i].schemeDiscountAmount = round2(lineResults[i].schemeDiscountAmount + discount);
      lineResults[i].freeBaseQty = Number((lineResults[i].freeBaseQty + freeQty).toFixed(3));
      if (!lineResults[i].freeProductId && freeQty > 0) {
        lineResults[i].freeProductId = freeProductId;
      }
      if (!lineResults[i].appliedSchemeId) {
        lineResults[i].appliedSchemeId = s.id;
        lineResults[i].appliedSchemeCode = s.schemeCode;
      }

      lineUsedGroups.add(grp);
      orderUsedGroups.set(grp, s.id);
      if (!s.stackable) {
        lineHasNonStackable = true;
        if (lineAppliedSchemes.length === 1 && params.lines.length === 1) {
          orderNonStackablePicked.schemeId = s.id;
        }
      }
    }

    lineResults[i].appliedSchemes = lineAppliedSchemes;
  }

  // If explicit schemes were requested and none applied to any item, notify caller cleanly
  if (requestedIds.length > 0 && applications.length === 0) {
    throw new HttpError(
      400,
      'None of the order items satisfy eligibility rules (product scope, minimum quantity, or minimum order amount) for the selected trade scheme(s).'
    );
  }

  // Persist scheme utilization reservation if requested
  if (params.reserve && schemeDeltaUsage.size > 0) {
    const schemeRowMap = new Map<string, any>(candidateSchemes.map((s: any) => [s.id, s]));
    for (const [schemeId, delta] of schemeDeltaUsage.entries()) {
      const s = schemeRowMap.get(schemeId);
      if (!s) continue;
      const newUsedQty = Number((Number(s.usedSchemeQty || 0) + delta.qtyDelta).toFixed(3));
      const newUtilizedBudget = round2(Number(s.utilizedBudget || 0) + delta.budgetDelta);
      await tx
        .update(tradeSchemes)
        .set({
          usedSchemeQty: newUsedQty.toFixed(3),
          utilizedBudget: newUtilizedBudget.toFixed(2),
          updatedAt: new Date(),
        })
        .where(eq(tradeSchemes.id, schemeId));
    }
  }

  const summary = Array.from(summaryMap.values());
  const totalSchemeDiscount = round2(summary.reduce((acc, s) => acc + s.discountAmount, 0));
  const totalFreeQty = Number(summary.reduce((acc, s) => acc + s.freeQty, 0).toFixed(3));
  const totalEstimatedFreeGoodsCost = round2(applications.reduce((acc, a) => acc + a.estimatedFreeGoodsCost, 0));

  return {
    lineResults,
    applications,
    summary,
    totalSchemeDiscount,
    totalFreeQty,
    totalEstimatedFreeGoodsCost,
  };
}

export async function releaseSchemeReservationsOnReject(tx: any, companyId: string, salesOrderId: string) {
  const apps = await tx
    .select()
    .from(schemeApplications)
    .where(
      and(
        eq(schemeApplications.companyId, companyId),
        eq(schemeApplications.salesOrderId, salesOrderId),
        eq(schemeApplications.status, 'RESERVED')
      )
    )
    .for('update');

  if (apps.length === 0) return;

  const grouped = new Map<string, { qtyDelta: number; budgetDelta: number }>();
  for (const app of apps) {
    const cur = grouped.get(app.schemeId) || { qtyDelta: 0, budgetDelta: 0 };
    const q = Number(app.freeBaseQty) > 0 ? Number(app.freeBaseQty) : Number(app.paidBaseQty);
    cur.qtyDelta = Number((cur.qtyDelta + q).toFixed(3));
    cur.budgetDelta = round2(cur.budgetDelta + Number(app.totalExpenseValue));
    grouped.set(app.schemeId, cur);
  }

  for (const [schemeId, delta] of grouped.entries()) {
    const [scheme] = await tx
      .select()
      .from(tradeSchemes)
      .where(and(eq(tradeSchemes.id, schemeId), eq(tradeSchemes.companyId, companyId)))
      .for('update');
    if (!scheme) continue;

    const restoredQty = Math.max(0, Number((Number(scheme.usedSchemeQty || 0) - delta.qtyDelta).toFixed(3)));
    const restoredBudget = Math.max(0, round2(Number(scheme.utilizedBudget || 0) - delta.budgetDelta));
    await tx
      .update(tradeSchemes)
      .set({
        usedSchemeQty: restoredQty.toFixed(3),
        utilizedBudget: restoredBudget.toFixed(2),
        updatedAt: new Date(),
      })
      .where(eq(tradeSchemes.id, scheme.id));
  }

  await tx
    .update(schemeApplications)
    .set({ status: 'CANCELLED' })
    .where(and(eq(schemeApplications.companyId, companyId), eq(schemeApplications.salesOrderId, salesOrderId)));
}
