import { Router } from 'express';
import { z } from 'zod';
import { AuthRequest, requirePermission } from '../../middleware/auth.ts';
import { computeBiOverview, computeCompanyComparison } from '../services/bi-analytics.service.ts';
import { computeBiForecasting } from '../services/bi-forecasting.service.ts';
import { HttpError, sendRouteError } from '../services/tenant-guard.ts';

const router = Router();

const biOverviewQuerySchema = z.object({
  fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  branchId: z.string().uuid().optional(),
  regionId: z.string().uuid().optional(),
  distributorId: z.string().uuid().optional(),
  salesmanId: z.string().uuid().optional(),
  brandId: z.string().uuid().optional(),
  deadStockDays: z.coerce.number().int().min(15).max(365).optional(),
  expiryHorizonDays: z.coerce.number().int().min(15).max(365).optional(),
});

const biForecastQuerySchema = biOverviewQuerySchema.extend({
  horizonMonths: z.coerce.number().int().min(1).max(12).optional(),
  lookbackMonths: z.coerce.number().int().min(6).max(24).optional(),
});

const companyCompQuerySchema = z.object({
  fromDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  toDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

function parseQuery<T>(schema: z.ZodSchema<T>, raw: Record<string, any>): T {
  const cleaned: Record<string, any> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      cleaned[k] = v;
    }
  }
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    throw new HttpError(
      400,
      parsed.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; ')
    );
  }
  return parsed.data;
}

router.get('/bi/overview', requirePermission('bi_analytics', 'view'), async (req, res) => {
  try {
    const query = parseQuery(biOverviewQuerySchema, req.query);
    const data = await computeBiOverview((req as AuthRequest).tenant!, query);
    return res.json(data);
  } catch (err) {
    return sendRouteError(res, err, 'Failed to compute BI overview analytics.', 500);
  }
});

router.get('/bi/forecasting', requirePermission('bi_analytics', 'view'), async (req, res) => {
  try {
    const query = parseQuery(biForecastQuerySchema, req.query);
    const data = await computeBiForecasting((req as AuthRequest).tenant!, query);
    return res.json(data);
  } catch (err) {
    return sendRouteError(res, err, 'Failed to compute BI forecasting analytics.', 500);
  }
});

router.get('/bi/company-comparison', requirePermission('bi_analytics', 'view'), async (req, res) => {
  try {
    const query = parseQuery(companyCompQuerySchema, req.query);
    const data = await computeCompanyComparison((req as AuthRequest).tenant!, query);
    return res.json(data);
  } catch (err) {
    return sendRouteError(res, err, 'Failed to compute multi-company comparison.', 500);
  }
});

export default router;
