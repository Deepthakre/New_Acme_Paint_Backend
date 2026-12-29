import { z } from 'zod';
import { roleEnum } from './common.validators';

// Strong password policy: min 8 chars, at least one letter and one number.
// This is enforced server-side regardless of what the frontend form allows.
const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters.')
  .max(128)
  .regex(/[A-Za-z]/, 'Password must contain at least one letter.')
  .regex(/[0-9]/, 'Password must contain at least one number.');

const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Username must be at least 3 characters.')
  .max(40)
  .regex(/^[a-z0-9._-]+$/i, 'Username can only contain letters, numbers, dots, underscores and hyphens.');
const mobileSchema = z.string().trim().regex(/^\d{10}$/, 'Mobile number must be 10 digits.');

export const loginSchema = z.object({
  username: z.string().trim().min(1).max(40),
  password: z.string().min(1).max(128),
  role: roleEnum,
});

export const registerSchema = z
  .object({
    role: z.enum(['dealer', 'customer']),
    username: usernameSchema,
    password: passwordSchema,
    businessName: z.string().trim().max(150).optional(),
    owner: z.string().trim().max(120).optional(),
    fullName: z.string().trim().max(120).optional(),
    mobile: mobileSchema.optional(),
    address: z.string().trim().max(300).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.role === 'dealer' && !data.businessName) {
      ctx.addIssue({ code: 'custom', message: 'Business name is required for dealer accounts.', path: ['businessName'] });
    }
    if (data.role === 'customer' && !data.fullName) {
      ctx.addIssue({ code: 'custom', message: 'Full name is required.', path: ['fullName'] });
    }
  });

export const salesRepRegistrationSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
  fullName: z.string().trim().min(1, 'Full name is required.').max(120),
  mobile: mobileSchema,
});

export const salesRepDealerRegistrationSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
  businessName: z.string().trim().min(1, 'Business name is required.').max(150),
  owner: z.string().trim().min(1, 'Owner name is required.').max(120),
  mobile: mobileSchema,
  address: z.string().trim().min(1, 'Business address is required.').max(300),
});
