import { and, asc, eq, sql } from 'drizzle-orm';
import {
  customers,
  distributorInventoryBalances,
  distributorStockMovements,
  products,
  secondaryLedgerEntries,
} from '../../db/schema.ts';
import { round2, round4 } from '../../lib/pk-validators.ts';
import { HttpError } from './tenant-guard.ts';

/**
 * Records stock into a Distributor's OWN inventory ledger.
 * Strictly isolated from Company inventory_balances and Company GL.
 */
export async function recordDistributorStockIn(
  tx: any,
  params: {
    companyId: string;
    distributorId: string;
    productId: string;
    batchNumber: string;
    expiryDate?: string | null;
    qtyBaseUnits: number;
    unitCostBase: number;
    movementType: string;
    bucket?: 'AVAILABLE' | 'DAMAGED';
    referenceType: string;
    referenceId: string;
    notes?: string;
    createdBy?: string | null;
  }
) {
  if (params.qtyBaseUnits <= 0) {
    throw new HttpError(400, 'Distributor stock-in quantity must be positive.');
  }

  const bucket = params.bucket || 'AVAILABLE';
  const [existingBal] = await tx
    .select()
    .from(distributorInventoryBalances)
    .where(
      and(
        eq(distributorInventoryBalances.companyId, params.companyId),
        eq(distributorInventoryBalances.distributorId, params.distributorId),
        eq(distributorInventoryBalances.productId, params.productId),
        eq(distributorInventoryBalances.batchNumber, params.batchNumber)
      )
    )
    .for('update');

  let balanceAfter = params.qtyBaseUnits;
  if (!existingBal) {
    await tx.insert(distributorInventoryBalances).values({
      companyId: params.companyId,
      distributorId: params.distributorId,
      productId: params.productId,
      batchNumber: params.batchNumber,
      expiryDate: params.expiryDate ?? null,
      availableQty: bucket === 'AVAILABLE' ? params.qtyBaseUnits.toFixed(3) : '0.000',
      damagedQty: bucket === 'DAMAGED' ? params.qtyBaseUnits.toFixed(3) : '0.000',
      weightedAvgCost: round4(params.unitCostBase).toFixed(4),
      updatedAt: new Date(),
    });
  } else {
    const prevAvail = Number(existingBal.availableQty);
    const prevDmg = Number(existingBal.damagedQty);
    const prevCost = Number(existingBal.weightedAvgCost);

    const newAvail = bucket === 'AVAILABLE' ? prevAvail + params.qtyBaseUnits : prevAvail;
    const newDmg = bucket === 'DAMAGED' ? prevDmg + params.qtyBaseUnits : prevDmg;
    const newAvgCost =
      bucket === 'AVAILABLE' && newAvail > 0
        ? (prevAvail * prevCost + params.qtyBaseUnits * params.unitCostBase) / newAvail
        : prevCost;

    balanceAfter = bucket === 'AVAILABLE' ? newAvail : newDmg;

    await tx
      .update(distributorInventoryBalances)
      .set({
        availableQty: newAvail.toFixed(3),
        damagedQty: newDmg.toFixed(3),
        weightedAvgCost: round4(newAvgCost).toFixed(4),
        expiryDate: existingBal.expiryDate ?? params.expiryDate ?? null,
        updatedAt: new Date(),
      })
      .where(eq(distributorInventoryBalances.id, existingBal.id));
  }

  await tx.insert(distributorStockMovements).values({
    companyId: params.companyId,
    distributorId: params.distributorId,
    productId: params.productId,
    batchNumber: params.batchNumber,
    movementType: params.movementType,
    qtyDelta: params.qtyBaseUnits.toFixed(3),
    balanceAfter: balanceAfter.toFixed(3),
    referenceType: params.referenceType,
    referenceId: params.referenceId,
    notes: params.notes ?? null,
    createdBy: params.createdBy ?? null,
  });
}

/**
 * Deducts stock ONLY from a Distributor's OWN inventory using FEFO.
 * Blocks expired batches and blocks negative distributor stock.
 */
export async function deductDistributorStockFEFO(
  tx: any,
  params: {
    companyId: string;
    distributorId: string;
    productId: string;
    requiredBaseQty: number;
    movementType: string;
    referenceType: string;
    referenceId: string;
    notes?: string;
    createdBy?: string | null;
  }
): Promise<{
  totalCogs: number;
  allocations: { batchNumber: string; qtyDeducted: number; costPrice: number }[];
}> {
  if (params.requiredBaseQty <= 0) {
    throw new HttpError(400, 'Deduction quantity must be positive.');
  }

  const [prod] = await tx
    .select({ sku: products.sku, name: products.name })
    .from(products)
    .where(and(eq(products.companyId, params.companyId), eq(products.id, params.productId)));

  const todayStr = new Date().toISOString().slice(0, 10);
  const batches = await tx
    .select()
    .from(distributorInventoryBalances)
    .where(
      and(
        eq(distributorInventoryBalances.companyId, params.companyId),
        eq(distributorInventoryBalances.distributorId, params.distributorId),
        eq(distributorInventoryBalances.productId, params.productId),
        sql`${distributorInventoryBalances.availableQty} > 0`
      )
    )
    .orderBy(asc(distributorInventoryBalances.expiryDate))
    .for('update');

  const validBatches = batches.filter((b: any) => !b.expiryDate || b.expiryDate >= todayStr);
  const totalAvailable = validBatches.reduce((s: number, b: any) => s + Number(b.availableQty), 0);

  if (totalAvailable + 0.0001 < params.requiredBaseQty) {
    throw new HttpError(
      400,
      `Insufficient distributor-owned stock for ${prod?.sku || 'Product'} (${prod?.name || ''}): Required ${params.requiredBaseQty}, Available ${totalAvailable.toFixed(3)}. Receive primary stock first.`
    );
  }

  let remaining = params.requiredBaseQty;
  let totalCogs = 0;
  const allocations: { batchNumber: string; qtyDeducted: number; costPrice: number }[] = [];

  for (const b of validBatches) {
    if (remaining <= 0.0001) break;
    const avail = Number(b.availableQty);
    const deduct = Math.min(avail, remaining);
    const newAvail = Math.max(0, avail - deduct);
    const cost = Number(b.weightedAvgCost || 0);

    await tx
      .update(distributorInventoryBalances)
      .set({
        availableQty: newAvail.toFixed(3),
        updatedAt: new Date(),
      })
      .where(eq(distributorInventoryBalances.id, b.id));

    await tx.insert(distributorStockMovements).values({
      companyId: params.companyId,
      distributorId: params.distributorId,
      productId: params.productId,
      batchNumber: b.batchNumber,
      movementType: params.movementType,
      qtyDelta: (-deduct).toFixed(3),
      balanceAfter: newAvail.toFixed(3),
      referenceType: params.referenceType,
      referenceId: params.referenceId,
      notes: params.notes ?? null,
      createdBy: params.createdBy ?? null,
    });

    totalCogs = round2(totalCogs + deduct * cost);
    allocations.push({
      batchNumber: b.batchNumber,
      qtyDeducted: deduct,
      costPrice: cost,
    });
    remaining = Number((remaining - deduct).toFixed(3));
  }

  return { totalCogs, allocations };
}

/**
 * Maintains the separate Retailer Secondary Ledger (Distributor -> Retailer receivables).
 * Never alters customers.currentBalance (Company Direct AR) or Company General Ledger.
 */
export async function appendRetailerSecondaryLedger(
  tx: any,
  params: {
    companyId: string;
    distributorId: string;
    customerId: string;
    entryDate: string;
    entryType: 'INVOICE' | 'RECEIPT' | 'RETURN_CREDIT';
    referenceType: string;
    referenceId: string;
    referenceNumber: string;
    debit: number;
    credit: number;
    narration: string;
    createdBy?: string | null;
  }
): Promise<number> {
  const [cust] = await tx
    .select()
    .from(customers)
    .where(and(eq(customers.id, params.customerId), eq(customers.companyId, params.companyId)))
    .for('update');

  if (!cust) throw new HttpError(404, 'Customer/Retailer not found in active company.');
  if (cust.distributorId && cust.distributorId !== params.distributorId) {
    throw new HttpError(400, `Retailer '${cust.shopName}' is assigned to a different distributor.`);
  }

  const prevBal = Number(cust.secondaryBalance || 0);
  const newBal = round2(prevBal + params.debit - params.credit);

  await tx
    .update(customers)
    .set({
      secondaryBalance: newBal.toFixed(2),
      updatedAt: new Date(),
    })
    .where(eq(customers.id, cust.id));

  await tx.insert(secondaryLedgerEntries).values({
    companyId: params.companyId,
    distributorId: params.distributorId,
    customerId: cust.id,
    entryDate: params.entryDate,
    entryType: params.entryType,
    referenceType: params.referenceType,
    referenceId: params.referenceId,
    referenceNumber: params.referenceNumber,
    debit: round2(params.debit).toFixed(2),
    credit: round2(params.credit).toFixed(2),
    balanceAfter: newBal.toFixed(2),
    narration: params.narration,
    createdBy: params.createdBy ?? null,
  });

  return newBal;
}
