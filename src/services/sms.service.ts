import { env } from '../config/env';
import { logger } from '../utils/logger';
import { ApiError } from '../utils/ApiError';

const DIOTP_API_URL = 'https://api-diotp.diorbit.com/v1';
const DIOTP_TIMEOUT_MS = 10_000;

type OtpAction = 'send' | 'verify';

interface DiOtpError {
  error?: {
    code?: string;
    request_id?: string;
  };
}

interface DiOtpSendResponse {
  request_id?: string;
  channel?: string;
  expires_at?: string;
}

interface DiOtpVerifyResponse {
  request_id?: string;
  verified?: boolean;
}

function failureFor(action: OtpAction, status: number, code?: string): ApiError {
  if (action === 'verify') {
    if (code === 'invalid_code') return ApiError.badRequest('Incorrect OTP. Please check the code and try again.');
    if (code === 'expired' || code === 'not_pending') return ApiError.badRequest('OTP expired or no longer active. Please request a new OTP.');
    if (code === 'too_many_attempts') return ApiError.tooMany('Too many incorrect OTP attempts. Please request a new OTP.');
    if (code === 'already_verified') return ApiError.conflict('This OTP has already been verified. Please request a new one.');
    if (code === 'not_found') return ApiError.badRequest('OTP verification could not be matched. Please request a new OTP.');
  } else {
    if (code === 'trial_restricted') return ApiError.forbidden('DiOTP test mode can send OTPs only to the mobile number verified on your DiOTP account.');
    if (code === 'trial_used_up' || code === 'test_limit') return ApiError.serviceUnavailable('DiOTP test-message allowance is exhausted. Enable live sending in your DiOTP account.');
    if (code === 'insufficient_balance') return ApiError.serviceUnavailable('DiOTP wallet balance is too low to send an OTP.');
    if (code === 'account_suspended') return ApiError.serviceUnavailable('DiOTP has paused sending for this account. Contact DiOTP support.');
    if (code === 'template_not_approved' || code === 'template_not_available') {
      return ApiError.serviceUnavailable('DiOTP could not use the shared OTP template. Contact DiOTP support.');
    }
    if (code === 'resend_cooldown') return ApiError.tooMany('Please wait before requesting another OTP.');
    if (code === 'phone_hourly_limit' || code === 'phone_daily_limit') {
      return ApiError.tooMany('This mobile number has reached its OTP limit. Please try again later.');
    }
    if (code === 'api_key_minute_limit' || code === 'rate_limited') {
      return ApiError.tooMany('OTP requests are temporarily busy. Please try again shortly.');
    }
  }

  if (status === 401) return ApiError.serviceUnavailable('DiOTP authentication failed. Check the backend DIOTP_API_KEY.');
  if (status === 422) return ApiError.badRequest('DiOTP rejected the request. Check the mobile number and OTP request details.');
  return ApiError.serviceUnavailable(
    action === 'verify'
      ? 'Could not verify the OTP right now. Please try again later.'
      : 'Could not send the OTP right now. Please try again later.'
  );
}

function getApiKey(): string {
  const key = env.DIOTP_API_KEY;
  if (!key) throw ApiError.serviceUnavailable('OTP delivery is not configured. Set DIOTP_API_KEY in the backend environment.');
  return key;
}

async function diOtpRequest<T>(
  action: OtpAction,
  body: Record<string, string | number>,
  idempotencyKey?: string
): Promise<T> {
  const apiKey = getApiKey();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DIOTP_TIMEOUT_MS);
  let response: Response;

  try {
    response = await fetch(`${DIOTP_API_URL}/otp/${action}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    const timedOut = controller.signal.aborted;
    logger.error('DiOTP request failed.', {
      action,
      reason: timedOut ? 'timeout' : 'network-error',
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    throw ApiError.serviceUnavailable(
      timedOut
        ? 'The OTP provider timed out. Please wait before trying again.'
        : 'Could not connect to the OTP provider. Please try again later.'
    );
  } finally {
    clearTimeout(timeout);
  }

  let result: T | DiOtpError;
  try {
    result = await response.json() as T | DiOtpError;
  } catch {
    logger.error('DiOTP returned an invalid response.', { action, httpStatus: response.status });
    throw failureFor(action, response.status);
  }

  if (!response.ok) {
    const providerError = result as DiOtpError;
    const code = providerError.error?.code;
    const requestId = providerError.error?.request_id;
    logger.warn('DiOTP rejected an OTP request.', { action, httpStatus: response.status, providerCode: code, requestId });
    throw failureFor(action, response.status, code);
  }

  return result as T;
}

export async function sendDiOtp(mobile: string, idempotencyKey: string): Promise<{ requestId: string; expiresAt: Date }> {
  const result = await diOtpRequest<DiOtpSendResponse>(
    'send',
    { to: mobile, country_code: 91, channel: 'sms', purpose: 'login' },
    idempotencyKey
  );
  const expiresAt = result.expires_at ? new Date(result.expires_at) : null;
  if (!result.request_id || result.channel !== 'sms' || !expiresAt || Number.isNaN(expiresAt.getTime())) {
    logger.error('DiOTP returned an incomplete send response.', { hasRequestId: Boolean(result.request_id), channel: result.channel });
    throw ApiError.serviceUnavailable('The OTP provider returned an invalid response. Please try again.');
  }
  return { requestId: result.request_id, expiresAt };
}

export async function verifyDiOtp(requestId: string, code: string): Promise<void> {
  const result = await diOtpRequest<DiOtpVerifyResponse>('verify', { request_id: requestId, code });
  if (result.verified !== true || result.request_id !== requestId) {
    logger.error('DiOTP returned an incomplete verify response.');
    throw ApiError.serviceUnavailable('The OTP provider could not confirm the verification. Please try again.');
  }
}
