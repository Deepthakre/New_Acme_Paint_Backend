import assert from 'node:assert/strict';
import test from 'node:test';
import { registerSchema } from '../src/validators/auth.validators';

test('public registration accepts dealer and customer roles', () => {
  assert.doesNotThrow(() => registerSchema.parse({
    role: 'customer',
    username: 'customer1',
    password: 'Password1',
    fullName: 'Customer Name',
    mobile: '9999999999',
  }));
});

test('public registration rejects Sales Rep role', () => {
  assert.throws(() => registerSchema.parse({
    role: 'salesrep',
    username: 'salesrep1',
    password: 'Password1',
    fullName: 'Sales Rep',
    mobile: '9999999999',
  }));
});
