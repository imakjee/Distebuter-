import {
  AnyPgColumn,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// ============================================================================
// 1. MULTI-TENANCY & ORGANIZATION HIERARCHY
// ============================================================================

export const organizations = pgTable('organizations', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  code: text('code').notNull().unique(),
  baseCurrency: text('base_currency').notNull().default('PKR'),
  fiscalYearStartMonth: integer('fiscal_year_start_month').notNull().default(7),
  timezone: text('timezone').notNull().default('Asia/Karachi'),
  status: text('status').notNull().default('ACTIVE'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const companies = pgTable(
  'companies',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organizationId: uuid('organization_id')
      .references(() => organizations.id)
      .notNull(),
    name: text('name').notNull(),
    legalName: text('legal_name').notNull(),
    code: text('code').notNull().unique(),
    industryType: text('industry_type').notNull().default('FMCG'),
    ntn: text('ntn'),
    strn: text('strn'),
    fbrPosId: text('fbr_pos_id'),
    costingMethod: text('costing_method').notNull().default('WEIGHTED_AVG'),
    defaultGstRate: numeric('default_gst_rate', { precision: 5, scale: 2 }).notNull().default('18.00'),
    phone: text('phone'),
    email: text('email'),
    headOfficeAddress: text('head_office_address'),
    enableManufacturing: boolean('enable_manufacturing').notNull().default(false),
    manufacturingSettings: jsonb('manufacturing_settings').$type<{
      enableRepacking?: boolean;
      enableQualityInspection?: boolean;
      requireQcBeforeFgReceipt?: boolean;
      autoPostAccounting?: boolean;
      defaultOverheadPct?: number;
    }>(),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_companies_org').on(t.organizationId)]
);

export const regions = pgTable(
  'regions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    name: text('name').notNull(),
    code: text('code').notNull(),
    province: text('province').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_regions_company_code').on(t.companyId, t.code)]
);

export const branches = pgTable(
  'branches',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    regionId: uuid('region_id').references(() => regions.id),
    name: text('name').notNull(),
    code: text('code').notNull(),
    branchType: text('branch_type').notNull().default('BRANCH'), // HEAD_OFFICE | REGIONAL_OFFICE | BRANCH
    province: text('province').notNull().default('Punjab'),
    city: text('city').notNull(),
    district: text('district'),
    tehsil: text('tehsil'),
    address: text('address'),
    phone: text('phone'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_branches_company_code').on(t.companyId, t.code),
    index('idx_branches_company').on(t.companyId),
  ]
);

export const warehouses = pgTable(
  'warehouses',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    name: text('name').notNull(),
    code: text('code').notNull(),
    warehouseType: text('warehouse_type').notNull().default('MAIN'), // MAIN | COLD_CHAIN | TRANSIT | QUARANTINE | VAN
    address: text('address'),
    allowNegativeStock: boolean('allow_negative_stock').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_warehouses_company_code').on(t.companyId, t.code),
    index('idx_warehouses_company_branch').on(t.companyId, t.branchId),
  ]
);

// ============================================================================
// 2. IDENTITY, RBAC & GOVERNANCE
// ============================================================================

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull().unique(),
  fullName: text('full_name').notNull(),
  phone: text('phone'),
  cnic: text('cnic'),
  preferredLanguage: text('preferred_language').notNull().default('en'),
  isSuperAdmin: boolean('is_super_admin').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const roles = pgTable(
  'roles',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').references(() => companies.id),
    code: text('code').notNull(),
    name: text('name').notNull(),
    hierarchyLevel: integer('hierarchy_level').notNull().default(10),
    isSystem: boolean('is_system').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_roles_code').on(t.code)]
);

export const permissions = pgTable(
  'permissions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    moduleKey: text('module_key').notNull(),
    actionKey: text('action_key').notNull(),
    description: text('description'),
  },
  (t) => [uniqueIndex('uq_permissions_mod_action').on(t.moduleKey, t.actionKey)]
);

export const rolePermissions = pgTable(
  'role_permissions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    roleId: uuid('role_id')
      .references(() => roles.id, { onDelete: 'cascade' })
      .notNull(),
    permissionId: uuid('permission_id')
      .references(() => permissions.id, { onDelete: 'cascade' })
      .notNull(),
  },
  (t) => [uniqueIndex('uq_role_perm').on(t.roleId, t.permissionId)]
);

export const userRoles = pgTable(
  'user_roles',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    roleId: uuid('role_id')
      .references(() => roles.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id').references(() => companies.id),
    branchId: uuid('branch_id').references(() => branches.id),
    distributorId: uuid('distributor_id'),
    customerId: uuid('customer_id'),
    isDefault: boolean('is_default').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_user_roles_user').on(t.userId), index('idx_user_roles_customer').on(t.customerId)]
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id').references(() => companies.id),
    branchId: uuid('branch_id').references(() => branches.id),
    userId: uuid('user_id').references(() => users.id),
    userEmail: text('user_email'),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    action: text('action').notNull(),
    oldValues: jsonb('old_values'),
    newValues: jsonb('new_values'),
    ipAddress: text('ip_address'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_audit_company_created').on(t.companyId, t.createdAt)]
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    userId: uuid('user_id').references(() => users.id),
    category: text('category').notNull(), // LOW_STOCK | EXPIRY | APPROVAL | CREDIT_LIMIT | PAYMENT
    severity: text('severity').notNull().default('INFO'), // INFO | WARNING | CRITICAL
    title: text('title').notNull(),
    message: text('message').notNull(),
    entityType: text('entity_type'),
    entityId: text('entity_id'),
    isRead: boolean('is_read').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_notifications_company').on(t.companyId, t.isRead)]
);

// ============================================================================
// 3. PRODUCT MASTER, CATEGORIES, BRANDS & UNIT CONVERSIONS
// ============================================================================

export const productCategories = pgTable(
  'product_categories',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    parentId: uuid('parent_id').references((): AnyPgColumn => productCategories.id),
    name: text('name').notNull(),
    code: text('code').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_prod_cat_company_code').on(t.companyId, t.code)]
);

export const productBrands = pgTable(
  'product_brands',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    name: text('name').notNull(),
    code: text('code').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_prod_brand_company_code').on(t.companyId, t.code)]
);

export const productUnits = pgTable(
  'product_units',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    name: text('name').notNull(),
    shortCode: text('short_code').notNull(),
    isBaseUnit: boolean('is_base_unit').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_prod_unit_company_code').on(t.companyId, t.shortCode)]
);

export const products = pgTable(
  'products',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    categoryId: uuid('category_id').references(() => productCategories.id),
    brandId: uuid('brand_id').references(() => productBrands.id),
    baseUnitId: uuid('base_unit_id')
      .references(() => productUnits.id)
      .notNull(),
    sku: text('sku').notNull(),
    barcode: text('barcode'),
    name: text('name').notNull(),
    urduName: text('urdu_name'),
    variantName: text('variant_name'),
    imageUrl: text('image_url'),
    purchasePrice: numeric('purchase_price', { precision: 14, scale: 4 }).notNull().default('0'),
    tradePrice: numeric('trade_price', { precision: 14, scale: 4 }).notNull().default('0'),
    distributorPrice: numeric('distributor_price', { precision: 14, scale: 4 }).notNull().default('0'),
    wholesalePrice: numeric('wholesale_price', { precision: 14, scale: 4 }).notNull().default('0'),
    retailPrice: numeric('retail_price', { precision: 14, scale: 4 }).notNull().default('0'),
    mrp: numeric('mrp', { precision: 14, scale: 4 }).notNull().default('0'),
    minSellingPrice: numeric('min_selling_price', { precision: 14, scale: 4 }).notNull().default('0'),
    gstRate: numeric('gst_rate', { precision: 5, scale: 2 }).notNull().default('18.00'),
    isTaxInclusive: boolean('is_tax_inclusive').notNull().default(false),
    trackBatches: boolean('track_batches').notNull().default(true),
    trackExpiry: boolean('track_expiry').notNull().default(true),
    minStockQty: numeric('min_stock_qty', { precision: 14, scale: 3 }).notNull().default('50'),
    maxStockQty: numeric('max_stock_qty', { precision: 14, scale: 3 }).notNull().default('5000'),
    productRole: text('product_role').notNull().default('FINISHED_GOOD'), // FINISHED_GOOD | RAW_MATERIAL | SEMI_FINISHED | PACKAGING_MATERIAL | CONSUMABLE
    status: text('status').notNull().default('ACTIVE'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_products_company_sku').on(t.companyId, t.sku),
    index('idx_products_company').on(t.companyId),
  ]
);

export const unitConversions = pgTable(
  'unit_conversions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id, { onDelete: 'cascade' })
      .notNull(),
    fromUnitId: uuid('from_unit_id')
      .references(() => productUnits.id)
      .notNull(),
    toUnitId: uuid('to_unit_id')
      .references(() => productUnits.id)
      .notNull(),
    conversionFactor: numeric('conversion_factor', { precision: 14, scale: 6 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_unit_conv_prod_units').on(t.productId, t.fromUnitId, t.toUnitId),
    check('chk_conv_factor_pos', sql`${t.conversionFactor} > 0`),
  ]
);

export const priceLists = pgTable(
  'price_lists',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    name: text('name').notNull(),
    targetType: text('target_type').notNull().default('DISTRIBUTOR'), // DISTRIBUTOR | CUSTOMER_CATEGORY | PROMOTION
    validFrom: date('valid_from').notNull(),
    validTo: date('valid_to'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_price_lists_company').on(t.companyId)]
);

export const priceListItems = pgTable('price_list_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id')
    .references(() => companies.id)
    .notNull(),
  priceListId: uuid('price_list_id')
    .references(() => priceLists.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull(),
  discountPercent: numeric('discount_percent', { precision: 5, scale: 2 }).notNull().default('0'),
  bonusBuyQty: integer('bonus_buy_qty').notNull().default(0),
  bonusFreeQty: integer('bonus_free_qty').notNull().default(0),
});

// ============================================================================
// 4. INVENTORY, BATCHES, TRANSFERS & STOCK LEDGER
// ============================================================================

export const stockBatches = pgTable(
  'stock_batches',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchNumber: text('batch_number').notNull(),
    lotNumber: text('lot_number'),
    mfgDate: date('mfg_date'),
    expiryDate: date('expiry_date'),
    unitCost: numeric('unit_cost', { precision: 14, scale: 4 }).notNull().default('0'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_batch_wh_prod_num').on(t.warehouseId, t.productId, t.batchNumber),
    index('idx_batches_expiry').on(t.companyId, t.expiryDate),
  ]
);

export const inventoryBalances = pgTable(
  'inventory_balances',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    availableQty: numeric('available_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    reservedQty: numeric('reserved_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    damagedQty: numeric('damaged_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    returnedQty: numeric('returned_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    weightedAvgCost: numeric('weighted_avg_cost', { precision: 14, scale: 4 }).notNull().default('0'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_inv_bal_wh_prod_batch').on(t.warehouseId, t.productId, t.batchId),
    check('chk_avail_nonneg', sql`${t.availableQty} >= 0`),
    check('chk_res_nonneg', sql`${t.reservedQty} >= 0`),
    check('chk_dmg_nonneg', sql`${t.damagedQty} >= 0`),
  ]
);

export const stockMovements = pgTable(
  'stock_movements',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    movementType: text('movement_type').notNull(), // OPENING | PURCHASE_IN | SALE_OUT | TRANSFER_OUT | TRANSFER_IN | ADJUSTMENT | RETURN_IN | RETURN_OUT | DAMAGE
    qtyBaseUnits: numeric('qty_base_units', { precision: 14, scale: 3 }).notNull(),
    unitCost: numeric('unit_cost', { precision: 14, scale: 4 }).notNull().default('0'),
    balanceAfter: numeric('balance_after', { precision: 14, scale: 3 }).notNull(),
    referenceType: text('reference_type').notNull(),
    referenceId: text('reference_id').notNull(),
    notes: text('notes'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_stock_mov_company_prod').on(t.companyId, t.productId, t.createdAt)]
);

export const warehouseTransfers = pgTable(
  'warehouse_transfers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    transferNumber: text('transfer_number').notNull(),
    sourceWarehouseId: uuid('source_warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    destWarehouseId: uuid('dest_warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    status: text('status').notNull().default('RECEIVED'), // DRAFT | IN_TRANSIT | RECEIVED | CANCELLED
    notes: text('notes'),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }).defaultNow().notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_transfer_company_num').on(t.companyId, t.transferNumber)]
);

export const warehouseTransferItems = pgTable('warehouse_transfer_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  transferId: uuid('transfer_id')
    .references(() => warehouseTransfers.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  batchId: uuid('batch_id')
    .references(() => stockBatches.id)
    .notNull(),
  qtyBaseUnits: numeric('qty_base_units', { precision: 14, scale: 3 }).notNull(),
});

// ============================================================================
// 5. SUPPLIERS & PROCUREMENT
// ============================================================================

export const suppliers = pgTable(
  'suppliers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    name: text('name').notNull(),
    code: text('code').notNull(),
    contactPerson: text('contact_person'),
    phone: text('phone').notNull(),
    ntn: text('ntn'),
    strn: text('strn'),
    city: text('city').notNull(),
    address: text('address'),
    openingBalance: numeric('opening_balance', { precision: 14, scale: 2 }).notNull().default('0'),
    currentBalance: numeric('current_balance', { precision: 14, scale: 2 }).notNull().default('0'),
    creditDays: integer('credit_days').notNull().default(30),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_suppliers_company_code').on(t.companyId, t.code)]
);

export const purchases = pgTable(
  'purchases',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    supplierId: uuid('supplier_id')
      .references(() => suppliers.id)
      .notNull(),
    poNumber: text('po_number').notNull(),
    orderDate: date('order_date').notNull(),
    expectedDate: date('expected_date'),
    status: text('status').notNull().default('REQUISITION'), // REQUISITION | APPROVED | PO_ISSUED | RECEIVED | INVOICED | REJECTED | CANCELLED
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).notNull().default('0'),
    taxTotal: numeric('tax_total', { precision: 14, scale: 2 }).notNull().default('0'),
    netTotal: numeric('net_total', { precision: 14, scale: 2 }).notNull().default('0'),
    paidAmount: numeric('paid_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    notes: text('notes'),
    approvedBy: uuid('approved_by').references(() => users.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_purchases_company_po').on(t.companyId, t.poNumber)]
);

export const purchaseItems = pgTable('purchase_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  purchaseId: uuid('purchase_id')
    .references(() => purchases.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  unitId: uuid('unit_id')
    .references(() => productUnits.id)
    .notNull(),
  orderedQty: numeric('ordered_qty', { precision: 14, scale: 3 }).notNull(),
  baseQty: numeric('base_qty', { precision: 14, scale: 3 }).notNull(),
  receivedBaseQty: numeric('received_base_qty', { precision: 14, scale: 3 }).notNull().default('0'),
  unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull(),
  taxAmount: numeric('tax_amount', { precision: 14, scale: 2 }).notNull().default('0'),
  lineTotal: numeric('line_total', { precision: 14, scale: 2 }).notNull(),
});

export const goodsReceipts = pgTable(
  'goods_receipts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    purchaseId: uuid('purchase_id')
      .references(() => purchases.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    grnNumber: text('grn_number').notNull(),
    receivedDate: date('received_date').notNull(),
    supplierInvoiceNo: text('supplier_invoice_no'),
    totalAmount: numeric('total_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    journalEntryId: uuid('journal_entry_id'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_grn_company_num').on(t.companyId, t.grnNumber)]
);

export const goodsReceiptItems = pgTable('goods_receipt_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  goodsReceiptId: uuid('goods_receipt_id')
    .references(() => goodsReceipts.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  batchNumber: text('batch_number').notNull(),
  lotNumber: text('lot_number'),
  mfgDate: date('mfg_date'),
  expiryDate: date('expiry_date'),
  receivedBaseQty: numeric('received_base_qty', { precision: 14, scale: 3 }).notNull(),
  unitCostBase: numeric('unit_cost_base', { precision: 14, scale: 4 }).notNull(),
});

// ============================================================================
// 6. DISTRIBUTORS, CUSTOMERS, TERRITORIES, SALESMEN & ROUTES
// ============================================================================

export const territories = pgTable(
  'territories',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    regionId: uuid('region_id').references(() => regions.id),
    branchId: uuid('branch_id').references(() => branches.id),
    name: text('name').notNull(),
    code: text('code').notNull(),
    city: text('city').notNull(),
    district: text('district'),
    tehsil: text('tehsil'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_territories_company_code').on(t.companyId, t.code)]
);

export const distributors = pgTable(
  'distributors',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    territoryId: uuid('territory_id').references(() => territories.id),
    userId: uuid('user_id').references(() => users.id),
    code: text('code').notNull(),
    businessName: text('business_name').notNull(),
    ownerName: text('owner_name').notNull(),
    distributorType: text('distributor_type').notNull().default('REGIONAL'), // NATIONAL | REGIONAL | SUB_DISTRIBUTOR
    cnic: text('cnic').notNull(),
    ntn: text('ntn'),
    strn: text('strn'),
    phone: text('phone').notNull(),
    city: text('city').notNull(),
    address: text('address'),
    creditLimit: numeric('credit_limit', { precision: 14, scale: 2 }).notNull().default('500000'),
    creditDays: integer('credit_days').notNull().default(30),
    creditHold: boolean('credit_hold').notNull().default(false),
    creditHoldReason: text('credit_hold_reason'),
    creditHoldAt: timestamp('credit_hold_at', { withTimezone: true }),
    isOverdue: boolean('is_overdue').notNull().default(false),
    overdueAmount: numeric('overdue_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    maxOverdueDays: integer('max_overdue_days').notNull().default(0),
    riskCategory: text('risk_category').notNull().default('LOW'), // LOW | MEDIUM | HIGH | CRITICAL
    riskScore: integer('risk_score').notNull().default(0),
    creditOverrideUntil: date('credit_override_until'),
    creditOverrideAmount: numeric('credit_override_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    openingBalance: numeric('opening_balance', { precision: 14, scale: 2 }).notNull().default('0'),
    currentBalance: numeric('current_balance', { precision: 14, scale: 2 }).notNull().default('0'),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_distributors_company_code').on(t.companyId, t.code)]
);

export const customers = pgTable(
  'customers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    distributorId: uuid('distributor_id').references(() => distributors.id),
    territoryId: uuid('territory_id').references(() => territories.id),
    code: text('code').notNull(),
    shopName: text('shop_name').notNull(),
    ownerName: text('owner_name').notNull(),
    phone: text('phone').notNull(),
    customerCategory: text('customer_category').notNull().default('RETAILER'), // RETAILER | WHOLESALER | PHARMACY | SUPERMARKET | KEY_ACCOUNT
    cnic: text('cnic'),
    ntn: text('ntn'),
    province: text('province').default('Punjab'),
    city: text('city').notNull(),
    district: text('district'),
    tehsil: text('tehsil'),
    address: text('address'),
    creditLimit: numeric('credit_limit', { precision: 14, scale: 2 }).notNull().default('100000'),
    creditDays: integer('credit_days').notNull().default(30),
    creditHold: boolean('credit_hold').notNull().default(false),
    creditHoldReason: text('credit_hold_reason'),
    creditHoldAt: timestamp('credit_hold_at', { withTimezone: true }),
    isOverdue: boolean('is_overdue').notNull().default(false),
    overdueAmount: numeric('overdue_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    maxOverdueDays: integer('max_overdue_days').notNull().default(0),
    riskCategory: text('risk_category').notNull().default('LOW'), // LOW | MEDIUM | HIGH | CRITICAL
    riskScore: integer('risk_score').notNull().default(0),
    creditOverrideUntil: date('credit_override_until'),
    creditOverrideAmount: numeric('credit_override_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    openingBalance: numeric('opening_balance', { precision: 14, scale: 2 }).notNull().default('0'),
    currentBalance: numeric('current_balance', { precision: 14, scale: 2 }).notNull().default('0'),
    secondaryBalance: numeric('secondary_balance', { precision: 14, scale: 2 }).notNull().default('0'),
    gpsLat: numeric('gps_lat', { precision: 10, scale: 7 }),
    gpsLng: numeric('gps_lng', { precision: 10, scale: 7 }),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_customers_company_code').on(t.companyId, t.code)]
);

export const employees = pgTable(
  'employees',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    userId: uuid('user_id').references(() => users.id),
    empCode: text('emp_code').notNull(),
    fullName: text('full_name').notNull(),
    cnic: text('cnic').notNull(),
    phone: text('phone').notNull(),
    department: text('department').notNull(),
    designation: text('designation').notNull(),
    joiningDate: date('joining_date').notNull(),
    basicSalary: numeric('basic_salary', { precision: 14, scale: 2 }).notNull().default('0'),
    allowances: numeric('allowances', { precision: 14, scale: 2 }).notNull().default('0'),
    bankAccount: text('bank_account'),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_emp_company_code').on(t.companyId, t.empCode)]
);

export const salesmen = pgTable(
  'salesmen',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    employeeId: uuid('employee_id')
      .references(() => employees.id)
      .notNull(),
    distributorId: uuid('distributor_id').references(() => distributors.id),
    territoryId: uuid('territory_id').references(() => territories.id),
    salesmanCode: text('salesman_code').notNull(),
    dailySalesTarget: numeric('daily_sales_target', { precision: 14, scale: 2 }).notNull().default('50000'),
    monthlySalesTarget: numeric('monthly_sales_target', { precision: 14, scale: 2 }).notNull().default('1200000'),
    monthlyRecoveryTarget: numeric('monthly_recovery_target', { precision: 14, scale: 2 }).notNull().default('1000000'),
    commissionRate: numeric('commission_rate', { precision: 5, scale: 2 }).notNull().default('1.50'),
    status: text('status').notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_salesmen_company_code').on(t.companyId, t.salesmanCode)]
);

export const beats = pgTable(
  'beats',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    territoryId: uuid('territory_id')
      .references(() => territories.id)
      .notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    marketCluster: text('market_cluster'),
    status: text('status').notNull().default('ACTIVE'), // ACTIVE | INACTIVE
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_beats_company_code').on(t.companyId, t.code)]
);

export const routes = pgTable('routes', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id')
    .references(() => companies.id)
    .notNull(),
  branchId: uuid('branch_id').references(() => branches.id),
  salesmanId: uuid('salesman_id')
    .references(() => salesmen.id)
    .notNull(),
  territoryId: uuid('territory_id').references(() => territories.id),
  beatId: uuid('beat_id').references(() => beats.id),
  routeCode: text('route_code'),
  routeName: text('route_name').notNull(),
  visitDay: text('visit_day').notNull(), // MONDAY..SUNDAY
  customerIds: jsonb('customer_ids').$type<string[]>().notNull().default([]),
  targetCalls: integer('target_calls').default(0),
  estimatedDistanceKm: numeric('estimated_distance_km', { precision: 8, scale: 2 }).default('0'),
  estimatedDurationMinutes: integer('estimated_duration_minutes').default(0),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const routeCustomers = pgTable(
  'route_customers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    routeId: uuid('route_id')
      .references(() => routes.id, { onDelete: 'cascade' })
      .notNull(),
    customerId: uuid('customer_id')
      .references(() => customers.id)
      .notNull(),
    stopSequence: integer('stop_sequence').notNull().default(1),
    expectedDurationMinutes: integer('expected_duration_minutes').default(15),
    visitDay: text('visit_day'), // MONDAY..SUNDAY or ALL
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_route_customers_route_cust').on(t.routeId, t.customerId),
    index('idx_route_customers_route_seq').on(t.routeId, t.stopSequence),
  ]
);

export const routeSchedules = pgTable(
  'route_schedules',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    routeId: uuid('route_id')
      .references(() => routes.id)
      .notNull(),
    salesmanId: uuid('salesman_id')
      .references(() => salesmen.id)
      .notNull(),
    beatId: uuid('beat_id').references(() => beats.id),
    scheduleType: text('schedule_type').notNull().default('DAILY'), // DAILY | WEEKLY | MONTHLY
    scheduleDate: date('schedule_date').notNull(),
    dayOfWeek: text('day_of_week').notNull(), // MONDAY..SUNDAY
    periodMonth: text('period_month'), // YYYY-MM
    plannedCalls: integer('planned_calls').notNull().default(0),
    status: text('status').notNull().default('SCHEDULED'), // SCHEDULED | IN_PROGRESS | COMPLETED | CANCELLED
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_route_schedules_company_date').on(t.companyId, t.scheduleDate),
    index('idx_route_schedules_salesman').on(t.companyId, t.salesmanId, t.scheduleDate),
  ]
);

export const salesmanVisits = pgTable(
  'salesman_visits',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    salesmanId: uuid('salesman_id')
      .references(() => salesmen.id)
      .notNull(),
    customerId: uuid('customer_id')
      .references(() => customers.id)
      .notNull(),
    routeId: uuid('route_id').references(() => routes.id),
    beatId: uuid('beat_id').references(() => beats.id),
    scheduleId: uuid('schedule_id'),
    checkInAt: timestamp('check_in_at', { withTimezone: true }).defaultNow().notNull(),
    checkOutAt: timestamp('check_out_at', { withTimezone: true }),
    gpsLat: numeric('gps_lat', { precision: 10, scale: 7 }).notNull(),
    gpsLng: numeric('gps_lng', { precision: 10, scale: 7 }).notNull(),
    checkOutGpsLat: numeric('check_out_gps_lat', { precision: 10, scale: 7 }),
    checkOutGpsLng: numeric('check_out_gps_lng', { precision: 10, scale: 7 }),
    distanceMeters: numeric('distance_meters', { precision: 10, scale: 2 }).default('0'),
    durationSeconds: integer('duration_seconds').default(0),
    isProductive: boolean('is_productive').notNull().default(false),
    visitOutcome: text('visit_outcome').notNull().default('ORDER_BOOKED'), // ORDER_BOOKED | PAYMENT_COLLECTED | NON_PRODUCTIVE | INQUIRY_ONLY
    nonProductiveReason: text('non_productive_reason'), // SHOP_CLOSED | OWNER_NOT_AVAILABLE | STOCK_SUFFICIENT | PAYMENT_DISPUTE | NO_BUDGET | COMPETITOR_BOUGHT | OTHER
    orderId: uuid('order_id'),
    orderTotal: numeric('order_total', { precision: 14, scale: 2 }).default('0'),
    batteryLevel: integer('battery_level'),
    isMockGps: boolean('is_mock_gps').notNull().default(false),
    notes: text('notes'),
    idempotencyKey: text('idempotency_key').unique(),
  },
  (t) => [
    index('idx_visits_salesman').on(t.companyId, t.salesmanId, t.checkInAt),
    index('idx_visits_customer').on(t.companyId, t.customerId, t.checkInAt),
  ]
);

export const salesmanActivityLogs = pgTable(
  'salesman_activity_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    salesmanId: uuid('salesman_id')
      .references(() => salesmen.id)
      .notNull(),
    routeId: uuid('route_id').references(() => routes.id),
    visitId: uuid('visit_id').references(() => salesmanVisits.id),
    eventType: text('event_type').notNull(), // CHECK_IN | CHECK_OUT | BREADCRUMB | ORDER_BOOKED | PAYMENT_COLLECTED | ROUTE_START | ROUTE_END
    gpsLat: numeric('gps_lat', { precision: 10, scale: 7 }).notNull(),
    gpsLng: numeric('gps_lng', { precision: 10, scale: 7 }).notNull(),
    accuracyMeters: numeric('accuracy_meters', { precision: 8, scale: 2 }),
    speedKmh: numeric('speed_kmh', { precision: 6, scale: 2 }),
    batteryLevel: integer('battery_level'),
    isMockGps: boolean('is_mock_gps').notNull().default(false),
    notes: text('notes'),
    recordedAt: timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_salesman_activity_time').on(t.companyId, t.salesmanId, t.recordedAt),
  ]
);

// ============================================================================
// 7. SALES ORDERS, INVOICES, DELIVERY CHALLANS & RETURNS
// ============================================================================

export const salesOrders = pgTable(
  'sales_orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    orderNumber: text('order_number').notNull(),
    orderSource: text('order_source').notNull().default('ERP'), // ERP | DISTRIBUTOR_PORTAL | ANDROID_APP | VAN_SALES
    customerId: uuid('customer_id').references(() => customers.id),
    distributorId: uuid('distributor_id').references(() => distributors.id),
    salesmanId: uuid('salesman_id').references(() => salesmen.id),
    vehicleId: uuid('vehicle_id'),
    vanRunId: uuid('van_run_id'),
    saleType: text('sale_type').notNull().default('CREDIT'), // CASH | CREDIT
    orderDate: date('order_date').notNull(),
    status: text('status').notNull().default('PENDING_APPROVAL'), // DRAFT | PENDING_APPROVAL | APPROVED | INVOICED | DISPATCHED | DELIVERED | REJECTED | CANCELLED
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).notNull().default('0'),
    discountTotal: numeric('discount_total', { precision: 14, scale: 2 }).notNull().default('0'),
    taxTotal: numeric('tax_total', { precision: 14, scale: 2 }).notNull().default('0'),
    netTotal: numeric('net_total', { precision: 14, scale: 2 }).notNull().default('0'),
    schemeAppliedSummary: jsonb('scheme_applied_summary').$type<
      { schemeId: string; schemeCode: string; schemeName: string; discountAmount: number; freeQty: number }[]
    >(),
    notes: text('notes'),
    idempotencyKey: text('idempotency_key').unique(),
    approvedBy: uuid('approved_by').references(() => users.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_so_company_num').on(t.companyId, t.orderNumber),
    index('idx_so_company_status').on(t.companyId, t.status),
  ]
);

export const salesOrderItems = pgTable('sales_order_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  salesOrderId: uuid('sales_order_id')
    .references(() => salesOrders.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  unitId: uuid('unit_id')
    .references(() => productUnits.id)
    .notNull(),
  qty: numeric('qty', { precision: 14, scale: 3 }).notNull(),
  baseQty: numeric('base_qty', { precision: 14, scale: 3 }).notNull(),
  freeBaseQty: numeric('free_base_qty', { precision: 14, scale: 3 }).notNull().default('0'),
  unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull(),
  discountAmount: numeric('discount_amount', { precision: 14, scale: 2 }).notNull().default('0'),
  taxAmount: numeric('tax_amount', { precision: 14, scale: 2 }).notNull().default('0'),
  lineTotal: numeric('line_total', { precision: 14, scale: 2 }).notNull(),
  appliedSchemeId: uuid('applied_scheme_id'),
  appliedSchemeCode: text('applied_scheme_code'),
});

export const salesInvoices = pgTable(
  'sales_invoices',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    salesOrderId: uuid('sales_order_id').references(() => salesOrders.id),
    customerId: uuid('customer_id').references(() => customers.id),
    distributorId: uuid('distributor_id').references(() => distributors.id),
    salesmanId: uuid('salesman_id').references(() => salesmen.id),
    vehicleId: uuid('vehicle_id'),
    vanRunId: uuid('van_run_id'),
    invoiceNumber: text('invoice_number').notNull(),
    fbrInvoiceNumber: text('fbr_invoice_number'),
    invoiceDate: date('invoice_date').notNull(),
    dueDate: date('due_date'),
    saleType: text('sale_type').notNull().default('CREDIT'),
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).notNull().default('0'),
    discountTotal: numeric('discount_total', { precision: 14, scale: 2 }).notNull().default('0'),
    taxTotal: numeric('tax_total', { precision: 14, scale: 2 }).notNull().default('0'),
    netTotal: numeric('net_total', { precision: 14, scale: 2 }).notNull().default('0'),
    cogsTotal: numeric('cogs_total', { precision: 14, scale: 2 }).notNull().default('0'),
    schemeExpenseTotal: numeric('scheme_expense_total', { precision: 14, scale: 2 }).notNull().default('0'),
    paidAmount: numeric('paid_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    paymentStatus: text('payment_status').notNull().default('UNPAID'), // UNPAID | PARTIAL | PAID
    status: text('status').notNull().default('POSTED'), // POSTED | CANCELLED
    journalEntryId: uuid('journal_entry_id'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_sinv_company_num').on(t.companyId, t.invoiceNumber),
    index('idx_sinv_company_date').on(t.companyId, t.invoiceDate),
  ]
);

export const salesInvoiceItems = pgTable('sales_invoice_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  salesInvoiceId: uuid('sales_invoice_id')
    .references(() => salesInvoices.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  batchId: uuid('batch_id')
    .references(() => stockBatches.id)
    .notNull(),
  baseQty: numeric('base_qty', { precision: 14, scale: 3 }).notNull(),
  freeBaseQty: numeric('free_base_qty', { precision: 14, scale: 3 }).notNull().default('0'),
  isFreeItem: boolean('is_free_item').notNull().default(false),
  appliedSchemeId: uuid('applied_scheme_id'),
  unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull(),
  costPrice: numeric('cost_price', { precision: 14, scale: 4 }).notNull(),
  taxAmount: numeric('tax_amount', { precision: 14, scale: 2 }).notNull().default('0'),
  lineTotal: numeric('line_total', { precision: 14, scale: 2 }).notNull(),
});

export const deliveryChallans = pgTable(
  'delivery_challans',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    warehouseId: uuid('warehouse_id').references(() => warehouses.id),
    salesInvoiceId: uuid('sales_invoice_id').references(() => salesInvoices.id),
    salesOrderId: uuid('sales_order_id').references(() => salesOrders.id),
    loadingSheetId: uuid('loading_sheet_id'),
    packingSlipId: uuid('packing_slip_id'),
    vehicleId: uuid('vehicle_id'),
    driverId: uuid('driver_id').references(() => employees.id),
    challanNumber: text('challan_number').notNull(),
    driverName: text('driver_name'),
    vehicleNo: text('vehicle_no'),
    scheduledDeliveryDate: date('scheduled_delivery_date'),
    dispatchAt: timestamp('dispatch_at', { withTimezone: true }).defaultNow().notNull(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    status: text('status').notNull().default('DISPATCHED'), // DISPATCHED | IN_TRANSIT | PARTIAL_DELIVERED | DELIVERED | SHORT_DELIVERED | RETURNED
    dispatchedQtyTotal: numeric('dispatched_qty_total', { precision: 14, scale: 3 }).notNull().default('0'),
    deliveredQtyTotal: numeric('delivered_qty_total', { precision: 14, scale: 3 }).notNull().default('0'),
    shortQtyTotal: numeric('short_qty_total', { precision: 14, scale: 3 }).notNull().default('0'),
    stockDeducted: boolean('stock_deducted').notNull().default(false),
    podReceiverName: text('pod_receiver_name'),
    podReceiverPhone: text('pod_receiver_phone'),
    podSignatureRef: text('pod_signature_ref'),
    podPhotoUrl: text('pod_photo_url'),
    podLatitude: numeric('pod_latitude', { precision: 10, scale: 7 }),
    podLongitude: numeric('pod_longitude', { precision: 10, scale: 7 }),
    podNotes: text('pod_notes'),
    shortageReason: text('shortage_reason'),
    idempotencyKey: text('idempotency_key'),
    createdBy: uuid('created_by').references(() => users.id),
    deliveredBy: uuid('delivered_by').references(() => users.id),
  },
  (t) => [
    uniqueIndex('uq_dc_company_num').on(t.companyId, t.challanNumber),
    uniqueIndex('uq_dc_company_idem').on(t.companyId, t.idempotencyKey),
    index('idx_dc_company_order').on(t.companyId, t.salesOrderId, t.status),
  ]
);

export const returns = pgTable(
  'returns',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    returnNumber: text('return_number').notNull(),
    returnType: text('return_type').notNull(), // SALES_RETURN | PURCHASE_RETURN | DISTRIBUTOR_RETURN | DAMAGED_CLAIM | EXPIRED_CLAIM | SHORT_SUPPLY
    salesInvoiceId: uuid('sales_invoice_id').references(() => salesInvoices.id),
    customerId: uuid('customer_id').references(() => customers.id),
    distributorId: uuid('distributor_id').references(() => distributors.id),
    supplierId: uuid('supplier_id').references(() => suppliers.id),
    vehicleId: uuid('vehicle_id'),
    vanRunId: uuid('van_run_id'),
    disposition: text('disposition').notNull().default('RESTOCK_AVAILABLE'), // RESTOCK_AVAILABLE | QUARANTINE_DAMAGED | EXPIRED_SCRAP
    noteNumber: text('note_number'), // Credit / Debit note number
    reason: text('reason').notNull(),
    totalAmount: numeric('total_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    status: text('status').notNull().default('PENDING'), // PENDING | APPROVED | REJECTED
    journalEntryId: uuid('journal_entry_id'),
    approvedBy: uuid('approved_by').references(() => users.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_returns_company_num').on(t.companyId, t.returnNumber)]
);

export const returnItems = pgTable('return_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  returnId: uuid('return_id')
    .references(() => returns.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  batchId: uuid('batch_id')
    .references(() => stockBatches.id)
    .notNull(),
  qtyBaseUnits: numeric('qty_base_units', { precision: 14, scale: 3 }).notNull(),
  unitAmount: numeric('unit_amount', { precision: 14, scale: 4 }).notNull(),
  lineTotal: numeric('line_total', { precision: 14, scale: 2 }).notNull(),
});

// ============================================================================
// 8. DOUBLE-ENTRY ACCOUNTING, PAYMENTS, RECEIPTS & TAX
// ============================================================================

export const accounts = pgTable(
  'accounts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    parentId: uuid('parent_id').references((): AnyPgColumn => accounts.id),
    accountCode: text('account_code').notNull(),
    accountName: text('account_name').notNull(),
    accountType: text('account_type').notNull(), // ASSET | LIABILITY | EQUITY | INCOME | EXPENSE
    subType: text('sub_type').notNull().default('GENERAL'), // CASH | BANK | AR | AP | INVENTORY | SALES | COGS | TAX_PAYABLE | PAYROLL
    statementGroup: text('statement_group'), // CURRENT_ASSET | FIXED_ASSET | CURRENT_LIABILITY | LONG_TERM_LIABILITY | EQUITY | REVENUE | COGS | OPERATING_EXPENSE | TAX_EXPENSE
    cashFlowCategory: text('cash_flow_category'), // CASH_EQUIVALENT | OPERATING | INVESTING | FINANCING
    isPostable: boolean('is_postable').notNull().default(true),
    openingBalance: numeric('opening_balance', { precision: 14, scale: 2 }).notNull().default('0'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_accounts_company_code').on(t.companyId, t.accountCode)]
);

export const financialYears = pgTable(
  'financial_years',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    label: text('label').notNull(),
    startDate: date('start_date').notNull(),
    endDate: date('end_date').notNull(),
    isClosed: boolean('is_closed').notNull().default(false),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closedBy: uuid('closed_by').references(() => users.id),
    closingJournalEntryId: uuid('closing_journal_entry_id'),
    closingNetProfit: numeric('closing_net_profit', { precision: 14, scale: 2 }),
    carryForwardCompleted: boolean('carry_forward_completed').notNull().default(false),
    carriedForwardToFyId: uuid('carried_forward_to_fy_id'),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_fy_company_label').on(t.companyId, t.label)]
);

export const accountingPeriods = pgTable(
  'accounting_periods',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    financialYearId: uuid('financial_year_id')
      .references(() => financialYears.id, { onDelete: 'cascade' })
      .notNull(),
    periodCode: text('period_code').notNull(), // YYYY-MM
    periodName: text('period_name').notNull(), // e.g., July 2026
    periodNumber: integer('period_number').notNull(),
    startDate: date('start_date').notNull(),
    endDate: date('end_date').notNull(),
    status: text('status').notNull().default('OPEN'), // OPEN | CLOSED | REOPENED
    closedBy: uuid('closed_by').references(() => users.id),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    reopenedBy: uuid('reopened_by').references(() => users.id),
    reopenedAt: timestamp('reopened_at', { withTimezone: true }),
    reopenReason: text('reopen_reason'),
    closingNotes: text('closing_notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_acc_period_company_code').on(t.companyId, t.periodCode),
    uniqueIndex('uq_acc_period_fy_num').on(t.financialYearId, t.periodNumber),
  ]
);

export const financialYearOpeningBalances = pgTable(
  'financial_year_opening_balances',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    financialYearId: uuid('financial_year_id')
      .references(() => financialYears.id, { onDelete: 'cascade' })
      .notNull(),
    accountId: uuid('account_id')
      .references(() => accounts.id, { onDelete: 'cascade' })
      .notNull(),
    sourceFinancialYearId: uuid('source_financial_year_id').references(() => financialYears.id),
    openingDebit: numeric('opening_debit', { precision: 14, scale: 2 }).notNull().default('0.00'),
    openingCredit: numeric('opening_credit', { precision: 14, scale: 2 }).notNull().default('0.00'),
    isCarriedForward: boolean('is_carried_forward').notNull().default(false),
    carriedForwardAt: timestamp('carried_forward_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_fy_open_bal_fy_acc').on(t.financialYearId, t.accountId)]
);

export const costCenters = pgTable(
  'cost_centers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    code: text('code').notNull(),
    name: text('name').notNull(),
    centerType: text('center_type').notNull().default('DEPARTMENT'), // DEPARTMENT | WAREHOUSE | FLEET | PRODUCTION | ADMIN | BRANCH
    managerName: text('manager_name'),
    budgetAmount: numeric('budget_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_cost_center_company_code').on(t.companyId, t.code)]
);

export const profitCenters = pgTable(
  'profit_centers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    code: text('code').notNull(),
    name: text('name').notNull(),
    segment: text('segment').notNull().default('GENERAL'), // PRIMARY_DISTRIBUTION | SECONDARY_RETAIL | VAN_SALES | PHARMA_COLD | MANUFACTURING | GENERAL
    targetRevenue: numeric('target_revenue', { precision: 14, scale: 2 }).notNull().default('0.00'),
    targetProfit: numeric('target_profit', { precision: 14, scale: 2 }).notNull().default('0.00'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_profit_center_company_code').on(t.companyId, t.code)]
);

export const journalEntries = pgTable(
  'journal_entries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    financialYearId: uuid('financial_year_id').references(() => financialYears.id),
    voucherNumber: text('voucher_number').notNull(),
    voucherType: text('voucher_type').notNull(), // JV | PV | RV | CV | SALES | PURCHASE | RETURN | PAYROLL | REVERSAL
    entryDate: date('entry_date').notNull(),
    description: text('description').notNull(),
    referenceType: text('reference_type'),
    referenceId: text('reference_id'),
    reversedEntryId: uuid('reversed_entry_id').references((): AnyPgColumn => journalEntries.id),
    status: text('status').notNull().default('POSTED'), // DRAFT | POSTED | REVERSED
    totalDebit: numeric('total_debit', { precision: 14, scale: 2 }).notNull(),
    totalCredit: numeric('total_credit', { precision: 14, scale: 2 }).notNull(),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_je_company_voucher').on(t.companyId, t.voucherNumber),
    check('chk_je_balanced', sql`${t.totalDebit} = ${t.totalCredit}`),
  ]
);

export const journalEntryLines = pgTable(
  'journal_entry_lines',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    journalEntryId: uuid('journal_entry_id')
      .references(() => journalEntries.id, { onDelete: 'cascade' })
      .notNull(),
    accountId: uuid('account_id')
      .references(() => accounts.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    costCenterId: uuid('cost_center_id').references(() => costCenters.id),
    profitCenterId: uuid('profit_center_id').references(() => profitCenters.id),
    partyType: text('party_type').default('NONE'), // NONE | CUSTOMER | DISTRIBUTOR | SUPPLIER | EMPLOYEE
    partyId: uuid('party_id'),
    debit: numeric('debit', { precision: 14, scale: 2 }).notNull().default('0'),
    credit: numeric('credit', { precision: 14, scale: 2 }).notNull().default('0'),
    narration: text('narration'),
    isReconciled: boolean('is_reconciled').notNull().default(false),
    reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
    bankReconciliationId: uuid('bank_reconciliation_id'),
  },
  (t) => [
    check('chk_je_line_nonneg', sql`${t.debit} >= 0 AND ${t.credit} >= 0`),
    index('idx_jel_company_account').on(t.companyId, t.accountId),
    index('idx_jel_company_cc').on(t.companyId, t.costCenterId),
    index('idx_jel_company_pc').on(t.companyId, t.profitCenterId),
  ]
);

export const payments = pgTable('payments', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id')
    .references(() => companies.id)
    .notNull(),
  branchId: uuid('branch_id')
    .references(() => branches.id)
    .notNull(),
  paymentNumber: text('payment_number').notNull(),
  supplierId: uuid('supplier_id').references(() => suppliers.id),
  accountId: uuid('account_id')
    .references(() => accounts.id)
    .notNull(),
  paymentMethod: text('payment_method').notNull().default('BANK_TRANSFER'), // CASH | BANK_TRANSFER | CHEQUE | ONLINE
  amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
  paymentDate: date('payment_date').notNull(),
  referenceNo: text('reference_no'),
  isReconciled: boolean('is_reconciled').notNull().default(false),
  journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const receipts = pgTable('receipts', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id')
    .references(() => companies.id)
    .notNull(),
  branchId: uuid('branch_id')
    .references(() => branches.id)
    .notNull(),
  receiptNumber: text('receipt_number').notNull(),
  customerId: uuid('customer_id').references(() => customers.id),
  distributorId: uuid('distributor_id').references(() => distributors.id),
  salesmanId: uuid('salesman_id').references(() => salesmen.id),
  salesInvoiceId: uuid('sales_invoice_id').references(() => salesInvoices.id),
  vehicleId: uuid('vehicle_id'),
  vanRunId: uuid('van_run_id'),
  accountId: uuid('account_id')
    .references(() => accounts.id)
    .notNull(),
  paymentMethod: text('payment_method').notNull().default('CASH'), // CASH | BANK_TRANSFER | CHEQUE | ONLINE
  amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
  receiptDate: date('receipt_date').notNull(),
  referenceNo: text('reference_no'),
  notes: text('notes'),
  isReconciled: boolean('is_reconciled').notNull().default(false),
  journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
  idempotencyKey: text('idempotency_key').unique(),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const expenses = pgTable('expenses', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id')
    .references(() => companies.id)
    .notNull(),
  branchId: uuid('branch_id')
    .references(() => branches.id)
    .notNull(),
  costCenterId: uuid('cost_center_id').references(() => costCenters.id),
  profitCenterId: uuid('profit_center_id').references(() => profitCenters.id),
  expenseCategory: text('expense_category').default('OPERATING'), // FUEL_FLEET | WAREHOUSE_RENT | UTILITIES | SALARIES | MARKETING_SCHEME | ADMIN | MAINTENANCE | OPERATING
  expenseNumber: text('expense_number').notNull(),
  expenseAccountId: uuid('expense_account_id')
    .references(() => accounts.id)
    .notNull(),
  paidFromAccountId: uuid('paid_from_account_id')
    .references(() => accounts.id)
    .notNull(),
  amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
  expenseDate: date('expense_date').notNull(),
  description: text('description').notNull(),
  status: text('status').notNull().default('APPROVED'), // PENDING | APPROVED | REJECTED
  vehicleId: uuid('vehicle_id'),
  vanRunId: uuid('van_run_id'),
  journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
  createdBy: uuid('created_by').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const bankReconciliations = pgTable(
  'bank_reconciliations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    bankAccountId: uuid('bank_account_id')
      .references(() => accounts.id)
      .notNull(),
    reconciliationNumber: text('reconciliation_number').notNull(),
    statementDate: date('statement_date').notNull(),
    periodStart: date('period_start').notNull(),
    periodEnd: date('period_end').notNull(),
    statementOpeningBalance: numeric('statement_opening_balance', { precision: 14, scale: 2 }).notNull().default('0.00'),
    statementClosingBalance: numeric('statement_closing_balance', { precision: 14, scale: 2 }).notNull().default('0.00'),
    bookClosingBalance: numeric('book_closing_balance', { precision: 14, scale: 2 }).notNull().default('0.00'),
    clearedBookBalance: numeric('cleared_book_balance', { precision: 14, scale: 2 }).notNull().default('0.00'),
    unreconciledDeposits: numeric('unreconciled_deposits', { precision: 14, scale: 2 }).notNull().default('0.00'),
    unreconciledPayments: numeric('unreconciled_payments', { precision: 14, scale: 2 }).notNull().default('0.00'),
    bankChargesPosted: numeric('bank_charges_posted', { precision: 14, scale: 2 }).notNull().default('0.00'),
    interestEarnedPosted: numeric('interest_earned_posted', { precision: 14, scale: 2 }).notNull().default('0.00'),
    differenceAmount: numeric('difference_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    status: text('status').notNull().default('DRAFT'), // DRAFT | RECONCILED
    notes: text('notes'),
    reconciledBy: uuid('reconciled_by').references(() => users.id),
    reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_bank_rec_company_num').on(t.companyId, t.reconciliationNumber),
    index('idx_bank_rec_company_acc').on(t.companyId, t.bankAccountId, t.periodEnd),
  ]
);

export const bankStatementLines = pgTable(
  'bank_statement_lines',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    reconciliationId: uuid('reconciliation_id')
      .references(() => bankReconciliations.id, { onDelete: 'cascade' })
      .notNull(),
    bankAccountId: uuid('bank_account_id')
      .references(() => accounts.id)
      .notNull(),
    txnDate: date('txn_date').notNull(),
    valueDate: date('value_date'),
    referenceNo: text('reference_no'),
    description: text('description').notNull(),
    debitAmount: numeric('debit_amount', { precision: 14, scale: 2 }).notNull().default('0.00'), // Bank withdrawal / debit
    creditAmount: numeric('credit_amount', { precision: 14, scale: 2 }).notNull().default('0.00'), // Bank deposit / credit
    matchStatus: text('match_status').notNull().default('UNMATCHED'), // UNMATCHED | MATCHED | ADJUSTED
    matchedJournalLineId: uuid('matched_journal_line_id').references(() => journalEntryLines.id),
    matchedPaymentId: uuid('matched_payment_id').references(() => payments.id),
    matchedReceiptId: uuid('matched_receipt_id').references(() => receipts.id),
    adjustmentJournalEntryId: uuid('adjustment_journal_entry_id').references(() => journalEntries.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_bank_stmt_rec').on(t.companyId, t.reconciliationId, t.matchStatus)]
);

export const taxRecords = pgTable('tax_records', {
  id: uuid('id').defaultRandom().primaryKey(),
  companyId: uuid('company_id')
    .references(() => companies.id)
    .notNull(),
  invoiceType: text('invoice_type').notNull(), // SALES | PURCHASE
  invoiceId: uuid('invoice_id').notNull(),
  invoiceNumber: text('invoice_number').notNull(),
  partyName: text('party_name').notNull(),
  ntn: text('ntn'),
  strn: text('strn'),
  taxableAmount: numeric('taxable_amount', { precision: 14, scale: 2 }).notNull(),
  gstRate: numeric('gst_rate', { precision: 5, scale: 2 }).notNull(),
  gstAmount: numeric('gst_amount', { precision: 14, scale: 2 }).notNull(),
  fbrStatus: text('fbr_status').notNull().default('READY'), // READY | EXPORTED
  periodMonth: text('period_month').notNull(), // YYYY-MM
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// ============================================================================
// 9. HR, ATTENDANCE & PAYROLL
// ============================================================================

export const attendanceLogs = pgTable(
  'attendance_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    employeeId: uuid('employee_id')
      .references(() => employees.id)
      .notNull(),
    attendanceDate: date('attendance_date').notNull(),
    status: text('status').notNull().default('PRESENT'), // PRESENT | ABSENT | LEAVE | HALF_DAY
    checkInTime: text('check_in_time'),
    checkOutTime: text('check_out_time'),
    notes: text('notes'),
  },
  (t) => [uniqueIndex('uq_att_emp_date').on(t.employeeId, t.attendanceDate)]
);

export const payrollRuns = pgTable(
  'payroll_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    periodMonth: text('period_month').notNull(), // YYYY-MM
    totalGross: numeric('total_gross', { precision: 14, scale: 2 }).notNull().default('0'),
    totalDeductions: numeric('total_deductions', { precision: 14, scale: 2 }).notNull().default('0'),
    totalNet: numeric('total_net', { precision: 14, scale: 2 }).notNull().default('0'),
    status: text('status').notNull().default('POSTED'),
    journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_payroll_company_month').on(t.companyId, t.periodMonth)]
);

export const payrollItems = pgTable('payroll_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  payrollRunId: uuid('payroll_run_id')
    .references(() => payrollRuns.id, { onDelete: 'cascade' })
    .notNull(),
  employeeId: uuid('employee_id')
    .references(() => employees.id)
    .notNull(),
  basicSalary: numeric('basic_salary', { precision: 14, scale: 2 }).notNull(),
  allowances: numeric('allowances', { precision: 14, scale: 2 }).notNull().default('0'),
  incentives: numeric('incentives', { precision: 14, scale: 2 }).notNull().default('0'),
  advancesDeducted: numeric('advances_deducted', { precision: 14, scale: 2 }).notNull().default('0'),
  taxDeduction: numeric('tax_deduction', { precision: 14, scale: 2 }).notNull().default('0'),
  netSalary: numeric('net_salary', { precision: 14, scale: 2 }).notNull(),
});

// ============================================================================
// 10. TRADE SCHEMES, PROMOTIONS & UTILIZATION LEDGER
// ============================================================================

export interface QuantitySlabRule {
  minQty: number;
  maxQty?: number | null;
  discountPercent?: number;
  discountFixed?: number;
  freeQty?: number;
}

export const tradeSchemes = pgTable(
  'trade_schemes',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    schemeCode: text('scheme_code').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    schemeType: text('scheme_type').notNull(), // BUY_X_GET_Y | QUANTITY_DISCOUNT | PERCENTAGE_DISCOUNT | FIXED_DISCOUNT
    campaignPeriod: text('campaign_period').notNull().default('DATE_RANGE'), // DATE_RANGE | MONTHLY | SEASONAL
    seasonTag: text('season_tag'), // e.g., RAMZAN | EID | SUMMER | WINTER | Q4_CLEARANCE
    startDate: date('start_date').notNull(),
    endDate: date('end_date').notNull(),
    targetScope: text('target_scope').notNull().default('ALL'), // ALL | PRODUCT | BRAND | CATEGORY
    productId: uuid('product_id').references(() => products.id),
    brandId: uuid('brand_id').references(() => productBrands.id),
    categoryId: uuid('category_id').references(() => productCategories.id),
    partyScope: text('party_scope').notNull().default('ALL'), // ALL | DISTRIBUTOR | RETAILER | TERRITORY
    distributorId: uuid('distributor_id').references(() => distributors.id),
    customerId: uuid('customer_id').references(() => customers.id),
    customerCategory: text('customer_category'),
    territoryId: uuid('territory_id').references(() => territories.id),
    minQtyBase: numeric('min_qty_base', { precision: 14, scale: 3 }).notNull().default('1'),
    minOrderAmount: numeric('min_order_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    buyQty: numeric('buy_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    freeQty: numeric('free_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    freeProductId: uuid('free_product_id').references(() => products.id),
    discountPercent: numeric('discount_percent', { precision: 6, scale: 2 }).notNull().default('0'),
    discountFixed: numeric('discount_fixed', { precision: 14, scale: 2 }).notNull().default('0'),
    quantitySlabs: jsonb('quantity_slabs').$type<QuantitySlabRule[]>().notNull().default([]),
    maxFreeQtyPerOrder: numeric('max_free_qty_per_order', { precision: 14, scale: 3 }),
    maxSchemeQty: numeric('max_scheme_qty', { precision: 14, scale: 3 }),
    usedSchemeQty: numeric('used_scheme_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    budgetAmount: numeric('budget_amount', { precision: 14, scale: 2 }),
    utilizedBudget: numeric('utilized_budget', { precision: 14, scale: 2 }).notNull().default('0'),
    stackable: boolean('stackable').notNull().default(false),
    exclusivityGroup: text('exclusivity_group').notNull().default('DEFAULT'),
    priority: integer('priority').notNull().default(10),
    expenseAccountId: uuid('expense_account_id').references(() => accounts.id),
    status: text('status').notNull().default('PENDING_APPROVAL'), // PENDING_APPROVAL | APPROVED | REJECTED | PAUSED
    rejectionReason: text('rejection_reason'),
    approvedBy: uuid('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_scheme_company_code').on(t.companyId, t.schemeCode),
    index('idx_scheme_company_status_dates').on(t.companyId, t.status, t.startDate, t.endDate),
  ]
);

export const schemeApplications = pgTable(
  'scheme_applications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    schemeId: uuid('scheme_id')
      .references(() => tradeSchemes.id)
      .notNull(),
    salesOrderId: uuid('sales_order_id')
      .references(() => salesOrders.id, { onDelete: 'cascade' })
      .notNull(),
    salesOrderItemId: uuid('sales_order_item_id').references(() => salesOrderItems.id, { onDelete: 'set null' }),
    salesInvoiceId: uuid('sales_invoice_id').references(() => salesInvoices.id, { onDelete: 'set null' }),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    freeProductId: uuid('free_product_id').references(() => products.id),
    distributorId: uuid('distributor_id').references(() => distributors.id),
    customerId: uuid('customer_id').references(() => customers.id),
    territoryId: uuid('territory_id').references(() => territories.id),
    paidBaseQty: numeric('paid_base_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    freeBaseQty: numeric('free_base_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    discountAmount: numeric('discount_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    freeGoodsCost: numeric('free_goods_cost', { precision: 14, scale: 2 }).notNull().default('0'),
    totalExpenseValue: numeric('total_expense_value', { precision: 14, scale: 2 }).notNull().default('0'),
    status: text('status').notNull().default('RESERVED'), // RESERVED | POSTED | CANCELLED
    appliedDate: date('applied_date').notNull(),
    journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_scheme_app_scheme').on(t.companyId, t.schemeId, t.status),
    index('idx_scheme_app_order').on(t.salesOrderId),
  ]
);

// ============================================================================
// 11. PRIMARY, SECONDARY & TERTIARY SALES CHANNELS (SEPARATE OWNERSHIP & LEDGERS)
// ============================================================================

export const distributorGoodsReceipts = pgTable(
  'distributor_goods_receipts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    distributorId: uuid('distributor_id')
      .references(() => distributors.id)
      .notNull(),
    salesInvoiceId: uuid('sales_invoice_id')
      .references(() => salesInvoices.id)
      .notNull(),
    grnNumber: text('grn_number').notNull(),
    receivedDate: date('received_date').notNull(),
    notes: text('notes'),
    idempotencyKey: text('idempotency_key').unique(),
    receivedBy: uuid('received_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_dist_grn_num').on(t.companyId, t.grnNumber),
    uniqueIndex('uq_dist_grn_invoice').on(t.companyId, t.salesInvoiceId),
    index('idx_dist_grn_dist').on(t.companyId, t.distributorId),
  ]
);

export const distributorGrnItems = pgTable('distributor_grn_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  distributorGrnId: uuid('distributor_grn_id')
    .references(() => distributorGoodsReceipts.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  batchNumber: text('batch_number').notNull(),
  expiryDate: date('expiry_date'),
  receivedBaseQty: numeric('received_base_qty', { precision: 14, scale: 3 }).notNull(),
  freeBaseQty: numeric('free_base_qty', { precision: 14, scale: 3 }).notNull().default('0'),
  unitCostBase: numeric('unit_cost_base', { precision: 14, scale: 4 }).notNull(),
});

export const distributorInventoryBalances = pgTable(
  'distributor_inventory_balances',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    distributorId: uuid('distributor_id')
      .references(() => distributors.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchNumber: text('batch_number').notNull(),
    expiryDate: date('expiry_date'),
    availableQty: numeric('available_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    damagedQty: numeric('damaged_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    weightedAvgCost: numeric('weighted_avg_cost', { precision: 14, scale: 4 }).notNull().default('0'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_dist_inv_bal').on(t.distributorId, t.productId, t.batchNumber),
    index('idx_dist_inv_company_dist').on(t.companyId, t.distributorId),
  ]
);

export const distributorStockMovements = pgTable(
  'distributor_stock_movements',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    distributorId: uuid('distributor_id')
      .references(() => distributors.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchNumber: text('batch_number').notNull(),
    movementType: text('movement_type').notNull(), // PRIMARY_RECEIPT_IN | SECONDARY_SALE_OUT | SECONDARY_RETURN_IN | SECONDARY_RETURN_DAMAGED
    qtyDelta: numeric('qty_delta', { precision: 14, scale: 3 }).notNull(),
    balanceAfter: numeric('balance_after', { precision: 14, scale: 3 }).notNull(),
    referenceType: text('reference_type').notNull(),
    referenceId: text('reference_id').notNull(),
    notes: text('notes'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_dist_mov_company_dist').on(t.companyId, t.distributorId, t.createdAt)]
);

export const secondaryOrders = pgTable(
  'secondary_orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    distributorId: uuid('distributor_id')
      .references(() => distributors.id)
      .notNull(),
    customerId: uuid('customer_id')
      .references(() => customers.id)
      .notNull(),
    salesmanId: uuid('salesman_id').references(() => salesmen.id),
    territoryId: uuid('territory_id').references(() => territories.id),
    orderNumber: text('order_number').notNull(),
    orderSource: text('order_source').notNull().default('ERP'), // ERP | DISTRIBUTOR_PORTAL | ANDROID_APP
    saleType: text('sale_type').notNull().default('CREDIT'), // CASH | CREDIT
    orderDate: date('order_date').notNull(),
    status: text('status').notNull().default('PENDING_APPROVAL'), // PENDING_APPROVAL | INVOICED | REJECTED
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).notNull().default('0'),
    discountTotal: numeric('discount_total', { precision: 14, scale: 2 }).notNull().default('0'),
    taxTotal: numeric('tax_total', { precision: 14, scale: 2 }).notNull().default('0'),
    netTotal: numeric('net_total', { precision: 14, scale: 2 }).notNull().default('0'),
    notes: text('notes'),
    idempotencyKey: text('idempotency_key').unique(),
    approvedBy: uuid('approved_by').references(() => users.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_sec_order_company_num').on(t.companyId, t.orderNumber),
    index('idx_sec_order_dist_date').on(t.companyId, t.distributorId, t.orderDate),
  ]
);

export const secondaryOrderItems = pgTable('secondary_order_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  secondaryOrderId: uuid('secondary_order_id')
    .references(() => secondaryOrders.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  unitId: uuid('unit_id')
    .references(() => productUnits.id)
    .notNull(),
  qty: numeric('qty', { precision: 14, scale: 3 }).notNull(),
  baseQty: numeric('base_qty', { precision: 14, scale: 3 }).notNull(),
  freeBaseQty: numeric('free_base_qty', { precision: 14, scale: 3 }).notNull().default('0'),
  unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull(),
  discountAmount: numeric('discount_amount', { precision: 14, scale: 2 }).notNull().default('0'),
  taxAmount: numeric('tax_amount', { precision: 14, scale: 2 }).notNull().default('0'),
  lineTotal: numeric('line_total', { precision: 14, scale: 2 }).notNull(),
});

export const secondaryInvoices = pgTable(
  'secondary_invoices',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    distributorId: uuid('distributor_id')
      .references(() => distributors.id)
      .notNull(),
    customerId: uuid('customer_id')
      .references(() => customers.id)
      .notNull(),
    salesmanId: uuid('salesman_id').references(() => salesmen.id),
    territoryId: uuid('territory_id').references(() => territories.id),
    secondaryOrderId: uuid('secondary_order_id').references(() => secondaryOrders.id),
    invoiceNumber: text('invoice_number').notNull(),
    invoiceDate: date('invoice_date').notNull(),
    saleType: text('sale_type').notNull().default('CREDIT'), // CASH | CREDIT
    subtotal: numeric('subtotal', { precision: 14, scale: 2 }).notNull().default('0'),
    discountTotal: numeric('discount_total', { precision: 14, scale: 2 }).notNull().default('0'),
    taxTotal: numeric('tax_total', { precision: 14, scale: 2 }).notNull().default('0'),
    netTotal: numeric('net_total', { precision: 14, scale: 2 }).notNull().default('0'),
    cogsTotal: numeric('cogs_total', { precision: 14, scale: 2 }).notNull().default('0'),
    paidAmount: numeric('paid_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    paymentStatus: text('payment_status').notNull().default('UNPAID'), // UNPAID | PARTIAL | PAID
    status: text('status').notNull().default('POSTED'),
    idempotencyKey: text('idempotency_key').unique(),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_sec_inv_company_num').on(t.companyId, t.invoiceNumber),
    uniqueIndex('uq_sec_inv_order').on(t.secondaryOrderId),
    index('idx_sec_inv_dist_date').on(t.companyId, t.distributorId, t.invoiceDate),
  ]
);

export const secondaryInvoiceItems = pgTable('secondary_invoice_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  secondaryInvoiceId: uuid('secondary_invoice_id')
    .references(() => secondaryInvoices.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  batchNumber: text('batch_number').notNull(),
  baseQty: numeric('base_qty', { precision: 14, scale: 3 }).notNull(),
  freeBaseQty: numeric('free_base_qty', { precision: 14, scale: 3 }).notNull().default('0'),
  unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull(),
  costPrice: numeric('cost_price', { precision: 14, scale: 4 }).notNull(),
  taxAmount: numeric('tax_amount', { precision: 14, scale: 2 }).notNull().default('0'),
  lineTotal: numeric('line_total', { precision: 14, scale: 2 }).notNull(),
});

export const secondaryReturns = pgTable(
  'secondary_returns',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    distributorId: uuid('distributor_id')
      .references(() => distributors.id)
      .notNull(),
    customerId: uuid('customer_id')
      .references(() => customers.id)
      .notNull(),
    salesmanId: uuid('salesman_id').references(() => salesmen.id),
    secondaryInvoiceId: uuid('secondary_invoice_id').references(() => secondaryInvoices.id),
    returnNumber: text('return_number').notNull(),
    returnDate: date('return_date').notNull(),
    disposition: text('disposition').notNull().default('RESTOCK_AVAILABLE'), // RESTOCK_AVAILABLE | QUARANTINE_DAMAGED
    reason: text('reason').notNull(),
    totalAmount: numeric('total_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    status: text('status').notNull().default('PENDING'), // PENDING | APPROVED | REJECTED
    idempotencyKey: text('idempotency_key').unique(),
    approvedBy: uuid('approved_by').references(() => users.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_sec_ret_company_num').on(t.companyId, t.returnNumber)]
);

export const secondaryReturnItems = pgTable('secondary_return_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  secondaryReturnId: uuid('secondary_return_id')
    .references(() => secondaryReturns.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  batchNumber: text('batch_number').notNull(),
  qtyBaseUnits: numeric('qty_base_units', { precision: 14, scale: 3 }).notNull(),
  unitAmount: numeric('unit_amount', { precision: 14, scale: 4 }).notNull(),
  lineTotal: numeric('line_total', { precision: 14, scale: 2 }).notNull(),
});

export const secondaryReceipts = pgTable(
  'secondary_receipts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    distributorId: uuid('distributor_id')
      .references(() => distributors.id)
      .notNull(),
    customerId: uuid('customer_id')
      .references(() => customers.id)
      .notNull(),
    secondaryInvoiceId: uuid('secondary_invoice_id').references(() => secondaryInvoices.id),
    receiptNumber: text('receipt_number').notNull(),
    paymentMethod: text('payment_method').notNull().default('CASH'), // CASH | BANK_TRANSFER | CHEQUE | ONLINE
    amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
    receiptDate: date('receipt_date').notNull(),
    referenceNo: text('reference_no'),
    idempotencyKey: text('idempotency_key').unique(),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_sec_rec_company_num').on(t.companyId, t.receiptNumber)]
);

export const secondaryLedgerEntries = pgTable(
  'secondary_ledger_entries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    distributorId: uuid('distributor_id')
      .references(() => distributors.id)
      .notNull(),
    customerId: uuid('customer_id')
      .references(() => customers.id)
      .notNull(),
    entryDate: date('entry_date').notNull(),
    entryType: text('entry_type').notNull(), // INVOICE | RECEIPT | RETURN_CREDIT
    referenceType: text('reference_type').notNull(),
    referenceId: text('reference_id').notNull(),
    referenceNumber: text('reference_number').notNull(),
    debit: numeric('debit', { precision: 14, scale: 2 }).notNull().default('0'),
    credit: numeric('credit', { precision: 14, scale: 2 }).notNull().default('0'),
    balanceAfter: numeric('balance_after', { precision: 14, scale: 2 }).notNull().default('0'),
    narration: text('narration').notNull(),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_sec_ledger_cust').on(t.companyId, t.distributorId, t.customerId, t.entryDate)]
);

export const tertiarySalesReports = pgTable(
  'tertiary_sales_reports',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    customerId: uuid('customer_id')
      .references(() => customers.id)
      .notNull(),
    distributorId: uuid('distributor_id').references(() => distributors.id),
    territoryId: uuid('territory_id').references(() => territories.id),
    reportNumber: text('report_number').notNull(),
    saleDate: date('sale_date').notNull(),
    reportingSource: text('reporting_source').notNull().default('MANUAL_REPORT'), // MANUAL_REPORT | POS_API | CSV_IMPORT
    posTerminalId: text('pos_terminal_id'),
    posReceiptRef: text('pos_receipt_ref'),
    totalQtyBase: numeric('total_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    totalAmount: numeric('total_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    notes: text('notes'),
    idempotencyKey: text('idempotency_key').unique(),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_ter_rep_company_num').on(t.companyId, t.reportNumber),
    index('idx_ter_rep_date').on(t.companyId, t.saleDate, t.customerId),
  ]
);

export const tertiarySalesItems = pgTable('tertiary_sales_items', {
  id: uuid('id').defaultRandom().primaryKey(),
  tertiaryReportId: uuid('tertiary_report_id')
    .references(() => tertiarySalesReports.id, { onDelete: 'cascade' })
    .notNull(),
  productId: uuid('product_id')
    .references(() => products.id)
    .notNull(),
  unitId: uuid('unit_id')
    .references(() => productUnits.id)
    .notNull(),
  qty: numeric('qty', { precision: 14, scale: 3 }).notNull(),
  baseQty: numeric('base_qty', { precision: 14, scale: 3 }).notNull(),
  unitRetailPrice: numeric('unit_retail_price', { precision: 14, scale: 4 }).notNull(),
  lineTotal: numeric('line_total', { precision: 14, scale: 2 }).notNull(),
});

export const salesChannelTargets = pgTable(
  'sales_channel_targets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    channel: text('channel').notNull(), // PRIMARY | SECONDARY | TERTIARY
    periodMonth: text('period_month').notNull(), // YYYY-MM
    distributorId: uuid('distributor_id').references(() => distributors.id),
    salesmanId: uuid('salesman_id').references(() => salesmen.id),
    territoryId: uuid('territory_id').references(() => territories.id),
    brandId: uuid('brand_id').references(() => productBrands.id),
    productId: uuid('product_id').references(() => products.id),
    targetQty: numeric('target_qty', { precision: 14, scale: 3 }).notNull().default('0'),
    targetAmount: numeric('target_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    notes: text('notes'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_channel_targets_period').on(t.companyId, t.channel, t.periodMonth)]
);

// ============================================================================
// 12. VAN SALES, FLEET, LOADING SHEETS & DAILY RECONCILIATION
// ============================================================================

export const vehicles = pgTable(
  'vehicles',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    vehicleCode: text('vehicle_code').notNull(),
    registrationNo: text('registration_no').notNull(),
    makeModel: text('make_model').notNull(),
    vehicleType: text('vehicle_type').notNull().default('DELIVERY_VAN'), // DELIVERY_VAN | SHEHZORE | MINI_TRUCK | REFRIGERATED_VAN | MOTORBIKE
    capacityKg: numeric('capacity_kg', { precision: 10, scale: 2 }).notNull().default('1500'),
    assignedDriverId: uuid('assigned_driver_id').references(() => employees.id),
    assignedSalesmanId: uuid('assigned_salesman_id').references(() => salesmen.id),
    defaultSourceWarehouseId: uuid('default_source_warehouse_id').references(() => warehouses.id),
    fuelType: text('fuel_type').notNull().default('DIESEL'), // DIESEL | PETROL | CNG | ELECTRIC
    currentOdometerKm: numeric('current_odometer_km', { precision: 12, scale: 1 }).notNull().default('0'),
    insuranceExpiry: date('insurance_expiry'),
    fitnessExpiry: date('fitness_expiry'),
    status: text('status').notNull().default('ACTIVE'), // ACTIVE | MAINTENANCE | INACTIVE
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_vehicles_company_code').on(t.companyId, t.vehicleCode),
    uniqueIndex('uq_vehicles_company_reg').on(t.companyId, t.registrationNo),
    uniqueIndex('uq_vehicles_warehouse').on(t.warehouseId),
    index('idx_vehicles_company_branch').on(t.companyId, t.branchId),
  ]
);

export const vanDailyRuns = pgTable(
  'van_daily_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    vehicleId: uuid('vehicle_id')
      .references(() => vehicles.id)
      .notNull(),
    vanWarehouseId: uuid('van_warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    sourceWarehouseId: uuid('source_warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    driverId: uuid('driver_id').references(() => employees.id),
    salesmanId: uuid('salesman_id').references(() => salesmen.id),
    routeId: uuid('route_id').references(() => routes.id),
    runNumber: text('run_number').notNull(),
    runDate: date('run_date').notNull(),
    status: text('status').notNull().default('DRAFT'), // DRAFT | LOADED | DISPATCHED | RETURN_PENDING | RECONCILED
    openingOdometer: numeric('opening_odometer', { precision: 12, scale: 1 }).default('0'),
    closingOdometer: numeric('closing_odometer', { precision: 12, scale: 1 }).default('0'),
    expectedCashSales: numeric('expected_cash_sales', { precision: 14, scale: 2 }).notNull().default('0'),
    expectedCreditSales: numeric('expected_credit_sales', { precision: 14, scale: 2 }).notNull().default('0'),
    expectedCashCollections: numeric('expected_cash_collections', { precision: 14, scale: 2 }).notNull().default('0'),
    totalSalesReturns: numeric('total_sales_returns', { precision: 14, scale: 2 }).notNull().default('0'),
    totalExpenses: numeric('total_expenses', { precision: 14, scale: 2 }).notNull().default('0'),
    totalFuelExpense: numeric('total_fuel_expense', { precision: 14, scale: 2 }).notNull().default('0'),
    expectedNetCash: numeric('expected_net_cash', { precision: 14, scale: 2 }).notNull().default('0'),
    actualCashSubmitted: numeric('actual_cash_submitted', { precision: 14, scale: 2 }).notNull().default('0'),
    cashVariance: numeric('cash_variance', { precision: 14, scale: 2 }).notNull().default('0'),
    approvedUnsoldReturnBy: uuid('approved_unsold_return_by').references(() => users.id),
    approvedUnsoldReturnAt: timestamp('approved_unsold_return_at', { withTimezone: true }),
    reconciledBy: uuid('reconciled_by').references(() => users.id),
    reconciledAt: timestamp('reconciled_at', { withTimezone: true }),
    reconciliationNotes: text('reconciliation_notes'),
    idempotencyKey: text('idempotency_key').unique(),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_van_runs_company_num').on(t.companyId, t.runNumber),
    index('idx_van_runs_company_date').on(t.companyId, t.runDate, t.vehicleId),
  ]
);

export const vanLoadingItems = pgTable(
  'van_loading_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    vanRunId: uuid('van_run_id')
      .references(() => vanDailyRuns.id, { onDelete: 'cascade' })
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    unitId: uuid('unit_id')
      .references(() => productUnits.id)
      .notNull(),
    batchId: uuid('batch_id').references(() => stockBatches.id),
    openingQtyBase: numeric('opening_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    loadedQtyBase: numeric('loaded_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    soldQtyBase: numeric('sold_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    freeQtyBase: numeric('free_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    returnedSaleQtyBase: numeric('returned_sale_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    damagedQtyBase: numeric('damaged_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    unsoldReturnedQtyBase: numeric('unsold_returned_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    closingExpectedQtyBase: numeric('closing_expected_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    physicalClosingQtyBase: numeric('physical_closing_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    varianceQtyBase: numeric('variance_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    unitCost: numeric('unit_cost', { precision: 14, scale: 4 }).notNull().default('0'),
    unsoldReturnStatus: text('unsold_return_status').notNull().default('NONE'), // NONE | PENDING_APPROVAL | APPROVED | REJECTED
    approvedBy: uuid('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    notes: text('notes'),
  },
  (t) => [
    uniqueIndex('uq_van_load_run_prod').on(t.vanRunId, t.productId),
    index('idx_van_load_company_run').on(t.companyId, t.vanRunId),
  ]
);

export const vanExpenses = pgTable(
  'van_expenses',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    vanRunId: uuid('van_run_id')
      .references(() => vanDailyRuns.id, { onDelete: 'cascade' })
      .notNull(),
    vehicleId: uuid('vehicle_id')
      .references(() => vehicles.id)
      .notNull(),
    expenseId: uuid('expense_id')
      .references(() => expenses.id)
      .notNull(),
    expenseCategory: text('expense_category').notNull().default('FUEL'), // FUEL | TOLL | MAINTENANCE | DRIVER_ALLOWANCE | CHALLAN_FINE | OTHER
    fuelLiters: numeric('fuel_liters', { precision: 10, scale: 2 }).default('0'),
    odometerKm: numeric('odometer_km', { precision: 12, scale: 1 }).default('0'),
    amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
    expenseDate: date('expense_date').notNull(),
    paidFromType: text('paid_from_type').notNull().default('VAN_CASH'), // VAN_CASH | COMPANY_CASH | BANK
    vendorName: text('vendor_name'),
    receiptRef: text('receipt_ref'),
    description: text('description').notNull(),
    journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_van_exp_run').on(t.companyId, t.vanRunId, t.vehicleId)]
);

// ============================================================================
// 13. ENTERPRISE CLAIMS & SETTLEMENT MANAGEMENT
// ============================================================================

export const claims = pgTable(
  'claims',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    claimNumber: text('claim_number').notNull(),
    claimType: text('claim_type').notNull(), // EXPIRY | DAMAGED_GOODS | SHORT_SUPPLY | QUALITY_COMPLAINT | DISTRIBUTOR_CLAIM | RETAILER_CLAIM | PROMOTIONAL_SCHEME | PRICING_DIFFERENCE | SALES_RETURN
    partyType: text('party_type').notNull().default('DISTRIBUTOR'), // DISTRIBUTOR | CUSTOMER
    distributorId: uuid('distributor_id').references(() => distributors.id),
    customerId: uuid('customer_id').references(() => customers.id),
    invoiceSource: text('invoice_source').notNull().default('NONE'), // PRIMARY_INVOICE | SECONDARY_INVOICE | NONE
    salesInvoiceId: uuid('sales_invoice_id').references(() => salesInvoices.id),
    secondaryInvoiceId: uuid('secondary_invoice_id').references(() => secondaryInvoices.id),
    tradeSchemeId: uuid('trade_scheme_id').references(() => tradeSchemes.id),
    warehouseId: uuid('warehouse_id').references(() => warehouses.id),
    claimDate: date('claim_date').notNull(),
    incidentDate: date('incident_date'),
    reason: text('reason').notNull(),
    description: text('description'),
    claimedQtyBase: numeric('claimed_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    approvedQtyBase: numeric('approved_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    claimedAmount: numeric('claimed_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    verifiedAmount: numeric('verified_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    approvedAmount: numeric('approved_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    settledAmount: numeric('settled_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    settledQtyBase: numeric('settled_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    remainingAmount: numeric('remaining_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    status: text('status').notNull().default('REGISTERED'), // REGISTERED | VERIFIED | APPROVED | REJECTED | PARTIALLY_SETTLED | SETTLED
    preferredSettlementMode: text('preferred_settlement_mode').notNull().default('CREDIT_NOTE'), // CREDIT_NOTE | REPLACEMENT_GOODS | BANK_CASH_REFUND
    verificationNotes: text('verification_notes'),
    verifiedBy: uuid('verified_by').references(() => users.id),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    approvalNotes: text('approval_notes'),
    approvedBy: uuid('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    rejectedReason: text('rejected_reason'),
    rejectedBy: uuid('rejected_by').references(() => users.id),
    rejectedAt: timestamp('rejected_at', { withTimezone: true }),
    idempotencyKey: text('idempotency_key'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_claims_company_num').on(t.companyId, t.claimNumber),
    uniqueIndex('uq_claims_company_idem').on(t.companyId, t.idempotencyKey),
    index('idx_claims_company_status_date').on(t.companyId, t.status, t.claimDate),
    index('idx_claims_party').on(t.companyId, t.distributorId, t.customerId),
  ]
);

export const claimItems = pgTable(
  'claim_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    claimId: uuid('claim_id')
      .references(() => claims.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    unitId: uuid('unit_id')
      .references(() => productUnits.id)
      .notNull(),
    batchId: uuid('batch_id').references(() => stockBatches.id),
    batchNumber: text('batch_number'),
    expiryDate: date('expiry_date'),
    invoicedQtyBase: numeric('invoiced_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    claimedQty: numeric('claimed_qty', { precision: 14, scale: 3 }).notNull(),
    claimedQtyBase: numeric('claimed_qty_base', { precision: 14, scale: 3 }).notNull(),
    verifiedQtyBase: numeric('verified_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    approvedQtyBase: numeric('approved_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    settledQtyBase: numeric('settled_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    unitPrice: numeric('unit_price', { precision: 14, scale: 4 }).notNull(),
    claimedAmount: numeric('claimed_amount', { precision: 14, scale: 2 }).notNull(),
    approvedAmount: numeric('approved_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    settledAmount: numeric('settled_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    disposition: text('disposition').notNull().default('NO_STOCK_MOVEMENT'), // NO_STOCK_MOVEMENT | RESTOCK_AVAILABLE | QUARANTINE_DAMAGED | EXPIRED_SCRAP
    conditionNotes: text('condition_notes'),
  },
  (t) => [index('idx_claim_items_claim').on(t.claimId)]
);

export const claimAttachments = pgTable(
  'claim_attachments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    claimId: uuid('claim_id')
      .references(() => claims.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    fileName: text('file_name').notNull(),
    mimeType: text('mime_type').notNull(),
    fileSizeBytes: integer('file_size_bytes').notNull().default(0),
    attachmentCategory: text('attachment_category').notNull().default('PHOTO_EVIDENCE'), // PHOTO_EVIDENCE | INVOICE_SCAN | DAMAGE_REPORT | LAB_QC | OTHER
    storageUrl: text('storage_url'),
    dataBase64: text('data_base64'),
    uploadedBy: uuid('uploaded_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_claim_att_claim').on(t.claimId)]
);

export const claimSettlements = pgTable(
  'claim_settlements',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    claimId: uuid('claim_id')
      .references(() => claims.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    settlementNumber: text('settlement_number').notNull(),
    settlementType: text('settlement_type').notNull(), // CREDIT_NOTE | REPLACEMENT_GOODS | BANK_CASH_REFUND
    settlementDate: date('settlement_date').notNull(),
    settledAmount: numeric('settled_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    replacementWarehouseId: uuid('replacement_warehouse_id').references(() => warehouses.id),
    replacementQtyBase: numeric('replacement_qty_base', { precision: 14, scale: 3 }).notNull().default('0'),
    replacementCogs: numeric('replacement_cogs', { precision: 14, scale: 2 }).notNull().default('0'),
    creditNoteNumber: text('credit_note_number'),
    expenseAccountId: uuid('expense_account_id').references(() => accounts.id),
    paymentAccountId: uuid('payment_account_id').references(() => accounts.id),
    journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
    returnId: uuid('return_id').references(() => returns.id),
    replacementItemsJson: jsonb('replacement_items_json'),
    notes: text('notes'),
    idempotencyKey: text('idempotency_key'),
    settledBy: uuid('settled_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_claim_settle_num').on(t.companyId, t.settlementNumber),
    uniqueIndex('uq_claim_settle_idem').on(t.companyId, t.idempotencyKey),
    index('idx_claim_settle_claim').on(t.claimId, t.settlementDate),
  ]
);

export const claimHistory = pgTable(
  'claim_history',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    claimId: uuid('claim_id')
      .references(() => claims.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    action: text('action').notNull(), // REGISTERED | ATTACHMENT_ADDED | VERIFIED | APPROVED | REJECTED | PARTIAL_SETTLEMENT | FULL_SETTLEMENT
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    notes: text('notes'),
    metadata: jsonb('metadata'),
    actorId: uuid('actor_id').references(() => users.id),
    actorName: text('actor_name'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_claim_hist_claim').on(t.claimId, t.createdAt)]
);

// ============================================================================
// 14. ADVANCED RECOVERY & CREDIT CONTROL
// ============================================================================

export const creditControlPolicies = pgTable(
  'credit_control_policies',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    defaultCustomerCreditDays: integer('default_customer_credit_days').notNull().default(30),
    defaultDistributorCreditDays: integer('default_distributor_credit_days').notNull().default(30),
    defaultSupplierCreditDays: integer('default_supplier_credit_days').notNull().default(30),
    graceDays: integer('grace_days').notNull().default(0),
    blockSalesOnCreditHold: boolean('block_sales_on_credit_hold').notNull().default(true),
    blockSalesOnOverdue: boolean('block_sales_on_overdue').notNull().default(true),
    autoHoldDaysOverdue: integer('auto_hold_days_overdue').notNull().default(60),
    autoHoldOnLimitBreach: boolean('auto_hold_on_limit_breach').notNull().default(false),
    tier1ReleaseLimit: numeric('tier1_release_limit', { precision: 14, scale: 2 }).notNull().default('50000.00'),
    tier2ReleaseLimit: numeric('tier2_release_limit', { precision: 14, scale: 2 }).notNull().default('200000.00'),
    tier1LimitIncrease: numeric('tier1_limit_increase', { precision: 14, scale: 2 }).notNull().default('100000.00'),
    tier2LimitIncrease: numeric('tier2_limit_increase', { precision: 14, scale: 2 }).notNull().default('500000.00'),
    updatedBy: uuid('updated_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_cc_policy_company_branch').on(t.companyId, t.branchId)]
);

export const creditReleaseRequests = pgTable(
  'credit_release_requests',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    requestNumber: text('request_number').notNull(),
    partyType: text('party_type').notNull(), // DISTRIBUTOR | CUSTOMER
    distributorId: uuid('distributor_id').references(() => distributors.id),
    customerId: uuid('customer_id').references(() => customers.id),
    requestType: text('request_type').notNull(), // RELEASE_HOLD | TEMP_LIMIT_OVERRIDE | PERMANENT_LIMIT_CHANGE
    currentBalance: numeric('current_balance', { precision: 14, scale: 2 }).notNull().default('0'),
    creditLimit: numeric('credit_limit', { precision: 14, scale: 2 }).notNull().default('0'),
    overdueAmount: numeric('overdue_amount', { precision: 14, scale: 2 }).notNull().default('0'),
    requestedExtraLimit: numeric('requested_extra_limit', { precision: 14, scale: 2 }).notNull().default('0'),
    newCreditLimit: numeric('new_credit_limit', { precision: 14, scale: 2 }),
    validUntilDate: date('valid_until_date'),
    salesOrderId: uuid('sales_order_id').references(() => salesOrders.id),
    reason: text('reason').notNull(),
    requiredApprovalLevel: text('required_approval_level').notNull().default('TIER_1'), // TIER_1 | TIER_2 | TIER_3
    status: text('status').notNull().default('PENDING'), // PENDING | APPROVED | REJECTED
    requestedBy: uuid('requested_by').references(() => users.id),
    reviewedBy: uuid('reviewed_by').references(() => users.id),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewNotes: text('review_notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_credit_release_num').on(t.companyId, t.requestNumber),
    index('idx_credit_release_status').on(t.companyId, t.status, t.createdAt),
  ]
);

export const paymentFollowups = pgTable(
  'payment_followups',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    partyType: text('party_type').notNull(), // DISTRIBUTOR | CUSTOMER
    distributorId: uuid('distributor_id').references(() => distributors.id),
    customerId: uuid('customer_id').references(() => customers.id),
    salesInvoiceId: uuid('sales_invoice_id').references(() => salesInvoices.id),
    salesmanId: uuid('salesman_id').references(() => salesmen.id),
    followupDate: date('followup_date').notNull(),
    channel: text('channel').notNull().default('PHONE_CALL'), // PHONE_CALL | IN_PERSON_VISIT | WHATSAPP | EMAIL | LEGAL_NOTICE
    outcome: text('outcome').notNull().default('PROMISED_TO_PAY'), // PROMISED_TO_PAY | PARTIAL_PAID | DISPUTED | NO_RESPONSE | REQUESTED_EXTENSION
    commitmentDate: date('commitment_date'),
    commitmentAmount: numeric('commitment_amount', { precision: 14, scale: 2 }),
    commitmentStatus: text('commitment_status').notNull().default('NONE'), // NONE | PENDING | FULFILLED | PARTIAL | BROKEN | CANCELLED
    nextFollowupDate: date('next_followup_date'),
    notes: text('notes'),
    loggedBy: uuid('logged_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_followups_party').on(t.companyId, t.partyType, t.createdAt),
    index('idx_followups_commitments').on(t.companyId, t.commitmentStatus, t.commitmentDate),
  ]
);

export const recoveryTargets = pgTable(
  'recovery_targets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    periodMonth: text('period_month').notNull(), // YYYY-MM
    targetScope: text('target_scope').notNull(), // COMPANY | BRANCH | SALESMAN | DISTRIBUTOR | CUSTOMER
    salesmanId: uuid('salesman_id').references(() => salesmen.id),
    distributorId: uuid('distributor_id').references(() => distributors.id),
    customerId: uuid('customer_id').references(() => customers.id),
    targetAmount: numeric('target_amount', { precision: 14, scale: 2 }).notNull(),
    notes: text('notes'),
    status: text('status').notNull().default('ACTIVE'), // ACTIVE | LOCKED
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_recovery_targets_period').on(t.companyId, t.periodMonth, t.targetScope)]
);

export const receiptAllocations = pgTable(
  'receipt_allocations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    receiptId: uuid('receipt_id')
      .references(() => receipts.id, { onDelete: 'cascade' })
      .notNull(),
    salesInvoiceId: uuid('sales_invoice_id')
      .references(() => salesInvoices.id)
      .notNull(),
    allocatedAmount: numeric('allocated_amount', { precision: 14, scale: 2 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_rec_alloc_receipt').on(t.companyId, t.receiptId),
    index('idx_rec_alloc_invoice').on(t.companyId, t.salesInvoiceId),
  ]
);

export const creditControlEvents = pgTable(
  'credit_control_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    partyType: text('party_type').notNull(), // DISTRIBUTOR | CUSTOMER | SUPPLIER | POLICY
    distributorId: uuid('distributor_id').references(() => distributors.id),
    customerId: uuid('customer_id').references(() => customers.id),
    supplierId: uuid('supplier_id').references(() => suppliers.id),
    eventType: text('event_type').notNull(),
    referenceId: text('reference_id'),
    previousState: jsonb('previous_state'),
    newState: jsonb('new_state'),
    notes: text('notes'),
    actorId: uuid('actor_id').references(() => users.id),
    actorName: text('actor_name'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_cc_events_party').on(t.companyId, t.partyType, t.createdAt)]
);

// ============================================================================
// 15. ADVANCED WAREHOUSE & LOGISTICS MANAGEMENT
// ============================================================================

export const warehouseZones = pgTable(
  'warehouse_zones',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id, { onDelete: 'cascade' })
      .notNull(),
    zoneCode: text('zone_code').notNull(),
    name: text('name').notNull(),
    zoneType: text('zone_type').notNull().default('BULK_STORAGE'), // RECEIVING | BULK_STORAGE | PICK_FACE | COLD_CHAIN | QUARANTINE | DISPATCH_STAGING
    temperatureMinC: numeric('temperature_min_c', { precision: 5, scale: 1 }),
    temperatureMaxC: numeric('temperature_max_c', { precision: 5, scale: 1 }),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_wh_zone_code').on(t.warehouseId, t.zoneCode),
    index('idx_wh_zones_company_wh').on(t.companyId, t.warehouseId),
  ]
);

export const warehouseBins = pgTable(
  'warehouse_bins',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id, { onDelete: 'cascade' })
      .notNull(),
    zoneId: uuid('zone_id')
      .references(() => warehouseZones.id, { onDelete: 'cascade' })
      .notNull(),
    aisleCode: text('aisle_code').notNull().default('A1'),
    rackCode: text('rack_code').notNull(),
    shelfLevel: text('shelf_level').notNull().default('L1'),
    binCode: text('bin_code').notNull(),
    locationBarcode: text('location_barcode'),
    binType: text('bin_type').notNull().default('PALLET'), // PALLET | SHELF | FLOOR | COLD_BOX | QUARANTINE
    maxCapacityQty: numeric('max_capacity_qty', { precision: 14, scale: 3 }).notNull().default('1000.000'),
    maxWeightKg: numeric('max_weight_kg', { precision: 10, scale: 2 }).notNull().default('1500.00'),
    isPickable: boolean('is_pickable').notNull().default(true),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_wh_bin_code').on(t.warehouseId, t.binCode),
    index('idx_wh_bins_zone').on(t.companyId, t.zoneId),
  ]
);

export const binInventory = pgTable(
  'bin_inventory',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id, { onDelete: 'cascade' })
      .notNull(),
    binId: uuid('bin_id')
      .references(() => warehouseBins.id, { onDelete: 'cascade' })
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    qtyBaseUnits: numeric('qty_base_units', { precision: 14, scale: 3 }).notNull().default('0.000'),
    reservedQtyBaseUnits: numeric('reserved_qty_base_units', { precision: 14, scale: 3 }).notNull().default('0.000'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_bin_inv_loc_prod_batch').on(t.binId, t.productId, t.batchId),
    check('chk_bin_qty_nonneg', sql`${t.qtyBaseUnits} >= 0`),
    check('chk_bin_res_nonneg', sql`${t.reservedQtyBaseUnits} >= 0`),
    index('idx_bin_inv_company_wh').on(t.companyId, t.warehouseId, t.productId),
  ]
);

export const warehouseBinMovements = pgTable(
  'warehouse_bin_movements',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    fromBinId: uuid('from_bin_id').references(() => warehouseBins.id),
    toBinId: uuid('to_bin_id').references(() => warehouseBins.id),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    movementType: text('movement_type').notNull(), // PUT_AWAY | BIN_TRANSFER | PICK | RETURN_PUTAWAY | ADJUSTMENT
    qtyBaseUnits: numeric('qty_base_units', { precision: 14, scale: 3 }).notNull(),
    referenceType: text('reference_type').notNull(),
    referenceId: text('reference_id').notNull(),
    notes: text('notes'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_wh_bin_mov_company').on(t.companyId, t.warehouseId, t.createdAt)]
);

export const putAwayTasks = pgTable(
  'put_away_tasks',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    taskNumber: text('task_number').notNull(),
    sourceType: text('source_type').notNull().default('GRN'), // GRN | RETURN | MANUAL_RECEIVING | TRANSFER_IN
    goodsReceiptId: uuid('goods_receipt_id').references(() => goodsReceipts.id, { onDelete: 'cascade' }),
    returnId: uuid('return_id').references(() => returns.id, { onDelete: 'cascade' }),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    totalReceivedQty: numeric('total_received_qty', { precision: 14, scale: 3 }).notNull(),
    putAwayQty: numeric('put_away_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    pendingQty: numeric('pending_qty', { precision: 14, scale: 3 }).notNull(),
    targetZoneId: uuid('target_zone_id').references(() => warehouseZones.id),
    targetBinId: uuid('target_bin_id').references(() => warehouseBins.id),
    status: text('status').notNull().default('PENDING'), // PENDING | PARTIAL | COMPLETED | CANCELLED
    notes: text('notes'),
    idempotencyKey: text('idempotency_key'),
    createdBy: uuid('created_by').references(() => users.id),
    completedBy: uuid('completed_by').references(() => users.id),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_putaway_company_num').on(t.companyId, t.taskNumber),
    uniqueIndex('uq_putaway_company_idem').on(t.companyId, t.idempotencyKey),
    index('idx_putaway_wh_status').on(t.companyId, t.warehouseId, t.status),
  ]
);

export const orderStockReservations = pgTable(
  'order_stock_reservations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    salesOrderId: uuid('sales_order_id')
      .references(() => salesOrders.id, { onDelete: 'cascade' })
      .notNull(),
    salesOrderItemId: uuid('sales_order_item_id')
      .references(() => salesOrderItems.id, { onDelete: 'cascade' })
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    binId: uuid('bin_id').references(() => warehouseBins.id),
    reservedBaseQty: numeric('reserved_base_qty', { precision: 14, scale: 3 }).notNull(),
    fulfilledBaseQty: numeric('fulfilled_base_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    releasedBaseQty: numeric('released_base_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    status: text('status').notNull().default('ACTIVE'), // ACTIVE | PARTIAL | FULFILLED | RELEASED
    reservedBy: uuid('reserved_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_order_res_order').on(t.companyId, t.salesOrderId, t.status),
    index('idx_order_res_batch').on(t.companyId, t.warehouseId, t.batchId),
  ]
);

export const pickLists = pgTable(
  'pick_lists',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    pickNumber: text('pick_number').notNull(),
    sourceType: text('source_type').notNull().default('SALES_ORDER'), // SALES_ORDER | BACKORDER | VAN_RUN | MANUAL
    salesOrderId: uuid('sales_order_id').references(() => salesOrders.id, { onDelete: 'cascade' }),
    vanRunId: uuid('van_run_id').references(() => vanDailyRuns.id, { onDelete: 'cascade' }),
    pickingStrategy: text('picking_strategy').notNull().default('FEFO'), // FEFO | BATCH_WISE
    status: text('status').notNull().default('DRAFT'), // DRAFT | IN_PROGRESS | PARTIAL_PICKED | PICKED | PACKED | CANCELLED
    assignedTo: uuid('assigned_to').references(() => employees.id),
    pickedBy: uuid('picked_by').references(() => users.id),
    pickedAt: timestamp('picked_at', { withTimezone: true }),
    notes: text('notes'),
    idempotencyKey: text('idempotency_key'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_pick_list_num').on(t.companyId, t.pickNumber),
    uniqueIndex('uq_pick_list_idem').on(t.companyId, t.idempotencyKey),
    index('idx_pick_list_order').on(t.companyId, t.salesOrderId, t.status),
  ]
);

export const pickListItems = pgTable(
  'pick_list_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    pickListId: uuid('pick_list_id')
      .references(() => pickLists.id, { onDelete: 'cascade' })
      .notNull(),
    salesOrderItemId: uuid('sales_order_item_id').references(() => salesOrderItems.id, { onDelete: 'set null' }),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    binId: uuid('bin_id').references(() => warehouseBins.id),
    requestedBaseQty: numeric('requested_base_qty', { precision: 14, scale: 3 }).notNull(),
    pickedBaseQty: numeric('picked_base_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    shortPickedBaseQty: numeric('short_picked_base_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    expiryDate: date('expiry_date'),
    status: text('status').notNull().default('PENDING'), // PENDING | PICKED | SHORT_PICKED
    notes: text('notes'),
  },
  (t) => [index('idx_pick_item_list').on(t.pickListId)]
);

export const packingSlips = pgTable(
  'packing_slips',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    packingNumber: text('packing_number').notNull(),
    pickListId: uuid('pick_list_id')
      .references(() => pickLists.id, { onDelete: 'cascade' })
      .notNull(),
    salesOrderId: uuid('sales_order_id').references(() => salesOrders.id),
    totalCartons: integer('total_cartons').notNull().default(0),
    totalWeightKg: numeric('total_weight_kg', { precision: 12, scale: 2 }).notNull().default('0.00'),
    status: text('status').notNull().default('PACKED'), // PACKING | PACKED | LOADED | DISPATCHED
    packedBy: uuid('packed_by').references(() => users.id),
    packedAt: timestamp('packed_at', { withTimezone: true }).defaultNow().notNull(),
    notes: text('notes'),
    idempotencyKey: text('idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_packing_slip_num').on(t.companyId, t.packingNumber),
    uniqueIndex('uq_packing_slip_idem').on(t.companyId, t.idempotencyKey),
  ]
);

export const packingCartons = pgTable(
  'packing_cartons',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    packingSlipId: uuid('packing_slip_id')
      .references(() => packingSlips.id, { onDelete: 'cascade' })
      .notNull(),
    cartonCode: text('carton_code').notNull(),
    barcodeTag: text('barcode_tag').notNull(),
    cartonType: text('carton_type').notNull().default('MASTER_CARTON'), // MASTER_CARTON | CORRUGATED_BOX | INSULATED_COOLER | PALLET
    grossWeightKg: numeric('gross_weight_kg', { precision: 10, scale: 2 }).notNull().default('0.00'),
    sealNumber: text('seal_number'),
    status: text('status').notNull().default('SEALED'), // SEALED | LOADED | DELIVERED
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_packing_carton_code').on(t.companyId, t.cartonCode),
    index('idx_packing_carton_slip').on(t.packingSlipId),
  ]
);

export const packingCartonItems = pgTable(
  'packing_carton_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    cartonId: uuid('carton_id')
      .references(() => packingCartons.id, { onDelete: 'cascade' })
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    qtyBaseUnits: numeric('qty_base_units', { precision: 14, scale: 3 }).notNull(),
    expiryDate: date('expiry_date'),
  },
  (t) => [index('idx_packing_carton_item').on(t.cartonId)]
);

export const logisticsLoadingSheets = pgTable(
  'logistics_loading_sheets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    loadingNumber: text('loading_number').notNull(),
    scheduledDate: date('scheduled_date').notNull(),
    vehicleId: uuid('vehicle_id').references(() => vehicles.id),
    driverId: uuid('driver_id').references(() => employees.id),
    vanRunId: uuid('van_run_id').references(() => vanDailyRuns.id),
    routeId: uuid('route_id').references(() => routes.id),
    driverName: text('driver_name'),
    vehicleNo: text('vehicle_no'),
    totalCartons: integer('total_cartons').notNull().default(0),
    totalWeightKg: numeric('total_weight_kg', { precision: 12, scale: 2 }).notNull().default('0.00'),
    status: text('status').notNull().default('LOADING'), // DRAFT | LOADING | READY_FOR_DISPATCH | DISPATCHED | COMPLETED
    notes: text('notes'),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_logistics_loading_num').on(t.companyId, t.loadingNumber),
    index('idx_logistics_loading_date').on(t.companyId, t.scheduledDate, t.status),
  ]
);

export const deliveryChallanItems = pgTable(
  'delivery_challan_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    deliveryChallanId: uuid('delivery_challan_id')
      .references(() => deliveryChallans.id, { onDelete: 'cascade' })
      .notNull(),
    salesOrderItemId: uuid('sales_order_item_id').references(() => salesOrderItems.id, { onDelete: 'set null' }),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    binId: uuid('bin_id').references(() => warehouseBins.id),
    cartonId: uuid('carton_id').references(() => packingCartons.id),
    dispatchedQty: numeric('dispatched_qty', { precision: 14, scale: 3 }).notNull(),
    deliveredQty: numeric('delivered_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    shortQty: numeric('short_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    unitCost: numeric('unit_cost', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    shortageReason: text('shortage_reason'),
    notes: text('notes'),
  },
  (t) => [index('idx_dc_items_challan').on(t.deliveryChallanId)]
);

export const backorders = pgTable(
  'backorders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    backorderNumber: text('backorder_number').notNull(),
    salesOrderId: uuid('sales_order_id')
      .references(() => salesOrders.id, { onDelete: 'cascade' })
      .notNull(),
    salesOrderItemId: uuid('sales_order_item_id').references(() => salesOrderItems.id, { onDelete: 'set null' }),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    orderedQty: numeric('ordered_qty', { precision: 14, scale: 3 }).notNull(),
    dispatchedQty: numeric('dispatched_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    pendingQty: numeric('pending_qty', { precision: 14, scale: 3 }).notNull(),
    status: text('status').notNull().default('OPEN'), // OPEN | PARTIAL | FULFILLED | CANCELLED
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_backorder_company_num').on(t.companyId, t.backorderNumber),
    index('idx_backorders_order').on(t.companyId, t.salesOrderId, t.status),
  ]
);

export const shortDeliveryReports = pgTable(
  'short_delivery_reports',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id').references(() => warehouses.id),
    reportNumber: text('report_number').notNull(),
    deliveryChallanId: uuid('delivery_challan_id')
      .references(() => deliveryChallans.id, { onDelete: 'cascade' })
      .notNull(),
    salesOrderId: uuid('sales_order_id').references(() => salesOrders.id),
    salesInvoiceId: uuid('sales_invoice_id').references(() => salesInvoices.id),
    vehicleId: uuid('vehicle_id').references(() => vehicles.id),
    driverId: uuid('driver_id').references(() => employees.id),
    totalDispatchedQty: numeric('total_dispatched_qty', { precision: 14, scale: 3 }).notNull(),
    totalDeliveredQty: numeric('total_delivered_qty', { precision: 14, scale: 3 }).notNull(),
    totalShortQty: numeric('total_short_qty', { precision: 14, scale: 3 }).notNull(),
    shortageReason: text('shortage_reason').notNull(),
    resolutionStatus: text('resolution_status').notNull().default('OPEN'), // OPEN | CREDIT_NOTE_ISSUED | REDELIVERY_SCHEDULED | RESOLVED
    stockReturnedToWarehouse: boolean('stock_returned_to_warehouse').notNull().default(false),
    notes: text('notes'),
    reportedBy: uuid('reported_by').references(() => users.id),
    reportedAt: timestamp('reported_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_short_delivery_num').on(t.companyId, t.reportNumber),
    index('idx_short_delivery_challan').on(t.companyId, t.deliveryChallanId),
  ]
);

// ============================================================================
// 16. OPTIONAL MANUFACTURING & REPACKING MANAGEMENT
// ============================================================================

export const boms = pgTable(
  'boms',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    bomCode: text('bom_code').notNull(),
    name: text('name').notNull(),
    version: text('version').notNull().default('1.0'),
    bomType: text('bom_type').notNull().default('PRODUCTION'), // PRODUCTION | REPACKING
    outputUnitId: uuid('output_unit_id')
      .references(() => productUnits.id)
      .notNull(),
    outputQty: numeric('output_qty', { precision: 14, scale: 3 }).notNull().default('1.000'),
    outputBaseQty: numeric('output_base_qty', { precision: 14, scale: 3 }).notNull().default('1.000'),
    standardLaborCost: numeric('standard_labor_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    standardOverheadCost: numeric('standard_overhead_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    standardMachineryCost: numeric('standard_machinery_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    standardScrapPct: numeric('standard_scrap_pct', { precision: 5, scale: 2 }).notNull().default('0.00'),
    shelfLifeDays: integer('shelf_life_days'),
    isDefault: boolean('is_default').notNull().default(true),
    status: text('status').notNull().default('ACTIVE'), // DRAFT | ACTIVE | ARCHIVED
    notes: text('notes'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_boms_company_code').on(t.companyId, t.bomCode),
    index('idx_boms_company_product').on(t.companyId, t.productId, t.status),
  ]
);

export const bomItems = pgTable(
  'bom_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    bomId: uuid('bom_id')
      .references(() => boms.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    componentProductId: uuid('component_product_id')
      .references(() => products.id)
      .notNull(),
    unitId: uuid('unit_id')
      .references(() => productUnits.id)
      .notNull(),
    qtyPerBatch: numeric('qty_per_batch', { precision: 14, scale: 4 }).notNull(),
    baseQtyPerBatch: numeric('base_qty_per_batch', { precision: 14, scale: 4 }).notNull(),
    wastagePct: numeric('wastage_pct', { precision: 5, scale: 2 }).notNull().default('0.00'),
    isCritical: boolean('is_critical').notNull().default(true),
    notes: text('notes'),
  },
  (t) => [index('idx_bom_items_bom').on(t.bomId)]
);

export const productionPlans = pgTable(
  'production_plans',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    planNumber: text('plan_number').notNull(),
    title: text('title').notNull(),
    planPeriod: text('plan_period').notNull(), // YYYY-MM
    startDate: date('start_date').notNull(),
    endDate: date('end_date').notNull(),
    status: text('status').notNull().default('DRAFT'), // DRAFT | APPROVED | IN_PROGRESS | COMPLETED | CANCELLED
    plannedItemsJson: jsonb('planned_items_json').$type<
      { productId: string; bomId?: string | null; unitId: string; plannedQty: number; plannedBaseQty: number }[]
    >(),
    notes: text('notes'),
    approvedBy: uuid('approved_by').references(() => users.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_prod_plans_num').on(t.companyId, t.planNumber),
    index('idx_prod_plans_status').on(t.companyId, t.status, t.planPeriod),
  ]
);

export const manufacturingOrders = pgTable(
  'manufacturing_orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    sourceWarehouseId: uuid('source_warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    targetWarehouseId: uuid('target_warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    productionPlanId: uuid('production_plan_id').references(() => productionPlans.id, { onDelete: 'set null' }),
    bomId: uuid('bom_id').references(() => boms.id),
    moNumber: text('mo_number').notNull(),
    orderType: text('order_type').notNull().default('MANUFACTURING'), // MANUFACTURING | REPACKING
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    outputUnitId: uuid('output_unit_id')
      .references(() => productUnits.id)
      .notNull(),
    plannedQty: numeric('planned_qty', { precision: 14, scale: 3 }).notNull(),
    plannedBaseQty: numeric('planned_base_qty', { precision: 14, scale: 3 }).notNull(),
    completedBaseQty: numeric('completed_base_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    rejectedBaseQty: numeric('rejected_base_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    wastageBaseQty: numeric('wastage_base_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    plannedStartDate: date('planned_start_date').notNull(),
    plannedEndDate: date('planned_end_date').notNull(),
    actualStartDate: date('actual_start_date'),
    actualEndDate: date('actual_end_date'),
    status: text('status').notNull().default('PLANNED'), // PLANNED | RELEASED | MATERIAL_ISSUED | IN_PROGRESS | QC_PENDING | COMPLETED | CLOSED | CANCELLED
    plannedMaterialCost: numeric('planned_material_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    actualMaterialCost: numeric('actual_material_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    laborCost: numeric('labor_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    overheadCost: numeric('overhead_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    machineryCost: numeric('machinery_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    wastageCost: numeric('wastage_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalProductionCost: numeric('total_production_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    unitFinishedCost: numeric('unit_finished_cost', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    targetBatchNumber: text('target_batch_number'),
    lotNumber: text('lot_number'),
    mfgDate: date('mfg_date'),
    expiryDate: date('expiry_date'),
    fgReceiptPosted: boolean('fg_receipt_posted').notNull().default(false),
    qcStatus: text('qc_status').notNull().default('PENDING'), // NOT_REQUIRED | PENDING | PASSED | CONDITIONAL_PASS | FAILED
    notes: text('notes'),
    idempotencyKey: text('idempotency_key'),
    approvedBy: uuid('approved_by').references(() => users.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_mo_company_num').on(t.companyId, t.moNumber),
    uniqueIndex('uq_mo_company_idem').on(t.companyId, t.idempotencyKey),
    index('idx_mo_company_status').on(t.companyId, t.status, t.plannedStartDate),
  ]
);

export const manufacturingOrderMaterials = pgTable(
  'manufacturing_order_materials',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    moId: uuid('mo_id')
      .references(() => manufacturingOrders.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    componentProductId: uuid('component_product_id')
      .references(() => products.id)
      .notNull(),
    unitId: uuid('unit_id')
      .references(() => productUnits.id)
      .notNull(),
    plannedQty: numeric('planned_qty', { precision: 14, scale: 4 }).notNull(),
    plannedBaseQty: numeric('planned_base_qty', { precision: 14, scale: 4 }).notNull(),
    wastageAllowancePct: numeric('wastage_allowance_pct', { precision: 5, scale: 2 }).notNull().default('0.00'),
    plannedWithWastageBaseQty: numeric('planned_with_wastage_base_qty', { precision: 14, scale: 4 }).notNull(),
    issuedBaseQty: numeric('issued_base_qty', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    consumedBaseQty: numeric('consumed_base_qty', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    returnedBaseQty: numeric('returned_base_qty', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    wastageBaseQty: numeric('wastage_base_qty', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    unitCost: numeric('unit_cost', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    totalActualCost: numeric('total_actual_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
  },
  (t) => [index('idx_mo_materials_mo').on(t.moId)]
);

export const materialRequisitions = pgTable(
  'material_requisitions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    manufacturingOrderId: uuid('manufacturing_order_id')
      .references(() => manufacturingOrders.id, { onDelete: 'cascade' })
      .notNull(),
    requisitionNumber: text('requisition_number').notNull(),
    requestDate: date('request_date').notNull(),
    requiredDate: date('required_date').notNull(),
    status: text('status').notNull().default('DRAFT'), // DRAFT | APPROVED | PARTIALLY_ISSUED | ISSUED | CANCELLED
    notes: text('notes'),
    approvedBy: uuid('approved_by').references(() => users.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_mat_req_num').on(t.companyId, t.requisitionNumber),
    index('idx_mat_req_mo').on(t.companyId, t.manufacturingOrderId),
  ]
);

export const materialRequisitionItems = pgTable(
  'material_requisition_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    requisitionId: uuid('requisition_id')
      .references(() => materialRequisitions.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    unitId: uuid('unit_id')
      .references(() => productUnits.id)
      .notNull(),
    requestedQty: numeric('requested_qty', { precision: 14, scale: 4 }).notNull(),
    requestedBaseQty: numeric('requested_base_qty', { precision: 14, scale: 4 }).notNull(),
    issuedBaseQty: numeric('issued_base_qty', { precision: 14, scale: 4 }).notNull().default('0.0000'),
  },
  (t) => [index('idx_mat_req_items_req').on(t.requisitionId)]
);

export const materialIssues = pgTable(
  'material_issues',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    manufacturingOrderId: uuid('manufacturing_order_id')
      .references(() => manufacturingOrders.id, { onDelete: 'cascade' })
      .notNull(),
    requisitionId: uuid('requisition_id').references(() => materialRequisitions.id, { onDelete: 'set null' }),
    issueNumber: text('issue_number').notNull(),
    issueDate: date('issue_date').notNull(),
    issueType: text('issue_type').notNull().default('ISSUE'), // ISSUE | RETURN
    totalCost: numeric('total_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
    notes: text('notes'),
    idempotencyKey: text('idempotency_key'),
    issuedBy: uuid('issued_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_mat_issue_num').on(t.companyId, t.issueNumber),
    uniqueIndex('uq_mat_issue_idem').on(t.companyId, t.idempotencyKey),
    index('idx_mat_issue_mo').on(t.companyId, t.manufacturingOrderId),
  ]
);

export const materialIssueItems = pgTable(
  'material_issue_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    materialIssueId: uuid('material_issue_id')
      .references(() => materialIssues.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    batchNumber: text('batch_number').notNull(),
    qtyBaseUnits: numeric('qty_base_units', { precision: 14, scale: 4 }).notNull(),
    unitCost: numeric('unit_cost', { precision: 14, scale: 4 }).notNull(),
    lineCost: numeric('line_cost', { precision: 14, scale: 2 }).notNull(),
  },
  (t) => [index('idx_mat_issue_items_issue').on(t.materialIssueId)]
);

export const productionCompletions = pgTable(
  'production_completions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    manufacturingOrderId: uuid('manufacturing_order_id')
      .references(() => manufacturingOrders.id, { onDelete: 'cascade' })
      .notNull(),
    completionNumber: text('completion_number').notNull(),
    completionDate: date('completion_date').notNull(),
    outputProductId: uuid('output_product_id')
      .references(() => products.id)
      .notNull(),
    outputUnitId: uuid('output_unit_id')
      .references(() => productUnits.id)
      .notNull(),
    producedQty: numeric('produced_qty', { precision: 14, scale: 3 }).notNull(),
    producedBaseQty: numeric('produced_base_qty', { precision: 14, scale: 3 }).notNull(),
    goodBaseQty: numeric('good_base_qty', { precision: 14, scale: 3 }).notNull(),
    rejectedBaseQty: numeric('rejected_base_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    wastageBaseQty: numeric('wastage_base_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    batchNumber: text('batch_number').notNull(),
    lotNumber: text('lot_number'),
    mfgDate: date('mfg_date').notNull(),
    expiryDate: date('expiry_date'),
    materialCost: numeric('material_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    laborCost: numeric('labor_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    overheadCost: numeric('overhead_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    machineryCost: numeric('machinery_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    wastageCost: numeric('wastage_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalCost: numeric('total_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    unitCost: numeric('unit_cost', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    status: text('status').notNull().default('PENDING_APPROVAL'), // PENDING_APPROVAL | APPROVED | REJECTED
    fgReceiptPosted: boolean('fg_receipt_posted').notNull().default(false),
    outputBatchId: uuid('output_batch_id').references(() => stockBatches.id),
    journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
    notes: text('notes'),
    idempotencyKey: text('idempotency_key'),
    approvedBy: uuid('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_prod_comp_num').on(t.companyId, t.completionNumber),
    uniqueIndex('uq_prod_comp_idem').on(t.companyId, t.idempotencyKey),
    index('idx_prod_comp_mo').on(t.companyId, t.manufacturingOrderId),
  ]
);

export const repackingOrders = pgTable(
  'repacking_orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    sourceWarehouseId: uuid('source_warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    targetWarehouseId: uuid('target_warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    repackNumber: text('repack_number').notNull(),
    repackDate: date('repack_date').notNull(),
    conversionType: text('conversion_type').notNull().default('CARTON_TO_BOX'), // CARTON_TO_BOX | CARTON_TO_PIECE | BOX_TO_PIECE | PIECE_TO_BOX | PIECE_TO_CARTON | BOX_TO_CARTON | SKU_REPACK
    sourceProductId: uuid('source_product_id')
      .references(() => products.id)
      .notNull(),
    sourceBatchId: uuid('source_batch_id').references(() => stockBatches.id),
    sourceUnitId: uuid('source_unit_id')
      .references(() => productUnits.id)
      .notNull(),
    sourceQty: numeric('source_qty', { precision: 14, scale: 3 }).notNull(),
    sourceBaseQty: numeric('source_base_qty', { precision: 14, scale: 3 }).notNull(),
    targetProductId: uuid('target_product_id')
      .references(() => products.id)
      .notNull(),
    targetUnitId: uuid('target_unit_id')
      .references(() => productUnits.id)
      .notNull(),
    targetQty: numeric('target_qty', { precision: 14, scale: 3 }).notNull(),
    targetBaseQty: numeric('target_base_qty', { precision: 14, scale: 3 }).notNull(),
    conversionRatio: numeric('conversion_ratio', { precision: 14, scale: 6 }).notNull().default('1.000000'),
    wastageBaseQty: numeric('wastage_base_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    targetBatchNumber: text('target_batch_number').notNull(),
    lotNumber: text('lot_number'),
    mfgDate: date('mfg_date').notNull(),
    expiryDate: date('expiry_date'),
    sourceMaterialCost: numeric('source_material_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    packagingCost: numeric('packaging_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    laborCost: numeric('labor_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    overheadCost: numeric('overhead_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    wastageCost: numeric('wastage_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalCost: numeric('total_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    targetUnitCost: numeric('target_unit_cost', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    status: text('status').notNull().default('DRAFT'), // DRAFT | APPROVED | COMPLETED | CANCELLED
    packagingItemsJson: jsonb('packaging_items_json').$type<
      { productId: string; unitId: string; qty: number; baseQty: number; batchId?: string | null }[]
    >(),
    outputBatchId: uuid('output_batch_id').references(() => stockBatches.id),
    journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
    notes: text('notes'),
    idempotencyKey: text('idempotency_key'),
    approvedBy: uuid('approved_by').references(() => users.id),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_repack_company_num').on(t.companyId, t.repackNumber),
    uniqueIndex('uq_repack_company_idem').on(t.companyId, t.idempotencyKey),
    index('idx_repack_company_date').on(t.companyId, t.repackDate, t.status),
  ]
);

export const productionWastageLogs = pgTable(
  'production_wastage_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    manufacturingOrderId: uuid('manufacturing_order_id').references(() => manufacturingOrders.id, { onDelete: 'cascade' }),
    repackingOrderId: uuid('repacking_order_id').references(() => repackingOrders.id, { onDelete: 'cascade' }),
    completionId: uuid('completion_id').references(() => productionCompletions.id, { onDelete: 'set null' }),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id').references(() => stockBatches.id),
    wastageDate: date('wastage_date').notNull(),
    wastageStage: text('wastage_stage').notNull().default('IN_PROCESS'), // MATERIAL_ISSUE | IN_PROCESS | COMPLETION | QC_REJECT | REPACKING
    reason: text('reason').notNull().default('SPILLAGE'), // SPILLAGE | MACHINE_FAULT | PACKAGING_DAMAGE | QC_REJECT | TRIMMING_LOSS | EXPIRED | OTHER
    qtyBaseUnits: numeric('qty_base_units', { precision: 14, scale: 3 }).notNull(),
    unitCost: numeric('unit_cost', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    totalCost: numeric('total_cost', { precision: 14, scale: 2 }).notNull().default('0.00'),
    scrapRecoveredAmount: numeric('scrap_recovered_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
    notes: text('notes'),
    recordedBy: uuid('recorded_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_wastage_company_mo').on(t.companyId, t.manufacturingOrderId, t.wastageDate)]
);

export const qualityInspections = pgTable(
  'quality_inspections',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    inspectionNumber: text('inspection_number').notNull(),
    referenceType: text('reference_type').notNull().default('MANUFACTURING_ORDER'), // MANUFACTURING_ORDER | PRODUCTION_COMPLETION | REPACKING_ORDER | RAW_MATERIAL_BATCH
    manufacturingOrderId: uuid('manufacturing_order_id').references(() => manufacturingOrders.id, { onDelete: 'cascade' }),
    completionId: uuid('completion_id').references(() => productionCompletions.id, { onDelete: 'set null' }),
    repackingOrderId: uuid('repacking_order_id').references(() => repackingOrders.id, { onDelete: 'set null' }),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id').references(() => stockBatches.id),
    batchNumber: text('batch_number').notNull(),
    inspectionDate: date('inspection_date').notNull(),
    sampleSizeQty: numeric('sample_size_qty', { precision: 14, scale: 3 }).notNull().default('1.000'),
    passedQty: numeric('passed_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    failedQty: numeric('failed_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    testParametersJson: jsonb('test_parameters_json').$type<
      { parameter: string; standard: string; observed: string; passed: boolean }[]
    >(),
    result: text('result').notNull().default('PENDING'), // PENDING | PASSED | CONDITIONAL_PASS | FAILED
    inspectorName: text('inspector_name').notNull(),
    notes: text('notes'),
    inspectedBy: uuid('inspected_by').references(() => users.id),
    inspectedAt: timestamp('inspected_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_qc_company_num').on(t.companyId, t.inspectionNumber),
    index('idx_qc_company_mo').on(t.companyId, t.manufacturingOrderId, t.result),
  ]
);

export const batchTraceabilityLogs = pgTable(
  'batch_traceability_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    eventType: text('event_type').notNull(), // MANUFACTURING_COMPLETION | REPACKING
    referenceId: text('reference_id').notNull(),
    referenceNumber: text('reference_number').notNull(),
    outputProductId: uuid('output_product_id')
      .references(() => products.id)
      .notNull(),
    outputBatchId: uuid('output_batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    outputBatchNumber: text('output_batch_number').notNull(),
    outputMfgDate: date('output_mfg_date'),
    outputExpiryDate: date('output_expiry_date'),
    outputQtyBase: numeric('output_qty_base', { precision: 14, scale: 3 }).notNull(),
    inputProductId: uuid('input_product_id')
      .references(() => products.id)
      .notNull(),
    inputBatchId: uuid('input_batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    inputBatchNumber: text('input_batch_number').notNull(),
    inputQtyBase: numeric('input_qty_base', { precision: 14, scale: 4 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_batch_trace_out').on(t.companyId, t.outputBatchId),
    index('idx_batch_trace_in').on(t.companyId, t.inputBatchId),
  ]
);

// ============================================================================
// 17. SALESMAN COMMISSION & INCENTIVE MANAGEMENT
// ============================================================================

export const commissionPolicies = pgTable(
  'commission_policies',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    eligibleBasis: text('eligible_basis').notNull().default('HYBRID'), // POSTED_SALES | COLLECTED_AMOUNTS | HYBRID
    taxBasis: text('tax_basis').notNull().default('NET_OF_TAX'), // NET_OF_TAX | GROSS_TOTAL
    deductReturns: boolean('deduct_returns').notNull().default(true),
    deductCreditNotes: boolean('deduct_credit_notes').notNull().default(true),
    excludeFreeItems: boolean('exclude_free_items').notNull().default(true),
    requireManagementApproval: boolean('require_management_approval').notNull().default(true),
    applyDefaultSalesmanRateFallback: boolean('apply_default_salesman_rate_fallback').notNull().default(true),
    updatedBy: uuid('updated_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_comm_policy_company').on(t.companyId)]
);

export const commissionRules = pgTable(
  'commission_rules',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    ruleCode: text('rule_code').notNull(),
    ruleName: text('rule_name').notNull(),
    versionNo: integer('version_no').notNull().default(1),
    parentRuleId: uuid('parent_rule_id').references((): AnyPgColumn => commissionRules.id),
    ruleScope: text('rule_scope').notNull().default('GLOBAL'), // GLOBAL | TERRITORY | BRAND | PRODUCT | SALESMAN
    calcBasis: text('calc_basis').notNull().default('SALES'), // SALES | COLLECTION | RECOVERY
    commissionMode: text('commission_mode').notNull().default('PERCENTAGE'), // PERCENTAGE | FIXED_PER_INVOICE | FIXED_PER_UNIT | FIXED_MONTHLY
    ratePercent: numeric('rate_percent', { precision: 7, scale: 4 }).notNull().default('0.0000'),
    fixedAmount: numeric('fixed_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    territoryId: uuid('territory_id').references(() => territories.id),
    brandId: uuid('brand_id').references(() => productBrands.id),
    productId: uuid('product_id').references(() => products.id),
    salesmanId: uuid('salesman_id').references(() => salesmen.id),
    priority: integer('priority').notNull().default(100),
    effectiveFrom: date('effective_from').notNull(),
    effectiveTo: date('effective_to'),
    isActive: boolean('is_active').notNull().default(true),
    notes: text('notes'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_comm_rule_code_ver').on(t.companyId, t.ruleCode, t.versionNo),
    index('idx_comm_rule_active_dates').on(t.companyId, t.ruleScope, t.effectiveFrom, t.effectiveTo),
  ]
);

export const incentiveSlabs = pgTable(
  'incentive_slabs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    planCode: text('plan_code').notNull(),
    planName: text('plan_name').notNull(),
    versionNo: integer('version_no').notNull().default(1),
    parentSlabId: uuid('parent_slab_id').references((): AnyPgColumn => incentiveSlabs.id),
    incentiveType: text('incentive_type').notNull().default('SALES_TARGET'), // SALES_TARGET | RECOVERY_TARGET | COLLECTION_BASED
    territoryId: uuid('territory_id').references(() => territories.id),
    brandId: uuid('brand_id').references(() => productBrands.id),
    minAchievementPct: numeric('min_achievement_pct', { precision: 7, scale: 2 }).notNull(),
    maxAchievementPct: numeric('max_achievement_pct', { precision: 7, scale: 2 }),
    rewardMode: text('reward_mode').notNull().default('FIXED_BONUS'), // FIXED_BONUS | PERCENT_OF_ACHIEVED | PERCENT_OF_SURPLUS
    rewardValue: numeric('reward_value', { precision: 14, scale: 4 }).notNull(),
    effectiveFrom: date('effective_from').notNull(),
    effectiveTo: date('effective_to'),
    isActive: boolean('is_active').notNull().default(true),
    notes: text('notes'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_incentive_slab_ver').on(t.companyId, t.planCode, t.versionNo, t.minAchievementPct),
    index('idx_incentive_slab_type_dates').on(t.companyId, t.incentiveType, t.effectiveFrom, t.effectiveTo),
  ]
);

export const commissionRuns = pgTable(
  'commission_runs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    runNumber: text('run_number').notNull(),
    periodMonth: text('period_month').notNull(), // YYYY-MM
    status: text('status').notNull().default('CALCULATED'), // CALCULATED | PENDING_APPROVAL | APPROVED | REJECTED | POSTED_TO_PAYROLL
    policySnapshotJson: jsonb('policy_snapshot_json').$type<Record<string, any>>(),
    salesmenCount: integer('salesmen_count').notNull().default(0),
    totalEligibleSales: numeric('total_eligible_sales', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalReturnsDeducted: numeric('total_returns_deducted', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalCreditNotesDeducted: numeric('total_credit_notes_deducted', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalNetSales: numeric('total_net_sales', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalCollections: numeric('total_collections', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalBaseCommission: numeric('total_base_commission', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalProductBrandCommission: numeric('total_product_brand_commission', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalTargetIncentive: numeric('total_target_incentive', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalRecoveryIncentive: numeric('total_recovery_incentive', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalCollectionIncentive: numeric('total_collection_incentive', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalPayableAmount: numeric('total_payable_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    calculatedBy: uuid('calculated_by').references(() => users.id),
    calculatedAt: timestamp('calculated_at', { withTimezone: true }).defaultNow().notNull(),
    submittedBy: uuid('submitted_by').references(() => users.id),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    approvedBy: uuid('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    rejectedBy: uuid('rejected_by').references(() => users.id),
    rejectedAt: timestamp('rejected_at', { withTimezone: true }),
    rejectionReason: text('rejection_reason'),
    payrollRunId: uuid('payroll_run_id').references(() => payrollRuns.id),
    payrollPostedAt: timestamp('payroll_posted_at', { withTimezone: true }),
    idempotencyKey: text('idempotency_key'),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_comm_run_company_num').on(t.companyId, t.runNumber),
    uniqueIndex('uq_comm_run_company_idem').on(t.companyId, t.idempotencyKey),
    index('idx_comm_run_company_month').on(t.companyId, t.periodMonth, t.status),
  ]
);

export const commissionStatements = pgTable(
  'commission_statements',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    commissionRunId: uuid('commission_run_id')
      .references(() => commissionRuns.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    salesmanId: uuid('salesman_id')
      .references(() => salesmen.id)
      .notNull(),
    employeeId: uuid('employee_id')
      .references(() => employees.id)
      .notNull(),
    territoryId: uuid('territory_id').references(() => territories.id),
    periodMonth: text('period_month').notNull(), // YYYY-MM
    activePeriodKey: text('active_period_key'), // `${periodMonth}:${salesmanId}` while non-rejected to prevent duplicate commission calculation
    statementNumber: text('statement_number').notNull(),
    eligibleGrossSales: numeric('eligible_gross_sales', { precision: 14, scale: 2 }).notNull().default('0.00'),
    returnsDeducted: numeric('returns_deducted', { precision: 14, scale: 2 }).notNull().default('0.00'),
    creditNotesDeducted: numeric('credit_notes_deducted', { precision: 14, scale: 2 }).notNull().default('0.00'),
    netEligibleSales: numeric('net_eligible_sales', { precision: 14, scale: 2 }).notNull().default('0.00'),
    collectedAmount: numeric('collected_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    recoveredAmount: numeric('recovered_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    monthlySalesTarget: numeric('monthly_sales_target', { precision: 14, scale: 2 }).notNull().default('0.00'),
    salesAchievementPct: numeric('sales_achievement_pct', { precision: 7, scale: 2 }).notNull().default('0.00'),
    monthlyRecoveryTarget: numeric('monthly_recovery_target', { precision: 14, scale: 2 }).notNull().default('0.00'),
    recoveryAchievementPct: numeric('recovery_achievement_pct', { precision: 7, scale: 2 }).notNull().default('0.00'),
    salesCommissionAmount: numeric('sales_commission_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    productBrandCommissionAmount: numeric('product_brand_commission_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    fixedMonthlyCommissionAmount: numeric('fixed_monthly_commission_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    targetIncentiveAmount: numeric('target_incentive_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    recoveryIncentiveAmount: numeric('recovery_incentive_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    collectionIncentiveAmount: numeric('collection_incentive_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalCommissionPayable: numeric('total_commission_payable', { precision: 14, scale: 2 }).notNull().default('0.00'),
    performanceScore: numeric('performance_score', { precision: 8, scale: 2 }).notNull().default('0.00'),
    performanceRank: integer('performance_rank').notNull().default(1),
    status: text('status').notNull().default('CALCULATED'), // CALCULATED | PENDING_APPROVAL | APPROVED | REJECTED | POSTED_TO_PAYROLL
    ruleSnapshotJson: jsonb('rule_snapshot_json').$type<Record<string, any>[]>(),
    approvedBy: uuid('approved_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    rejectedReason: text('rejected_reason'),
    payrollRunId: uuid('payroll_run_id').references(() => payrollRuns.id),
    payrollItemId: uuid('payroll_item_id').references(() => payrollItems.id),
    payrollPostedAt: timestamp('payroll_posted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_comm_stmt_company_num').on(t.companyId, t.statementNumber),
    uniqueIndex('uq_comm_stmt_active_period').on(t.companyId, t.activePeriodKey),
    index('idx_comm_stmt_salesman_month').on(t.companyId, t.salesmanId, t.periodMonth),
  ]
);

export const commissionLineItems = pgTable(
  'commission_line_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    statementId: uuid('statement_id')
      .references(() => commissionStatements.id, { onDelete: 'cascade' })
      .notNull(),
    commissionRunId: uuid('commission_run_id')
      .references(() => commissionRuns.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    salesmanId: uuid('salesman_id')
      .references(() => salesmen.id)
      .notNull(),
    periodMonth: text('period_month').notNull(),
    sourceType: text('source_type').notNull(), // INVOICE_ITEM | INVOICE | RECEIPT | RETURN | CREDIT_NOTE | FIXED_MONTHLY | SALES_TARGET_SLAB | RECOVERY_TARGET_SLAB | COLLECTION_SLAB
    sourceId: text('source_id'),
    sourceNumber: text('source_number'),
    sourceDate: date('source_date'),
    productId: uuid('product_id').references(() => products.id),
    brandId: uuid('brand_id').references(() => productBrands.id),
    territoryId: uuid('territory_id').references(() => territories.id),
    ruleId: uuid('rule_id').references(() => commissionRules.id),
    slabId: uuid('slab_id').references(() => incentiveSlabs.id),
    ruleVersionNo: integer('rule_version_no'),
    ruleSummary: text('rule_summary').notNull(),
    calcBasis: text('calc_basis').notNull().default('SALES'), // SALES | COLLECTION | RECOVERY
    commissionMode: text('commission_mode').notNull().default('PERCENTAGE'),
    baseAmount: numeric('base_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    qtyUnits: numeric('qty_units', { precision: 14, scale: 3 }).notNull().default('0.000'),
    rateApplied: numeric('rate_applied', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    commissionAmount: numeric('commission_amount', { precision: 14, scale: 2 }).notNull().default('0.00'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_comm_lines_stmt').on(t.statementId),
    index('idx_comm_lines_source').on(t.companyId, t.periodMonth, t.sourceType, t.sourceId),
  ]
);

// ============================================================================
// 18. PHYSICAL STOCK COUNT & RECONCILIATION
// ============================================================================

export const stockCountPolicies = pgTable(
  'stock_count_policies',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    materialVarianceQtyThreshold: numeric('material_variance_qty_threshold', { precision: 14, scale: 3 })
      .notNull()
      .default('10.000'),
    materialVariancePctThreshold: numeric('material_variance_pct_threshold', { precision: 7, scale: 2 })
      .notNull()
      .default('5.00'),
    materialVarianceValueThreshold: numeric('material_variance_value_threshold', { precision: 14, scale: 2 })
      .notNull()
      .default('10000.00'),
    requireDualApprovalForMaterial: boolean('require_dual_approval_for_material').notNull().default(true),
    defaultLockMode: text('default_lock_mode').notNull().default('LOCKED'), // LOCKED | SAFE_RECONCILE
    autoPostAccounting: boolean('auto_post_accounting').notNull().default(true),
    updatedBy: uuid('updated_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [uniqueIndex('uq_stock_count_policy_company').on(t.companyId)]
);

export const stockCountSessions = pgTable(
  'stock_count_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    sessionNumber: text('session_number').notNull(),
    title: text('title').notNull(),
    countScope: text('count_scope').notNull().default('FULL_WAREHOUSE'), // FULL_WAREHOUSE | PRODUCT_SELECTION | BATCH_SELECTION | ZONE_BIN
    countLockMode: text('count_lock_mode').notNull().default('LOCKED'), // LOCKED | SAFE_RECONCILE
    isStockLocked: boolean('is_stock_locked').notNull().default(false),
    selectedProductIds: jsonb('selected_product_ids').$type<string[]>().notNull().default([]),
    selectedBatchIds: jsonb('selected_batch_ids').$type<string[]>().notNull().default([]),
    selectedZoneId: uuid('selected_zone_id').references(() => warehouseZones.id),
    countDate: date('count_date').notNull(),
    status: text('status').notNull().default('DRAFT'), // DRAFT | IN_PROGRESS | COUNTED | RECOUNT_REQUIRED | PENDING_APPROVAL | APPROVED | ADJUSTED | REJECTED | CANCELLED
    totalLines: integer('total_lines').notNull().default(0),
    countedLines: integer('counted_lines').notNull().default(0),
    shortageQtyTotal: numeric('shortage_qty_total', { precision: 14, scale: 3 }).notNull().default('0.000'),
    excessQtyTotal: numeric('excess_qty_total', { precision: 14, scale: 3 }).notNull().default('0.000'),
    damagedQtyTotal: numeric('damaged_qty_total', { precision: 14, scale: 3 }).notNull().default('0.000'),
    expiredQtyTotal: numeric('expired_qty_total', { precision: 14, scale: 3 }).notNull().default('0.000'),
    shortageValueTotal: numeric('shortage_value_total', { precision: 14, scale: 2 }).notNull().default('0.00'),
    excessValueTotal: numeric('excess_value_total', { precision: 14, scale: 2 }).notNull().default('0.00'),
    damagedValueTotal: numeric('damaged_value_total', { precision: 14, scale: 2 }).notNull().default('0.00'),
    expiredValueTotal: numeric('expired_value_total', { precision: 14, scale: 2 }).notNull().default('0.00'),
    netVarianceValue: numeric('net_variance_value', { precision: 14, scale: 2 }).notNull().default('0.00'),
    hasMaterialVariance: boolean('has_material_variance').notNull().default(false),
    materialVarianceReason: text('material_variance_reason'),
    recountRound: integer('recount_round').notNull().default(0),
    startedAt: timestamp('started_at', { withTimezone: true }),
    startedBy: uuid('started_by').references(() => users.id),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    submittedBy: uuid('submitted_by').references(() => users.id),
    approvedAt: timestamp('approved_at', { withTimezone: true }),
    approvedBy: uuid('approved_by').references(() => users.id),
    approvalNotes: text('approval_notes'),
    rejectedAt: timestamp('rejected_at', { withTimezone: true }),
    rejectedBy: uuid('rejected_by').references(() => users.id),
    rejectionReason: text('rejection_reason'),
    adjustedAt: timestamp('adjusted_at', { withTimezone: true }),
    adjustedBy: uuid('adjusted_by').references(() => users.id),
    notes: text('notes'),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_stock_count_session_num').on(t.companyId, t.sessionNumber),
    index('idx_stock_count_wh_status').on(t.companyId, t.warehouseId, t.status),
  ]
);

export const stockCountItems = pgTable(
  'stock_count_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    sessionId: uuid('session_id')
      .references(() => stockCountSessions.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    binId: uuid('bin_id').references(() => warehouseBins.id),
    lineNumber: integer('line_number').notNull(),
    systemAvailableQty: numeric('system_available_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    systemReservedQty: numeric('system_reserved_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    systemDamagedQty: numeric('system_damaged_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    systemQty: numeric('system_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    physicalGoodQty: numeric('physical_good_qty', { precision: 14, scale: 3 }),
    damagedFoundQty: numeric('damaged_found_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    expiredFoundQty: numeric('expired_found_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    physicalTotalQty: numeric('physical_total_qty', { precision: 14, scale: 3 }),
    varianceQty: numeric('variance_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    shortageQty: numeric('shortage_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    excessQty: numeric('excess_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    isBatchExpired: boolean('is_batch_expired').notNull().default(false),
    unitCost: numeric('unit_cost', { precision: 14, scale: 4 }).notNull().default('0.0000'),
    shortageValue: numeric('shortage_value', { precision: 14, scale: 2 }).notNull().default('0.00'),
    excessValue: numeric('excess_value', { precision: 14, scale: 2 }).notNull().default('0.00'),
    damagedValue: numeric('damaged_value', { precision: 14, scale: 2 }).notNull().default('0.00'),
    expiredValue: numeric('expired_value', { precision: 14, scale: 2 }).notNull().default('0.00'),
    netVarianceValue: numeric('net_variance_value', { precision: 14, scale: 2 }).notNull().default('0.00'),
    varianceType: text('variance_type').notNull().default('PENDING'), // PENDING | MATCHED | SHORTAGE | EXCESS | DAMAGED | EXPIRED | MIXED
    isMaterialVariance: boolean('is_material_variance').notNull().default(false),
    recountRequired: boolean('recount_required').notNull().default(false),
    recountCount: integer('recount_count').notNull().default(0),
    recountReason: text('recount_reason'),
    previousPhysicalQty: numeric('previous_physical_qty', { precision: 14, scale: 3 }),
    countedBy: uuid('counted_by').references(() => users.id),
    countedAt: timestamp('counted_at', { withTimezone: true }),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_stock_count_session_prod_batch').on(t.sessionId, t.productId, t.batchId),
    index('idx_stock_count_items_session').on(t.companyId, t.sessionId, t.varianceType),
  ]
);

export const stockCountRecounts = pgTable(
  'stock_count_recounts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    sessionId: uuid('session_id')
      .references(() => stockCountSessions.id, { onDelete: 'cascade' })
      .notNull(),
    sessionItemId: uuid('session_item_id')
      .references(() => stockCountItems.id, { onDelete: 'cascade' })
      .notNull(),
    roundNo: integer('round_no').notNull(),
    previousGoodQty: numeric('previous_good_qty', { precision: 14, scale: 3 }),
    previousDamagedQty: numeric('previous_damaged_qty', { precision: 14, scale: 3 }),
    previousExpiredQty: numeric('previous_expired_qty', { precision: 14, scale: 3 }),
    recountedGoodQty: numeric('recounted_good_qty', { precision: 14, scale: 3 }),
    recountedDamagedQty: numeric('recounted_damaged_qty', { precision: 14, scale: 3 }),
    recountedExpiredQty: numeric('recounted_expired_qty', { precision: 14, scale: 3 }),
    reason: text('reason').notNull(),
    status: text('status').notNull().default('REQUESTED'), // REQUESTED | COMPLETED
    requestedBy: uuid('requested_by')
      .references(() => users.id)
      .notNull(),
    requestedAt: timestamp('requested_at', { withTimezone: true }).defaultNow().notNull(),
    completedBy: uuid('completed_by').references(() => users.id),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    notes: text('notes'),
  },
  (t) => [index('idx_stock_recounts_session').on(t.companyId, t.sessionId, t.roundNo)]
);

export const stockAdjustmentVouchers = pgTable(
  'stock_adjustment_vouchers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    warehouseId: uuid('warehouse_id')
      .references(() => warehouses.id)
      .notNull(),
    sessionId: uuid('session_id')
      .references(() => stockCountSessions.id)
      .notNull(),
    voucherNumber: text('voucher_number').notNull(),
    voucherDate: date('voucher_date').notNull(),
    status: text('status').notNull().default('POSTED'), // POSTED | REVERSED
    totalShortageQty: numeric('total_shortage_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    totalExcessQty: numeric('total_excess_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    totalDamagedQty: numeric('total_damaged_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    totalExpiredQty: numeric('total_expired_qty', { precision: 14, scale: 3 }).notNull().default('0.000'),
    totalShortageValue: numeric('total_shortage_value', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalExcessValue: numeric('total_excess_value', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalDamagedValue: numeric('total_damaged_value', { precision: 14, scale: 2 }).notNull().default('0.00'),
    totalExpiredValue: numeric('total_expired_value', { precision: 14, scale: 2 }).notNull().default('0.00'),
    netAdjustmentValue: numeric('net_adjustment_value', { precision: 14, scale: 2 }).notNull().default('0.00'),
    journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
    approvedBy: uuid('approved_by')
      .references(() => users.id)
      .notNull(),
    postedBy: uuid('posted_by')
      .references(() => users.id)
      .notNull(),
    postedAt: timestamp('posted_at', { withTimezone: true }).defaultNow().notNull(),
    idempotencyKey: text('idempotency_key'),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_sav_company_num').on(t.companyId, t.voucherNumber),
    uniqueIndex('uq_sav_company_session').on(t.companyId, t.sessionId),
    uniqueIndex('uq_sav_company_idem').on(t.companyId, t.idempotencyKey),
  ]
);

export const stockAdjustmentVoucherItems = pgTable(
  'stock_adjustment_voucher_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    voucherId: uuid('voucher_id')
      .references(() => stockAdjustmentVouchers.id, { onDelete: 'cascade' })
      .notNull(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    sessionItemId: uuid('session_item_id')
      .references(() => stockCountItems.id)
      .notNull(),
    productId: uuid('product_id')
      .references(() => products.id)
      .notNull(),
    batchId: uuid('batch_id')
      .references(() => stockBatches.id)
      .notNull(),
    adjustmentKind: text('adjustment_kind').notNull(), // EXCESS_IN | SHORTAGE_OUT | DAMAGED_QUARANTINE | EXPIRED_WRITEOFF
    beforeAvailableQty: numeric('before_available_qty', { precision: 14, scale: 3 }).notNull(),
    afterAvailableQty: numeric('after_available_qty', { precision: 14, scale: 3 }).notNull(),
    beforeDamagedQty: numeric('before_damaged_qty', { precision: 14, scale: 3 }).notNull(),
    afterDamagedQty: numeric('after_damaged_qty', { precision: 14, scale: 3 }).notNull(),
    adjustmentQty: numeric('adjustment_qty', { precision: 14, scale: 3 }).notNull(),
    unitCost: numeric('unit_cost', { precision: 14, scale: 4 }).notNull(),
    totalValue: numeric('total_value', { precision: 14, scale: 2 }).notNull(),
    stockMovementId: uuid('stock_movement_id').references(() => stockMovements.id),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('idx_sav_items_voucher').on(t.companyId, t.voucherId)]
);

// ============================================================================
// 19. BARCODE & QR CODE MANAGEMENT
// ============================================================================

export const barcodeRegistry = pgTable(
  'barcode_registry',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    barcodeValue: text('barcode_value').notNull(),
    barcodeFormat: text('barcode_format').notNull(), // EAN13 | EAN8 | CODE128 | QR
    entityType: text('entity_type').notNull(), // SKU | CARTON | BATCH_QR | LOCATION_QR
    productId: uuid('product_id').references(() => products.id),
    unitId: uuid('unit_id').references(() => productUnits.id),
    unitsPerScan: numeric('units_per_scan', { precision: 14, scale: 3 }).notNull().default('1.000'),
    batchId: uuid('batch_id').references(() => stockBatches.id),
    warehouseId: uuid('warehouse_id').references(() => warehouses.id),
    zoneId: uuid('zone_id').references(() => warehouseZones.id),
    binId: uuid('bin_id').references(() => warehouseBins.id),
    packingCartonId: uuid('packing_carton_id').references(() => packingCartons.id),
    qrPayload: jsonb('qr_payload').$type<Record<string, unknown> | null>(),
    labelTitle: text('label_title').notNull(),
    isPrimary: boolean('is_primary').notNull().default(false),
    isActive: boolean('is_active').notNull().default(true),
    printCount: integer('print_count').notNull().default(0),
    lastPrintedAt: timestamp('last_printed_at', { withTimezone: true }),
    createdBy: uuid('created_by').references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_barcode_reg_company_value').on(t.companyId, t.barcodeValue),
    index('idx_barcode_reg_company_product').on(t.companyId, t.productId),
    index('idx_barcode_reg_company_batch').on(t.companyId, t.batchId),
    index('idx_barcode_reg_company_bin').on(t.companyId, t.binId),
    index('idx_barcode_reg_company_type').on(t.companyId, t.entityType, t.isActive),
  ]
);

export const barcodeScanLogs = pgTable(
  'barcode_scan_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    barcodeId: uuid('barcode_id').references(() => barcodeRegistry.id, { onDelete: 'set null' }),
    rawScanCode: text('raw_scan_code').notNull(),
    scanContext: text('scan_context').notNull(), // LOOKUP | PURCHASE_RECEIVING | STOCK_TRANSFER | SALES_PICKING | STOCK_COUNT
    referenceType: text('reference_type'),
    referenceId: uuid('reference_id'),
    warehouseId: uuid('warehouse_id').references(() => warehouses.id),
    productId: uuid('product_id').references(() => products.id),
    batchId: uuid('batch_id').references(() => stockBatches.id),
    binId: uuid('bin_id').references(() => warehouseBins.id),
    scannedQty: numeric('scanned_qty', { precision: 14, scale: 3 }).notNull().default('1.000'),
    validationStatus: text('validation_status').notNull(), // VALID | REJECTED
    validationMessage: text('validation_message').notNull(),
    scannedBy: uuid('scanned_by')
      .references(() => users.id)
      .notNull(),
    scannedAt: timestamp('scanned_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('idx_barcode_scan_logs_ctx').on(t.companyId, t.scanContext, t.scannedAt),
    index('idx_barcode_scan_logs_ref').on(t.companyId, t.referenceType, t.referenceId),
  ]
);

// ============================================================================
// 20. DISTRIBUTOR PORTAL PAYMENTS & ANDROID MOBILE SYNC LOGS
// ============================================================================

export const distributorPayments = pgTable(
  'distributor_payments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id')
      .references(() => branches.id)
      .notNull(),
    distributorId: uuid('distributor_id')
      .references(() => distributors.id)
      .notNull(),
    paymentNumber: text('payment_number').notNull(),
    paymentChannel: text('payment_channel').notNull(), // GATEWAY | IBFT
    gatewayProvider: text('gateway_provider'), // JAZZCASH | EASYPAISA | PAYFAST | 1LINK_CARD
    gatewayMerchantRef: text('gateway_merchant_ref'),
    gatewayTransactionRef: text('gateway_transaction_ref'),
    gatewaySignature: text('gateway_signature'),
    depositAccountId: uuid('deposit_account_id')
      .references(() => accounts.id)
      .notNull(),
    bankName: text('bank_name'),
    senderAccountTitle: text('sender_account_title'),
    senderAccountNo: text('sender_account_no'),
    senderIban: text('sender_iban'),
    ibftTransactionId: text('ibft_transaction_id'),
    transferDate: date('transfer_date').notNull(),
    amount: numeric('amount', { precision: 14, scale: 2 }).notNull(),
    currency: text('currency').notNull().default('PKR'),
    invoiceIds: jsonb('invoice_ids').$type<string[] | null>(),
    proofFileName: text('proof_file_name'),
    proofMimeType: text('proof_mime_type'),
    proofDataBase64: text('proof_data_base64'),
    proofByteSize: integer('proof_byte_size'),
    proofUrl: text('proof_url'),
    notes: text('notes'),
    status: text('status').notNull().default('PENDING_VERIFICATION'), // GATEWAY_PENDING | PENDING_VERIFICATION | CAPTURED | VERIFIED | REJECTED | FAILED
    receiptId: uuid('receipt_id').references(() => receipts.id),
    journalEntryId: uuid('journal_entry_id').references(() => journalEntries.id),
    verifiedBy: uuid('verified_by').references(() => users.id),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    verificationNotes: text('verification_notes'),
    rejectionReason: text('rejection_reason'),
    idempotencyKey: text('idempotency_key'),
    submittedBy: uuid('submitted_by')
      .references(() => users.id)
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_dist_pay_company_num').on(t.companyId, t.paymentNumber),
    uniqueIndex('uq_dist_pay_idem').on(t.companyId, t.idempotencyKey),
    uniqueIndex('uq_dist_pay_ibft_tid').on(t.companyId, t.ibftTransactionId),
    uniqueIndex('uq_dist_pay_gw_ref').on(t.companyId, t.gatewayMerchantRef),
    index('idx_dist_pay_dist_status').on(t.companyId, t.distributorId, t.status),
  ]
);

export const mobileSyncLogs = pgTable(
  'mobile_sync_logs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    companyId: uuid('company_id')
      .references(() => companies.id)
      .notNull(),
    branchId: uuid('branch_id').references(() => branches.id),
    salesmanId: uuid('salesman_id').references(() => salesmen.id),
    userId: uuid('user_id')
      .references(() => users.id)
      .notNull(),
    syncBatchId: text('sync_batch_id').notNull(),
    deviceId: text('device_id'),
    appVersion: text('app_version'),
    syncType: text('sync_type').notNull(), // BUNDLE_PULL | BATCH_PUSH | OFFLINE_ORDER | OFFLINE_COLLECTION | OFFLINE_VISIT | GPS_UPDATE
    status: text('status').notNull(), // COMPLETED | PARTIAL_CONFLICT | FAILED
    totalItems: integer('total_items').notNull().default(0),
    syncedCount: integer('synced_count').notNull().default(0),
    deduplicatedCount: integer('deduplicated_count').notNull().default(0),
    conflictCount: integer('conflict_count').notNull().default(0),
    rejectedCount: integer('rejected_count').notNull().default(0),
    retryCount: integer('retry_count').notNull().default(0),
    itemResults: jsonb('item_results').$type<Record<string, unknown>[] | null>(),
    clientSyncedAt: timestamp('client_synced_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('uq_mobile_sync_company_batch').on(t.companyId, t.syncBatchId),
    index('idx_mobile_sync_salesman_dt').on(t.companyId, t.salesmanId, t.createdAt),
  ]
);
