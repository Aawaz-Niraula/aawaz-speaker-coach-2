import { DailyQuotaError, GuestLimitError, IdentityError, QuotaUnavailableError, consumeUsage, dailyQuotaResponse, guestLimitResponse, identityErrorResponse, quotaUnavailableResponse, resolveIdentity } from '@/lib/app-user';
import { checkRateLimit, getClientKey } from '@/lib/rate-limit';

type Limits = {
  /** Daily quota name in DAILY_LIMITS. */
  action: string;
  perUser: { count: number; windowMs: number };
  global: { count: number; windowMs: number };
};

/**
 * The checks every live voice route runs before it spends money: an account
 * (a conversation is dozens of calls, far past a guest's three free uses),
 * the in-memory rate limits, then the daily quota. Returns a response to send
 * back when the request must stop there.
 */
export async function passVoiceGate(req: Request, limits: Limits): Promise<Response | null> {
  try {
    const identity = await resolveIdentity(req);
    if (identity.isGuest) return guestLimitResponse();

    const rate = checkRateLimit(`${limits.action}:${getClientKey(req, identity.userId)}`, limits.perUser.count, limits.perUser.windowMs);
    if (!rate.allowed) {
      return Response.json(
        { error: 'You are going a little fast. Give it a moment.' },
        { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } },
      );
    }
    const global = checkRateLimit(`global:${limits.action}`, limits.global.count, limits.global.windowMs);
    if (!global.allowed) {
      return Response.json(
        { error: 'The voice coach is busy right now. Try again in a moment.' },
        { status: 429, headers: { 'Retry-After': String(global.retryAfterSeconds) } },
      );
    }

    await consumeUsage(req, identity, limits.action);
    return null;
  } catch (error) {
    if (error instanceof QuotaUnavailableError) return quotaUnavailableResponse();
    if (error instanceof DailyQuotaError) return dailyQuotaResponse();
    if (error instanceof GuestLimitError) return guestLimitResponse();
    if (error instanceof IdentityError) return identityErrorResponse();
    throw error;
  }
}
