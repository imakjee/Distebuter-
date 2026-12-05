import { count, eq } from 'drizzle-orm';
import { db } from './index.ts';
import {
  accounts,
  auditLogs,
  branches,
  companies,
  customers,
  deliveryChallans,
  distributors,
  employees,
  financialYears,
  goodsReceiptItems,
  goodsReceipts,
  inventoryBalances,
  journalEntries,
  journalEntryLines,
  notifications,
  organizations,
  permissions,
  productBrands,
  productCategories,
  productUnits,
  products,
  purchaseItems,
  purchases,
  receipts,
  regions,
  rolePermissions,
  roles,
  routes,
  salesInvoiceItems,
  salesInvoices,
  salesOrderItems,
  salesOrders,
  salesmen,
  stockBatches,
  stockMovements,
  suppliers,
  taxRecords,
  territories,
  unitConversions,
  userRoles,
  users,
  warehouses,
} from './schema.ts';
import { ERP_ACTIONS, ERP_MODULES } from '../lib/pk-validators.ts';

const SYSTEM_ROLES = [
  { code: 'SUPER_ADMIN', name: 'Super Admin', hierarchyLevel: 1 },
  { code: 'GROUP_ADMIN', name: 'Group Admin', hierarchyLevel: 2 },
  { code: 'COMPANY_ADMIN', name: 'Company Admin', hierarchyLevel: 3 },
  { code: 'GENERAL_MANAGER', name: 'General Manager', hierarchyLevel: 4 },
  { code: 'REGIONAL_MANAGER', name: 'Regional Manager', hierarchyLevel: 5 },
  { code: 'BRANCH_MANAGER', name: 'Branch Manager', hierarchyLevel: 6 },
  { code: 'WAREHOUSE_MANAGER', name: 'Warehouse Manager', hierarchyLevel: 7 },
  { code: 'PURCHASE_MANAGER', name: 'Purchase Manager', hierarchyLevel: 7 },
  { code: 'SALES_MANAGER', name: 'Sales Manager', hierarchyLevel: 7 },
  { code: 'ACCOUNTANT', name: 'Accountant', hierarchyLevel: 7 },
  { code: 'SALESMAN', name: 'Salesman', hierarchyLevel: 9 },
  { code: 'DISTRIBUTOR', name: 'Distributor', hierarchyLevel: 10 },
  { code: 'CUSTOMER', name: 'Customer', hierarchyLevel: 11 },
];

let permissionsSynced = false;

export async function syncModulePermissions() {
  if (permissionsSynced) return;
  try {
    await db.transaction(async (tx) => {
      const existingPerms = await tx.select().from(permissions);
      const existingKeySet = new Set(existingPerms.map((p) => `${p.moduleKey}:${p.actionKey}`));
      const missingPerms = ERP_MODULES.flatMap((moduleKey) =>
        ERP_ACTIONS.filter((actionKey) => !existingKeySet.has(`${moduleKey}:${actionKey}`)).map((actionKey) => ({
          moduleKey,
          actionKey,
          description: `${actionKey} access for ${moduleKey}`,
        }))
      );

      if (missingPerms.length === 0) return;

      const inserted = await tx.insert(permissions).values(missingPerms).onConflictDoNothing().returning();
      if (inserted.length === 0) return;

      const allRoles = await tx.select().from(roles);
      const roleMap = new Map(allRoles.map((r) => [r.code, r]));
      const adminRoleCodes = ['SUPER_ADMIN', 'GROUP_ADMIN', 'COMPANY_ADMIN'];
      const rpToInsert: { roleId: string; permissionId: string }[] = [];

      for (const rCode of adminRoleCodes) {
        const r = roleMap.get(rCode);
        if (r) {
          for (const p of inserted) {
            rpToInsert.push({ roleId: r.id, permissionId: p.id });
          }
        }
      }

      const extraRules: Record<string, Record<string, string[]>> = {
        GENERAL_MANAGER: {
          van_sales: ['view', 'approve', 'reject', 'export', 'print'],
          claims: ['view', 'approve', 'reject', 'export', 'print'],
          recovery: ['view', 'edit', 'approve', 'reject', 'export', 'print'],
          commissions: ['view', 'approve', 'reject', 'export', 'print'],
          logistics: ['view', 'approve', 'reject', 'export', 'print'],
          stock_count: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          manufacturing: ['view', 'approve', 'reject', 'export', 'print'],
          barcode: ['view', 'export', 'print'],
          bi_analytics: ['view', 'export', 'print'],
        },
        REGIONAL_MANAGER: {
          van_sales: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          claims: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          recovery: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          commissions: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          logistics: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          stock_count: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          manufacturing: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          barcode: ['view', 'create', 'edit', 'export', 'print'],
          bi_analytics: ['view', 'export', 'print'],
        },
        BRANCH_MANAGER: {
          van_sales: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          claims: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          recovery: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          commissions: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          logistics: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          stock_count: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          manufacturing: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          barcode: ['view', 'create', 'edit', 'export', 'print'],
          bi_analytics: ['view', 'export', 'print'],
        },
        WAREHOUSE_MANAGER: {
          van_sales: ['view', 'create', 'edit', 'approve', 'export'],
          claims: ['view', 'edit', 'export'],
          logistics: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
          stock_count: ['view', 'create', 'edit', 'export', 'print'],
          manufacturing: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
          barcode: ['view', 'create', 'edit', 'delete', 'export', 'print'],
          bi_analytics: ['view', 'export'],
        },
        PURCHASE_MANAGER: {
          recovery: ['view', 'export'],
          logistics: ['view', 'create', 'export'],
          stock_count: ['view', 'export', 'print'],
          manufacturing: ['view', 'create', 'edit', 'export'],
          barcode: ['view', 'create', 'edit', 'export', 'print'],
          bi_analytics: ['view', 'export'],
        },
        SALES_MANAGER: {
          van_sales: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          claims: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          recovery: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          commissions: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          logistics: ['view', 'create', 'edit', 'approve', 'export', 'print'],
          stock_count: ['view', 'export', 'print'],
          manufacturing: ['view', 'export', 'print'],
          barcode: ['view', 'export', 'print'],
          bi_analytics: ['view', 'export', 'print'],
        },
        ACCOUNTANT: {
          van_sales: ['view', 'export', 'print'],
          claims: ['view', 'edit', 'approve', 'export', 'print'],
          recovery: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
          commissions: ['view', 'create', 'edit', 'approve', 'export', 'print'],
          logistics: ['view', 'export', 'print'],
          stock_count: ['view', 'approve', 'reject', 'export', 'print'],
          manufacturing: ['view', 'export', 'print'],
          barcode: ['view', 'export'],
          bi_analytics: ['view', 'export', 'print'],
        },
        SALESMAN: {
          van_sales: ['view', 'create'],
          claims: ['view', 'create'],
          recovery: ['view', 'create'],
          commissions: ['view', 'print'],
          bi_analytics: ['view'],
        },
        DISTRIBUTOR: {
          claims: ['view', 'create'],
          recovery: ['view'],
          logistics: ['view', 'print'],
          bi_analytics: ['view'],
        },
        CUSTOMER: {
          claims: ['view', 'create'],
          recovery: ['view'],
          logistics: ['view'],
        },
      };

      for (const [rCode, modMap] of Object.entries(extraRules)) {
        const r = roleMap.get(rCode);
        if (!r) continue;
        for (const p of inserted) {
          if (modMap[p.moduleKey]?.includes(p.actionKey)) {
            rpToInsert.push({ roleId: r.id, permissionId: p.id });
          }
        }
      }

      if (rpToInsert.length > 0) {
        await tx.insert(rolePermissions).values(rpToInsert).onConflictDoNothing();
      }
    });
    permissionsSynced = true;
  } catch (err) {
    console.error('Permission sync warning:', err);
  }
}

export async function ensureSeedData(seedUserId: string, seedUserEmail: string) {
  const existingOrgs = await db.select({ total: count() }).from(organizations);
  if (Number(existingOrgs[0]?.total ?? 0) > 0) {
    await syncModulePermissions();
    return;
  }

  await db.transaction(async (tx) => {
    const doubleCheck = await tx.select({ total: count() }).from(organizations);
    if (Number(doubleCheck[0]?.total ?? 0) > 0) return;

    // 1. Organization
    const [org] = await tx
      .insert(organizations)
      .values({
        name: 'Indus National Holdings (Pvt.) Ltd.',
        code: 'INDUS-GRP',
        baseCurrency: 'PKR',
        fiscalYearStartMonth: 7,
        timezone: 'Asia/Karachi',
      })
      .returning();

    // 2. Two Independent Companies for Multi-Tenant Verification
    const [compA] = await tx
      .insert(companies)
      .values({
        organizationId: org.id,
        name: 'Crescent FMCG Distribution',
        legalName: 'Crescent FMCG Distribution (Pvt.) Ltd.',
        code: 'CRESCENT-FMCG',
        industryType: 'FMCG',
        ntn: '4120987-3',
        strn: '3277876120411',
        fbrPosId: 'FBR-POS-88412',
        costingMethod: 'WEIGHTED_AVG',
        defaultGstRate: '18.00',
        phone: '+924235761900',
        email: 'operations@crescentfmcg.pk',
        headOfficeAddress: 'Plot 44-B, Gulberg III Industrial Area, Lahore',
      })
      .returning();

    const [compB] = await tx
      .insert(companies)
      .values({
        organizationId: org.id,
        name: 'Al-Shifa Pharma Logistics',
        legalName: 'Al-Shifa Pharma Logistics (Pvt.) Ltd.',
        code: 'ALSHIFA-PHARMA',
        industryType: 'Pharmaceuticals',
        ntn: '7821445-1',
        strn: '3277991045122',
        fbrPosId: 'FBR-POS-99201',
        costingMethod: 'FIFO',
        defaultGstRate: '18.00',
        phone: '+924235890122',
        email: 'compliance@alshifapharma.pk',
        headOfficeAddress: '28-C Sundar Industrial Estate, Raiwind Road, Lahore',
      })
      .returning();

    // 3. Roles & Permissions
    const insertedRoles = await tx.insert(roles).values(SYSTEM_ROLES).returning();
    const roleMap = new Map(insertedRoles.map((r) => [r.code, r]));

    const permRows = ERP_MODULES.flatMap((moduleKey) =>
      ERP_ACTIONS.map((actionKey) => ({
        moduleKey,
        actionKey,
        description: `${actionKey} access for ${moduleKey}`,
      }))
    );
    const insertedPerms = await tx.insert(permissions).values(permRows).returning();

    // Assign full permissions to SUPER_ADMIN, GROUP_ADMIN, COMPANY_ADMIN
    const adminRoleCodes = ['SUPER_ADMIN', 'GROUP_ADMIN', 'COMPANY_ADMIN'];
    const rpValues: { roleId: string; permissionId: string }[] = [];

    for (const rCode of adminRoleCodes) {
      const r = roleMap.get(rCode);
      if (r) {
        for (const p of insertedPerms) {
          rpValues.push({ roleId: r.id, permissionId: p.id });
        }
      }
    }

    // Scoped role permission assignments
    const roleModuleRules: Record<string, Record<string, string[]>> = {
      GENERAL_MANAGER: {
        dashboard: ['view', 'export'],
        companies: ['view'],
        branches: ['view'],
        products: ['view', 'edit', 'export'],
        inventory: ['view', 'approve', 'export'],
        warehouses: ['view'],
        logistics: ['view', 'approve', 'reject', 'export', 'print'],
        manufacturing: ['view', 'approve', 'reject', 'export', 'print'],
        barcode: ['view', 'export', 'print'],
        purchases: ['view', 'approve', 'reject', 'export'],
        sales: ['view', 'approve', 'reject', 'export'],
        sales_channels: ['view', 'approve', 'reject', 'export'],
        schemes: ['view', 'approve', 'reject', 'export'],
        distributors: ['view', 'edit', 'export'],
        customers: ['view', 'edit', 'export'],
        salesmen: ['view', 'edit'],
        van_sales: ['view', 'approve', 'reject', 'export', 'print'],
        returns: ['view', 'approve', 'reject'],
        claims: ['view', 'approve', 'reject', 'export', 'print'],
        recovery: ['view', 'edit', 'approve', 'reject', 'export', 'print'],
        accounting: ['view', 'export'],
        hr: ['view', 'approve'],
        reports: ['view', 'export', 'print'],
        bi_analytics: ['view', 'export', 'print'],
        approvals: ['view', 'approve', 'reject'],
        notifications: ['view'],
      },
      REGIONAL_MANAGER: {
        dashboard: ['view', 'export'],
        branches: ['view'],
        products: ['view', 'export'],
        inventory: ['view', 'approve', 'export'],
        warehouses: ['view'],
        logistics: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        manufacturing: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        barcode: ['view', 'create', 'edit', 'export', 'print'],
        purchases: ['view', 'approve', 'reject', 'export'],
        sales: ['view', 'create', 'approve', 'reject', 'export', 'print'],
        sales_channels: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        schemes: ['view', 'create', 'edit', 'approve', 'reject', 'export'],
        distributors: ['view', 'create', 'edit', 'export'],
        customers: ['view', 'create', 'edit', 'export'],
        salesmen: ['view', 'edit'],
        routes: ['view', 'create', 'edit'],
        van_sales: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        returns: ['view', 'approve', 'reject'],
        claims: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        recovery: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        reports: ['view', 'export', 'print'],
        bi_analytics: ['view', 'export', 'print'],
        approvals: ['view', 'approve', 'reject'],
        notifications: ['view'],
      },
      BRANCH_MANAGER: {
        dashboard: ['view', 'export'],
        branches: ['view'],
        products: ['view'],
        inventory: ['view', 'create', 'edit', 'approve', 'export'],
        warehouses: ['view', 'create', 'edit'],
        logistics: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        manufacturing: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        barcode: ['view', 'create', 'edit', 'export', 'print'],
        purchases: ['view', 'create', 'approve'],
        sales: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        sales_channels: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        schemes: ['view', 'create', 'edit', 'export'],
        distributors: ['view', 'create', 'edit'],
        customers: ['view', 'create', 'edit'],
        salesmen: ['view', 'create', 'edit'],
        routes: ['view', 'create', 'edit'],
        van_sales: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        returns: ['view', 'create', 'approve', 'reject'],
        claims: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        recovery: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        accounting: ['view', 'create'],
        hr: ['view', 'create'],
        reports: ['view', 'export', 'print'],
        bi_analytics: ['view', 'export', 'print'],
        approvals: ['view', 'approve', 'reject'],
        notifications: ['view'],
      },
      WAREHOUSE_MANAGER: {
        dashboard: ['view'],
        products: ['view'],
        inventory: ['view', 'create', 'edit', 'approve', 'export'],
        warehouses: ['view', 'create', 'edit'],
        logistics: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
        manufacturing: ['view', 'create', 'edit', 'delete', 'approve', 'reject', 'export', 'print'],
        barcode: ['view', 'create', 'edit', 'delete', 'export', 'print'],
        purchases: ['view', 'create'],
        sales: ['view'],
        sales_channels: ['view', 'create'],
        van_sales: ['view', 'create', 'edit', 'approve', 'export'],
        returns: ['view', 'create', 'edit'],
        claims: ['view', 'edit', 'export'],
        reports: ['view', 'export', 'print'],
        bi_analytics: ['view', 'export'],
        notifications: ['view'],
      },
      PURCHASE_MANAGER: {
        dashboard: ['view'],
        products: ['view', 'create', 'edit'],
        inventory: ['view'],
        warehouses: ['view'],
        logistics: ['view', 'create', 'export'],
        manufacturing: ['view', 'create', 'edit', 'export'],
        barcode: ['view', 'create', 'edit', 'export', 'print'],
        purchases: ['view', 'create', 'edit', 'approve', 'reject', 'export'],
        returns: ['view', 'create'],
        recovery: ['view', 'export'],
        accounting: ['view'],
        reports: ['view', 'export', 'print'],
        bi_analytics: ['view', 'export'],
        approvals: ['view', 'approve', 'reject'],
        notifications: ['view'],
      },
      SALES_MANAGER: {
        dashboard: ['view', 'export'],
        products: ['view', 'edit'],
        inventory: ['view'],
        warehouses: ['view'],
        logistics: ['view', 'create', 'edit', 'approve', 'export', 'print'],
        manufacturing: ['view', 'export', 'print'],
        barcode: ['view', 'export', 'print'],
        sales: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        sales_channels: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        schemes: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        distributors: ['view', 'create', 'edit', 'export'],
        customers: ['view', 'create', 'edit', 'export'],
        salesmen: ['view', 'create', 'edit'],
        routes: ['view', 'create', 'edit'],
        van_sales: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        returns: ['view', 'approve', 'reject'],
        claims: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        recovery: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        accounting: ['view'],
        reports: ['view', 'export', 'print'],
        bi_analytics: ['view', 'export', 'print'],
        approvals: ['view', 'approve', 'reject'],
        notifications: ['view'],
      },
      ACCOUNTANT: {
        dashboard: ['view', 'export'],
        products: ['view'],
        inventory: ['view'],
        logistics: ['view', 'export', 'print'],
        manufacturing: ['view', 'export', 'print'],
        barcode: ['view', 'export'],
        purchases: ['view', 'export'],
        sales: ['view', 'export', 'print'],
        sales_channels: ['view', 'export', 'print'],
        schemes: ['view', 'export'],
        distributors: ['view', 'export'],
        customers: ['view', 'export'],
        returns: ['view', 'export'],
        claims: ['view', 'edit', 'approve', 'export', 'print'],
        recovery: ['view', 'create', 'edit', 'approve', 'reject', 'export', 'print'],
        accounting: ['view', 'create', 'edit', 'approve', 'export', 'print'],
        hr: ['view', 'create', 'edit'],
        reports: ['view', 'export', 'print'],
        bi_analytics: ['view', 'export', 'print'],
        audit_logs: ['view'],
        notifications: ['view'],
      },
      SALESMAN: {
        dashboard: ['view'],
        products: ['view'],
        inventory: ['view'],
        warehouses: ['view'], // Retained: TradeOperationsView Sales Order screen loads branch warehouse dropdown
        sales: ['view', 'create'],
        sales_channels: ['view', 'create'],
        schemes: ['view'],
        customers: ['view', 'create'],
        salesmen: ['view'],
        routes: ['view'],
        van_sales: ['view', 'create'],
        returns: ['view', 'create'],
        claims: ['view', 'create'],
        recovery: ['view', 'create'],
        bi_analytics: ['view'],
        notifications: ['view'],
      },
      DISTRIBUTOR: {
        dashboard: ['view'],
        products: ['view'],
        inventory: ['view'],
        logistics: ['view', 'print'],
        distributors: ['view'],
        sales: ['view', 'create', 'print'],
        sales_channels: ['view', 'create', 'approve', 'reject', 'export', 'print'],
        schemes: ['view'],
        returns: ['view', 'create'],
        claims: ['view', 'create'],
        recovery: ['view'],
        bi_analytics: ['view'],
        notifications: ['view'],
      },
      CUSTOMER: {
        dashboard: ['view'],
        products: ['view'],
        logistics: ['view'],
        sales: ['view', 'create', 'print'],
        sales_channels: ['view', 'create'],
        schemes: ['view'],
        returns: ['view', 'create'],
        claims: ['view', 'create'],
        recovery: ['view'],
        notifications: ['view'],
      },
    };

    for (const [rCode, modMap] of Object.entries(roleModuleRules)) {
      const r = roleMap.get(rCode);
      if (!r) continue;
      for (const p of insertedPerms) {
        if (modMap[p.moduleKey]?.includes(p.actionKey)) {
          rpValues.push({ roleId: r.id, permissionId: p.id });
        }
      }
    }

    if (rpValues.length > 0) {
      await tx.insert(rolePermissions).values(rpValues);
    }

    // 4. Regions, Branches, Warehouses
    const [regPunjab] = await tx
      .insert(regions)
      .values({ companyId: compA.id, name: 'Central Punjab', code: 'PB-CTR', province: 'Punjab' })
      .returning();
    const [regSindh] = await tx
      .insert(regions)
      .values({ companyId: compA.id, name: 'South Sindh', code: 'SD-STH', province: 'Sindh' })
      .returning();
    const [regIsb] = await tx
      .insert(regions)
      .values({ companyId: compA.id, name: 'North Capital', code: 'ICT-NTH', province: 'Islamabad Capital Territory' })
      .returning();

    const [regPharma] = await tx
      .insert(regions)
      .values({ companyId: compB.id, name: 'Punjab Pharma Zone', code: 'PB-PHM', province: 'Punjab' })
      .returning();

    const [brLhe] = await tx
      .insert(branches)
      .values({
        companyId: compA.id,
        regionId: regPunjab.id,
        name: 'Lahore Head Office',
        code: 'LHE-HO',
        branchType: 'HEAD_OFFICE',
        province: 'Punjab',
        city: 'Lahore',
        district: 'Lahore',
        tehsil: 'Gulberg',
        address: 'Plot 44-B Gulberg III, Lahore',
        phone: '+924235761901',
      })
      .returning();

    const [brKhi] = await tx
      .insert(branches)
      .values({
        companyId: compA.id,
        regionId: regSindh.id,
        name: 'Karachi Regional Office',
        code: 'KHI-RO',
        branchType: 'REGIONAL_OFFICE',
        province: 'Sindh',
        city: 'Karachi',
        district: 'Karachi South',
        tehsil: 'Saddar',
        address: 'SITE Industrial Area, Plot C-12, Karachi',
        phone: '+922132568800',
      })
      .returning();

    const [brIsb] = await tx
      .insert(branches)
      .values({
        companyId: compA.id,
        regionId: regIsb.id,
        name: 'Islamabad Distribution Branch',
        code: 'ISB-BR',
        branchType: 'BRANCH',
        province: 'Islamabad Capital Territory',
        city: 'Islamabad',
        district: 'Islamabad',
        tehsil: 'I-9 Industrial',
        address: 'Sector I-9/3 Industrial Plot 18, Islamabad',
        phone: '+92514432100',
      })
      .returning();

    const [brPharma] = await tx
      .insert(branches)
      .values({
        companyId: compB.id,
        regionId: regPharma.id,
        name: 'Lahore Pharma Central',
        code: 'PH-LHE',
        branchType: 'HEAD_OFFICE',
        province: 'Punjab',
        city: 'Lahore',
        district: 'Lahore',
        tehsil: 'Raiwind',
        address: '28-C Sundar Industrial Estate, Lahore',
        phone: '+924235890122',
      })
      .returning();

    const [whLhe] = await tx
      .insert(warehouses)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        name: 'Lahore Central Warehouse',
        code: 'WH-LHE-01',
        warehouseType: 'MAIN',
        address: 'Kot Lakhpat Industrial Estate, Lahore',
      })
      .returning();

    const [whKhi] = await tx
      .insert(warehouses)
      .values({
        companyId: compA.id,
        branchId: brKhi.id,
        name: 'Karachi Port Warehouse',
        code: 'WH-KHI-01',
        warehouseType: 'MAIN',
        address: 'Hawksbay Logistics Park, Karachi',
      })
      .returning();

    await tx.insert(warehouses).values({
      companyId: compA.id,
      branchId: brLhe.id,
      name: 'Lahore Quarantine & Returns WH',
      code: 'WH-LHE-QRN',
      warehouseType: 'QUARANTINE',
      address: 'Kot Lakhpat Block C, Lahore',
    });

    const [whPharma] = await tx
      .insert(warehouses)
      .values({
        companyId: compB.id,
        branchId: brPharma.id,
        name: 'Al-Shifa Cold Chain Hub',
        code: 'WH-PH-CC1',
        warehouseType: 'COLD_CHAIN',
        address: 'Sundar Cold Storage Bay 4, Lahore',
      })
      .returning();

    // Assign Super Admin user role for the signed-in user
    const superAdminRole = roleMap.get('SUPER_ADMIN')!;
    await tx.insert(userRoles).values({
      userId: seedUserId,
      roleId: superAdminRole.id,
      companyId: compA.id,
      branchId: brLhe.id,
      isDefault: true,
    });

    // 5. Financial Years & Chart of Accounts for Company A & B
    const seedCompanyFinance = async (companyId: string) => {
      const [fy] = await tx
        .insert(financialYears)
        .values({
          companyId,
          label: 'FY 2026-27',
          startDate: '2026-07-01',
          endDate: '2027-06-30',
        })
        .returning();

      const coaRows = [
        { companyId, accountCode: '1010', accountName: 'Cash in Hand (PKR)', accountType: 'ASSET', subType: 'CASH', openingBalance: '850000.00' },
        { companyId, accountCode: '1020', accountName: 'Meezan Bank Business Current', accountType: 'ASSET', subType: 'BANK', openingBalance: '4200000.00' },
        { companyId, accountCode: '1100', accountName: 'Accounts Receivable (Trade)', accountType: 'ASSET', subType: 'AR', openingBalance: '0.00' },
        { companyId, accountCode: '1200', accountName: 'Inventory Asset', accountType: 'ASSET', subType: 'INVENTORY', openingBalance: '0.00' },
        { companyId, accountCode: '2010', accountName: 'Accounts Payable (Suppliers)', accountType: 'LIABILITY', subType: 'AP', openingBalance: '0.00' },
        { companyId, accountCode: '2100', accountName: 'Output GST Payable (FBR)', accountType: 'LIABILITY', subType: 'TAX_PAYABLE', openingBalance: '0.00' },
        { companyId, accountCode: '3010', accountName: 'Shareholders Equity & Retained Earnings', accountType: 'EQUITY', subType: 'GENERAL', openingBalance: '5050000.00' },
        { companyId, accountCode: '4010', accountName: 'Distribution Sales Revenue', accountType: 'INCOME', subType: 'SALES', openingBalance: '0.00' },
        { companyId, accountCode: '4020', accountName: 'Sales Returns & Trade Discounts', accountType: 'INCOME', subType: 'GENERAL', openingBalance: '0.00' },
        { companyId, accountCode: '5010', accountName: 'Cost of Goods Sold (COGS)', accountType: 'EXPENSE', subType: 'COGS', openingBalance: '0.00' },
        { companyId, accountCode: '6010', accountName: 'Fleet, Freight & Warehouse Expenses', accountType: 'EXPENSE', subType: 'GENERAL', openingBalance: '0.00' },
        { companyId, accountCode: '6020', accountName: 'Salaries, Incentives & Payroll', accountType: 'EXPENSE', subType: 'PAYROLL', openingBalance: '0.00' },
        { companyId, accountCode: '6030', accountName: 'Trade Schemes & Promotional Expense', accountType: 'EXPENSE', subType: 'GENERAL', openingBalance: '0.00' },
      ];
      const insertedCoa = await tx.insert(accounts).values(coaRows).returning();
      return { fy, coaMap: new Map(insertedCoa.map((a) => [a.accountCode, a])) };
    };

    const finA = await seedCompanyFinance(compA.id);
    const finB = await seedCompanyFinance(compB.id);

    // 6. Units, Categories, Brands & Products (Company A)
    const [uPcs, uBox, uCtn] = await tx
      .insert(productUnits)
      .values([
        { companyId: compA.id, name: 'Piece', shortCode: 'PCS', isBaseUnit: true },
        { companyId: compA.id, name: 'Box', shortCode: 'BOX', isBaseUnit: false },
        { companyId: compA.id, name: 'Carton', shortCode: 'CTN', isBaseUnit: false },
      ])
      .returning();

    const [catTea, catBev, catPersonal] = await tx
      .insert(productCategories)
      .values([
        { companyId: compA.id, name: 'Tea & Dairy', code: 'CAT-TEA' },
        { companyId: compA.id, name: 'Beverages & Juices', code: 'CAT-BEV' },
        { companyId: compA.id, name: 'Personal Care', code: 'CAT-PC' },
      ])
      .returning();

    const [brTapal, brNestle, brGuard] = await tx
      .insert(productBrands)
      .values([
        { companyId: compA.id, name: 'Tapal Classic', code: 'BRD-TPL' },
        { companyId: compA.id, name: 'Indus Pure', code: 'BRD-IND' },
        { companyId: compA.id, name: 'Safa Care', code: 'BRD-SFA' },
      ])
      .returning();

    const [prod1, prod2, prod3] = await tx
      .insert(products)
      .values([
        {
          companyId: compA.id,
          categoryId: catTea.id,
          brandId: brTapal.id,
          baseUnitId: uPcs.id,
          sku: 'TPL-DN-450',
          barcode: '8961001204501',
          name: 'Danedar Leaf Tea 450g Pouch',
          urduName: 'دانیدار پتی 450 گرام',
          variantName: '450g Family Pack',
          purchasePrice: '610.0000',
          tradePrice: '675.0000',
          distributorPrice: '650.0000',
          wholesalePrice: '690.0000',
          retailPrice: '740.0000',
          mrp: '760.0000',
          minSellingPrice: '640.0000',
          gstRate: '18.00',
          minStockQty: '120.000',
          maxStockQty: '4000.000',
          createdBy: seedUserId,
        },
        {
          companyId: compA.id,
          categoryId: catBev.id,
          brandId: brNestle.id,
          baseUnitId: uPcs.id,
          sku: 'IND-MNG-1L',
          barcode: '8961002301004',
          name: 'Mango Nectar Tetra 1000ml',
          urduName: 'مینگو نیکٹر 1 لیٹر',
          variantName: '1L Brick',
          purchasePrice: '185.0000',
          tradePrice: '215.0000',
          distributorPrice: '205.0000',
          wholesalePrice: '220.0000',
          retailPrice: '245.0000',
          mrp: '260.0000',
          minSellingPrice: '200.0000',
          gstRate: '18.00',
          minStockQty: '300.000',
          maxStockQty: '6000.000',
          createdBy: seedUserId,
        },
        {
          companyId: compA.id,
          categoryId: catPersonal.id,
          brandId: brGuard.id,
          baseUnitId: uPcs.id,
          sku: 'SFA-SOAP-115',
          barcode: '8961004501159',
          name: 'Herbal Antibacterial Soap 115g',
          urduName: 'ہربل صابن 115 گرام',
          variantName: 'Neem Fresh',
          purchasePrice: '82.0000',
          tradePrice: '98.0000',
          distributorPrice: '92.0000',
          wholesalePrice: '102.0000',
          retailPrice: '115.0000',
          mrp: '120.0000',
          minSellingPrice: '90.0000',
          gstRate: '18.00',
          minStockQty: '250.000',
          maxStockQty: '8000.000',
          createdBy: seedUserId,
        },
      ])
      .returning();

    // Unit conversions: 1 Box = 12 PCS, 1 Carton = 144 PCS (for Tea/Soap); 1 Carton = 12 PCS (for 1L Juice)
    await tx.insert(unitConversions).values([
      { companyId: compA.id, productId: prod1.id, fromUnitId: uBox.id, toUnitId: uPcs.id, conversionFactor: '12.000000' },
      { companyId: compA.id, productId: prod1.id, fromUnitId: uCtn.id, toUnitId: uPcs.id, conversionFactor: '144.000000' },
      { companyId: compA.id, productId: prod2.id, fromUnitId: uCtn.id, toUnitId: uPcs.id, conversionFactor: '12.000000' },
      { companyId: compA.id, productId: prod3.id, fromUnitId: uBox.id, toUnitId: uPcs.id, conversionFactor: '24.000000' },
      { companyId: compA.id, productId: prod3.id, fromUnitId: uCtn.id, toUnitId: uPcs.id, conversionFactor: '288.000000' },
    ]);

    // Company B Product (to demonstrate Company B isolation!)
    const [uPcsB] = await tx
      .insert(productUnits)
      .values([{ companyId: compB.id, name: 'Pack', shortCode: 'PCK', isBaseUnit: true }])
      .returning();
    const [catRx] = await tx
      .insert(productCategories)
      .values([{ companyId: compB.id, name: 'Antibiotics & Syrup', code: 'CAT-RX' }])
      .returning();
    const [brAlShifa] = await tx
      .insert(productBrands)
      .values([{ companyId: compB.id, name: 'Al-Shifa Rx', code: 'BRD-RX' }])
      .returning();
    const [prodB1] = await tx
      .insert(products)
      .values({
        companyId: compB.id,
        categoryId: catRx.id,
        brandId: brAlShifa.id,
        baseUnitId: uPcsB.id,
        sku: 'RX-AMX-500',
        barcode: '8964008812001',
        name: 'Amoxicillin 500mg Capsules (20s)',
        urduName: 'اموکسیسلین 500 ملی گرام',
        purchasePrice: '310.0000',
        tradePrice: '360.0000',
        distributorPrice: '345.0000',
        wholesalePrice: '375.0000',
        retailPrice: '415.0000',
        mrp: '420.0000',
        minSellingPrice: '340.0000',
        gstRate: '0.00',
        minStockQty: '100.000',
        maxStockQty: '3000.000',
        createdBy: seedUserId,
      })
      .returning();

    // 7. Suppliers, Territories, Distributors, Customers, Employees, Salesmen, Routes
    const [sup1, sup2] = await tx
      .insert(suppliers)
      .values([
        {
          companyId: compA.id,
          name: 'Tapal Foods & Tea Mills (Pvt.) Ltd.',
          code: 'SUP-001',
          contactPerson: 'Tariq Mahmood',
          phone: '+923008214400',
          ntn: '1422901-7',
          strn: '1700142290118',
          city: 'Karachi',
          address: 'Korangi Industrial Area Sector 15, Karachi',
          currentBalance: '549000.00',
        },
        {
          companyId: compA.id,
          name: 'Indus Fruit Processing & Packaging',
          code: 'SUP-002',
          contactPerson: 'Bilal Qureshi',
          phone: '+923214559011',
          ntn: '3091844-2',
          city: 'Multan',
          address: 'Industrial Estate Phase II, Multan',
          currentBalance: '0.00',
        },
      ])
      .returning();

    const [supB] = await tx
      .insert(suppliers)
      .values([
        {
          companyId: compB.id,
          name: 'Lahore API Pharmaceuticals',
          code: 'SUP-PH1',
          contactPerson: 'Dr. Kamran Siddiqui',
          phone: '+923004128890',
          ntn: '5510293-4',
          city: 'Lahore',
          address: 'Quaid-e-Azam Industrial Estate, Lahore',
        },
      ])
      .returning();

    const [terLhe, terKhi] = await tx
      .insert(territories)
      .values([
        { companyId: compA.id, regionId: regPunjab.id, branchId: brLhe.id, name: 'Lahore Central & Gulberg', code: 'TER-LHE-01', city: 'Lahore', district: 'Lahore', tehsil: 'Gulberg' },
        { companyId: compA.id, regionId: regSindh.id, branchId: brKhi.id, name: 'Karachi Clifton & Saddar', code: 'TER-KHI-01', city: 'Karachi', district: 'Karachi South', tehsil: 'Saddar' },
      ])
      .returning();

    const [dist1, dist2] = await tx
      .insert(distributors)
      .values([
        {
          companyId: compA.id,
          branchId: brLhe.id,
          territoryId: terLhe.id,
          code: 'DST-LHE-01',
          businessName: 'Al-Fatah Enterprises Lahore',
          ownerName: 'Chaudhry Imran Akram',
          distributorType: 'REGIONAL',
          cnic: '35202-4819201-3',
          ntn: '2819402-1',
          strn: '3277001928411',
          phone: '+923004412908',
          city: 'Lahore',
          address: 'Akbari Mandi Wholesale Market, Lahore',
          creditLimit: '2500000.00',
          currentBalance: '485000.00',
        },
        {
          companyId: compA.id,
          branchId: brKhi.id,
          territoryId: terKhi.id,
          code: 'DST-KHI-01',
          businessName: 'Mehran Trading Syndicate',
          ownerName: 'Sajid Hussain Memon',
          distributorType: 'NATIONAL',
          cnic: '42101-7729104-5',
          ntn: '6192031-8',
          phone: '+923332198440',
          city: 'Karachi',
          address: 'Jodia Bazaar Main Market, Karachi',
          creditLimit: '4000000.00',
          currentBalance: '215000.00',
        },
      ])
      .returning();

    const [cust1, cust2] = await tx
      .insert(customers)
      .values([
        {
          companyId: compA.id,
          branchId: brLhe.id,
          distributorId: dist1.id,
          territoryId: terLhe.id,
          code: 'RET-LHE-101',
          shopName: 'Madina Cash & Carry',
          ownerName: 'Haji Abdul Razzaq',
          phone: '+923214908112',
          customerCategory: 'SUPERMARKET',
          cnic: '35201-8839201-7',
          province: 'Punjab',
          city: 'Lahore',
          district: 'Lahore',
          tehsil: 'Model Town',
          address: 'Link Road Model Town, Lahore',
          creditLimit: '600000.00',
          currentBalance: '142500.00',
          gpsLat: '31.4826000',
          gpsLng: '74.3267000',
        },
        {
          companyId: compA.id,
          branchId: brKhi.id,
          distributorId: dist2.id,
          territoryId: terKhi.id,
          code: 'RET-KHI-204',
          shopName: 'Bismillah General Store',
          ownerName: 'Nadeem Ahmed',
          phone: '+923012994410',
          customerCategory: 'RETAILER',
          province: 'Sindh',
          city: 'Karachi',
          district: 'Karachi South',
          tehsil: 'Saddar',
          address: 'Bohri Bazaar Saddar, Karachi',
          creditLimit: '300000.00',
          currentBalance: '64000.00',
          gpsLat: '24.8556000',
          gpsLng: '67.0268000',
        },
      ])
      .returning();

    const [emp1, emp2] = await tx
      .insert(employees)
      .values([
        {
          companyId: compA.id,
          branchId: brLhe.id,
          empCode: 'EMP-001',
          fullName: 'Usman Farooq',
          cnic: '35202-1928374-1',
          phone: '+923009481201',
          department: 'Field Sales',
          designation: 'Senior Territory Sales Officer',
          joiningDate: '2024-03-01',
          basicSalary: '65000.00',
          allowances: '18000.00',
          bankAccount: 'PK36MEZN0002010104819201',
        },
        {
          companyId: compA.id,
          branchId: brKhi.id,
          empCode: 'EMP-002',
          fullName: 'Zeeshan Ali Khan',
          cnic: '42201-5561290-9',
          phone: '+923343019882',
          department: 'Field Sales',
          designation: 'Sales Executive',
          joiningDate: '2025-01-15',
          basicSalary: '52000.00',
          allowances: '14000.00',
          bankAccount: 'PK12HABB0009120048112203',
        },
      ])
      .returning();

    const [sm1] = await tx
      .insert(salesmen)
      .values([
        {
          companyId: compA.id,
          branchId: brLhe.id,
          employeeId: emp1.id,
          distributorId: dist1.id,
          territoryId: terLhe.id,
          salesmanCode: 'SM-LHE-01',
          dailySalesTarget: '75000.00',
          monthlySalesTarget: '1800000.00',
          monthlyRecoveryTarget: '1500000.00',
          commissionRate: '1.75',
        },
        {
          companyId: compA.id,
          branchId: brKhi.id,
          employeeId: emp2.id,
          distributorId: dist2.id,
          territoryId: terKhi.id,
          salesmanCode: 'SM-KHI-01',
          dailySalesTarget: '60000.00',
          monthlySalesTarget: '1400000.00',
          monthlyRecoveryTarget: '1200000.00',
          commissionRate: '1.50',
        },
      ])
      .returning();

    await tx.insert(routes).values([
      {
        companyId: compA.id,
        salesmanId: sm1.id,
        territoryId: terLhe.id,
        routeName: 'Lahore Gulberg-Model Town Monday Beat',
        visitDay: 'MONDAY',
        customerIds: [cust1.id],
      },
    ]);

    // 8. Stock Batches & Inventory Balances (including 1 expiring soon & 1 low stock!)
    const [b1, b2, b3] = await tx
      .insert(stockBatches)
      .values([
        {
          companyId: compA.id,
          warehouseId: whLhe.id,
          productId: prod1.id,
          batchNumber: 'TPL-2611-A',
          lotNumber: 'LOT-881',
          mfgDate: '2026-10-15',
          expiryDate: '2027-10-15',
          unitCost: '610.0000',
        },
        {
          companyId: compA.id,
          warehouseId: whLhe.id,
          productId: prod2.id,
          batchNumber: 'IND-2606-EXP',
          lotNumber: 'LOT-402',
          mfgDate: '2026-06-20',
          expiryDate: '2026-12-22', // Expiring within 21 days!
          unitCost: '185.0000',
        },
        {
          companyId: compA.id,
          warehouseId: whKhi.id,
          productId: prod3.id,
          batchNumber: 'SFA-2609-K',
          lotNumber: 'LOT-905',
          mfgDate: '2026-09-01',
          expiryDate: '2028-09-01',
          unitCost: '82.0000',
        },
      ])
      .returning();

    const [bPharma] = await tx
      .insert(stockBatches)
      .values([
        {
          companyId: compB.id,
          warehouseId: whPharma.id,
          productId: prodB1.id,
          batchNumber: 'AMX-2610-P1',
          lotNumber: 'PH-102',
          mfgDate: '2026-10-01',
          expiryDate: '2028-10-01',
          unitCost: '310.0000',
        },
      ])
      .returning();

    await tx.insert(inventoryBalances).values([
      {
        companyId: compA.id,
        warehouseId: whLhe.id,
        productId: prod1.id,
        batchId: b1.id,
        availableQty: '1440.000',
        weightedAvgCost: '610.0000',
      },
      {
        companyId: compA.id,
        warehouseId: whLhe.id,
        productId: prod2.id,
        batchId: b2.id,
        availableQty: '180.000', // Below minStockQty (300) -> Low Stock Alert!
        weightedAvgCost: '185.0000',
      },
      {
        companyId: compA.id,
        warehouseId: whKhi.id,
        productId: prod3.id,
        batchId: b3.id,
        availableQty: '2880.000',
        weightedAvgCost: '82.0000',
      },
      {
        companyId: compB.id,
        warehouseId: whPharma.id,
        productId: prodB1.id,
        batchId: bPharma.id,
        availableQty: '850.000',
        weightedAvgCost: '310.0000',
      },
    ]);

    // 9. Sample Posted Purchase + GRN + Stock Movement + GL Entry
    const [po1] = await tx
      .insert(purchases)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        warehouseId: whLhe.id,
        supplierId: sup1.id,
        poNumber: 'PO-2026-0001',
        orderDate: '2026-11-28',
        expectedDate: '2026-11-30',
        status: 'RECEIVED',
        subtotal: '878400.00',
        taxTotal: '158112.00',
        netTotal: '1036512.00',
        paidAmount: '487512.00',
        approvedBy: seedUserId,
        createdBy: seedUserId,
      })
      .returning();

    await tx.insert(purchaseItems).values({
      purchaseId: po1.id,
      productId: prod1.id,
      unitId: uCtn.id,
      orderedQty: '10.000',
      baseQty: '1440.000',
      receivedBaseQty: '1440.000',
      unitPrice: '87840.0000',
      taxAmount: '158112.00',
      lineTotal: '1036512.00',
    });

    const [jeGrn] = await tx
      .insert(journalEntries)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        financialYearId: finA.fy.id,
        voucherNumber: 'PUR-2026-0001',
        voucherType: 'PURCHASE',
        entryDate: '2026-11-29',
        description: 'GRN Stock Receipt for PO-2026-0001 (Tapal Foods)',
        referenceType: 'GOODS_RECEIPT',
        referenceId: po1.id,
        totalDebit: '878400.00',
        totalCredit: '878400.00',
        createdBy: seedUserId,
      })
      .returning();

    await tx.insert(journalEntryLines).values([
      { companyId: compA.id, journalEntryId: jeGrn.id, accountId: finA.coaMap.get('1200')!.id, debit: '878400.00', credit: '0.00', narration: 'Inventory received at Lahore Central WH' },
      { companyId: compA.id, journalEntryId: jeGrn.id, accountId: finA.coaMap.get('2010')!.id, partyType: 'SUPPLIER', partyId: sup1.id, debit: '0.00', credit: '878400.00', narration: 'Payable to Tapal Foods & Tea Mills' },
    ]);

    const [grn1] = await tx
      .insert(goodsReceipts)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        purchaseId: po1.id,
        warehouseId: whLhe.id,
        grnNumber: 'GRN-2026-0001',
        receivedDate: '2026-11-29',
        supplierInvoiceNo: 'TPL-INV-9041',
        totalAmount: '878400.00',
        journalEntryId: jeGrn.id,
        createdBy: seedUserId,
      })
      .returning();

    await tx.insert(goodsReceiptItems).values({
      goodsReceiptId: grn1.id,
      productId: prod1.id,
      batchNumber: 'TPL-2611-A',
      lotNumber: 'LOT-881',
      mfgDate: '2026-10-15',
      expiryDate: '2027-10-15',
      receivedBaseQty: '1440.000',
      unitCostBase: '610.0000',
    });

    await tx.insert(stockMovements).values([
      {
        companyId: compA.id,
        warehouseId: whLhe.id,
        productId: prod1.id,
        batchId: b1.id,
        movementType: 'PURCHASE_IN',
        qtyBaseUnits: '1440.000',
        unitCost: '610.0000',
        balanceAfter: '1440.000',
        referenceType: 'GRN',
        referenceId: grn1.id,
        notes: 'Initial stock receipt GRN-2026-0001',
        createdBy: seedUserId,
      },
      {
        companyId: compA.id,
        warehouseId: whLhe.id,
        productId: prod2.id,
        batchId: b2.id,
        movementType: 'OPENING',
        qtyBaseUnits: '180.000',
        unitCost: '185.0000',
        balanceAfter: '180.000',
        referenceType: 'OPENING_BALANCE',
        referenceId: b2.id,
        notes: 'Opening stock Mango Nectar',
        createdBy: seedUserId,
      },
      {
        companyId: compA.id,
        warehouseId: whKhi.id,
        productId: prod3.id,
        batchId: b3.id,
        movementType: 'OPENING',
        qtyBaseUnits: '2880.000',
        unitCost: '82.0000',
        balanceAfter: '2880.000',
        referenceType: 'OPENING_BALANCE',
        referenceId: b3.id,
        notes: 'Opening stock Karachi Port WH',
        createdBy: seedUserId,
      },
    ]);

    // 10. Sample Sales Orders & Invoices + Balanced GL Postings
    const [so1] = await tx
      .insert(salesOrders)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        warehouseId: whLhe.id,
        orderNumber: 'SO-2026-0001',
        orderSource: 'ERP',
        distributorId: dist1.id,
        salesmanId: sm1.id,
        saleType: 'CREDIT',
        orderDate: '2026-12-01',
        status: 'INVOICED',
        subtotal: '411016.95',
        discountTotal: '0.00',
        taxTotal: '73983.05',
        netTotal: '485000.00',
        approvedBy: seedUserId,
        createdBy: seedUserId,
      })
      .returning();

    await tx.insert(salesOrderItems).values({
      salesOrderId: so1.id,
      productId: prod1.id,
      unitId: uCtn.id,
      qty: '4.000',
      baseQty: '576.000',
      unitPrice: '93600.0000',
      taxAmount: '73983.05',
      lineTotal: '485000.00',
    });

    const [soPending] = await tx
      .insert(salesOrders)
      .values({
        companyId: compA.id,
        branchId: brKhi.id,
        warehouseId: whKhi.id,
        orderNumber: 'SO-2026-0002',
        orderSource: 'DISTRIBUTOR_PORTAL',
        distributorId: dist2.id,
        saleType: 'CREDIT',
        orderDate: '2026-12-01',
        status: 'PENDING_APPROVAL',
        subtotal: '182203.39',
        discountTotal: '0.00',
        taxTotal: '32796.61',
        netTotal: '215000.00',
        notes: 'Submitted via Distributor Portal for Karachi South beat',
        createdBy: seedUserId,
      })
      .returning();

    await tx.insert(salesOrderItems).values({
      salesOrderId: soPending.id,
      productId: prod3.id,
      unitId: uCtn.id,
      qty: '6.000',
      baseQty: '1728.000',
      unitPrice: '26496.0000',
      taxAmount: '32796.61',
      lineTotal: '215000.00',
    });

    // Posted Sales Invoice & Balanced Double-Entry (AR Dr, Sales Cr, GST Cr, COGS Dr, Inventory Cr)
    const [jeSale] = await tx
      .insert(journalEntries)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        financialYearId: finA.fy.id,
        voucherNumber: 'SLV-2026-0001',
        voucherType: 'SALES',
        entryDate: '2026-12-01',
        description: 'Sales Invoice INV-2026-0001 (Al-Fatah Enterprises Lahore)',
        referenceType: 'SALES_INVOICE',
        referenceId: so1.id,
        totalDebit: '836360.00',
        totalCredit: '836360.00',
        createdBy: seedUserId,
      })
      .returning();

    await tx.insert(journalEntryLines).values([
      { companyId: compA.id, journalEntryId: jeSale.id, accountId: finA.coaMap.get('1100')!.id, partyType: 'DISTRIBUTOR', partyId: dist1.id, debit: '485000.00', credit: '0.00', narration: 'Receivable from Al-Fatah Enterprises' },
      { companyId: compA.id, journalEntryId: jeSale.id, accountId: finA.coaMap.get('4010')!.id, debit: '0.00', credit: '411016.95', narration: 'Sales Revenue excl. GST' },
      { companyId: compA.id, journalEntryId: jeSale.id, accountId: finA.coaMap.get('2100')!.id, debit: '0.00', credit: '73983.05', narration: '18% Output GST Payable' },
      { companyId: compA.id, journalEntryId: jeSale.id, accountId: finA.coaMap.get('5010')!.id, debit: '351360.00', credit: '0.00', narration: 'COGS (576 pcs @ 610)' },
      { companyId: compA.id, journalEntryId: jeSale.id, accountId: finA.coaMap.get('1200')!.id, debit: '0.00', credit: '351360.00', narration: 'Inventory Reduction' },
    ]);

    const [inv1] = await tx
      .insert(salesInvoices)
      .values({
        companyId: compA.id,
        branchId: brLhe.id,
        warehouseId: whLhe.id,
        salesOrderId: so1.id,
        distributorId: dist1.id,
        salesmanId: sm1.id,
        invoiceNumber: 'INV-2026-0001',
        fbrInvoiceNumber: 'FBR-88412-261201-0001',
        invoiceDate: '2026-12-01',
        dueDate: '2026-12-31',
        saleType: 'CREDIT',
        subtotal: '411016.95',
        taxTotal: '73983.05',
        netTotal: '485000.00',
        cogsTotal: '351360.00',
        paidAmount: '0.00',
        paymentStatus: 'UNPAID',
        journalEntryId: jeSale.id,
        createdBy: seedUserId,
      })
      .returning();

    await tx.insert(salesInvoiceItems).values({
      salesInvoiceId: inv1.id,
      productId: prod1.id,
      batchId: b1.id,
      baseQty: '576.000',
      unitPrice: '713.5711',
      costPrice: '610.0000',
      taxAmount: '73983.05',
      lineTotal: '485000.00',
    });

    await tx.insert(deliveryChallans).values({
      companyId: compA.id,
      salesInvoiceId: inv1.id,
      challanNumber: 'DC-2026-0001',
      driverName: 'Muhammad Arif',
      vehicleNo: 'LEA-24-8812',
      status: 'DISPATCHED',
    });

    await tx.insert(taxRecords).values({
      companyId: compA.id,
      invoiceType: 'SALES',
      invoiceId: inv1.id,
      invoiceNumber: inv1.invoiceNumber,
      partyName: dist1.businessName,
      ntn: dist1.ntn,
      strn: dist1.strn,
      taxableAmount: '411016.95',
      gstRate: '18.00',
      gstAmount: '73983.05',
      fbrStatus: 'READY',
      periodMonth: '2026-12',
    });

    // 11. Notifications & Initial Audit Log
    await tx.insert(notifications).values([
      {
        companyId: compA.id,
        category: 'EXPIRY',
        severity: 'CRITICAL',
        title: 'Batch Near Expiry (21 Days)',
        message: 'Batch IND-2606-EXP (Mango Nectar Tetra 1000ml) at Lahore Central WH expires on 2026-12-22.',
        entityType: 'STOCK_BATCH',
        entityId: b2.id,
      },
      {
        companyId: compA.id,
        category: 'LOW_STOCK',
        severity: 'WARNING',
        title: 'Low Stock Alert: IND-MNG-1L',
        message: 'Available stock (180 PCS) is below minimum threshold (300 PCS) at Lahore Central WH.',
        entityType: 'PRODUCT',
        entityId: prod2.id,
      },
      {
        companyId: compA.id,
        category: 'APPROVAL',
        severity: 'INFO',
        title: 'Distributor Order Pending Approval',
        message: 'SO-2026-0002 from Mehran Trading Syndicate (Rs. 215,000.00) awaits Sales Approval.',
        entityType: 'SALES_ORDER',
        entityId: soPending.id,
      },
    ]);

    await tx.insert(auditLogs).values({
      companyId: compA.id,
      branchId: brLhe.id,
      userId: seedUserId,
      userEmail: seedUserEmail,
      entityType: 'SYSTEM_BOOTSTRAP',
      entityId: org.id,
      action: 'INITIAL_ERP_SEED',
      newValues: { companies: ['CRESCENT-FMCG', 'ALSHIFA-PHARMA'], rolesCount: insertedRoles.length },
    });

    // Ensure unused vars like sup2, supB, cust2, finB are referenced cleanly
    void sup2;
    void supB;
    void cust2;
    void finB;
  });
}
