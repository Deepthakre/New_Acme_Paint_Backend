import { Router } from 'express';
import * as ctrl from '../controllers/auth.controller';
import { validate } from '../middleware/validate';
import { loginSchema, registerSchema, salesRepDealerRegistrationSchema, salesRepRegistrationSchema } from '../validators/auth.validators';
import { loginRateLimiter, registerRateLimiter } from '../middleware/rateLimiters';
import { requireAuth, requireRole, enforceOwnDealer } from '../middleware/auth';

const router = Router();

// Rate-limited, per the brief: brute-force protection on the login page.
router.post('/login', loginRateLimiter, validate({ body: loginSchema }), ctrl.login);
router.post('/register', registerRateLimiter, validate({ body: registerSchema }), ctrl.register);
router.post(
  '/salesreps',
  requireAuth,
  requireRole('admin'),
  registerRateLimiter,
  validate({ body: salesRepRegistrationSchema }),
  ctrl.registerSalesRep
);
router.post(
  '/salesrep/dealers',
  requireAuth,
  requireRole('salesrep'),
  registerRateLimiter,
  validate({ body: salesRepDealerRegistrationSchema }),
  ctrl.registerDealerForSalesRep
);
router.post('/refresh', ctrl.refresh);
router.post('/logout', ctrl.logout);
router.get('/me', requireAuth, ctrl.me);

router.get('/dealers/known-names', requireAuth, requireRole('admin', 'warehouse', 'salesrep'), ctrl.listKnownDealerNames);
router.get(
  '/dealers/:name/profile',
  requireAuth,
  requireRole('admin', 'warehouse', 'dealer', 'salesrep'),
  enforceOwnDealer('params', 'name'),
  ctrl.getDealerProfile
);
router.get('/salesreps/:name', requireAuth, requireRole('admin'), ctrl.getSalesRep);

export default router;
