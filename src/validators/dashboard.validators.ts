import { z } from 'zod';

export const salesAnalyticsQuerySchema = z.object({
  period: z.enum(['today', 'weekly', 'monthly', 'yearly']).default('monthly'),
  product: z.string().trim().max(120).optional().default(''),
});
