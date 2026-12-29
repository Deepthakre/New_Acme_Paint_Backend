import { Router } from 'express';
import * as ctrl from '../controllers/dashboard.controller';
import { requireAuth, requireRole } from '../middleware/auth';
import { validate } from '../middleware/validate';
import { salesAnalyticsQuerySchema } from '../validators/dashboard.validators';

const router = Router();

router.get('/stats', requireAuth, requireRole('admin', 'warehouse'), ctrl.getDashboardStats);
router.get('/manufacturer-tracking', requireAuth, requireRole('admin'), ctrl.getManufacturerTracking);
router.get('/sales-analytics', requireAuth, requireRole('admin'), validate({ query: salesAnalyticsQuerySchema }), ctrl.getSalesAnalytics);

export default router;
