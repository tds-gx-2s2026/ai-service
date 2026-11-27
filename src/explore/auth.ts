import { observedFetch } from '../observability/http.js';
import { readJson, record } from './http.js';
import { ServiceError } from './types.js';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Same delegation as Post: Identity verifies JWT signature, expiration and session.
// Never distribute JWT_SECRET to ai-service or trust client-provided user headers.
export function createAuthenticator(identityUrl: string, fetcher = fetch) {
  return async (authorization: string | undefined, signal: AbortSignal): Promise<string> => {
    if (!authorization || !/^Bearer [^\s,]+$/i.test(authorization) || authorization.length > 8192) {
      throw new ServiceError(401, 'invalid_token');
    }
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    try {
      const response = await observedFetch(fetcher, 'Identity', `${identityUrl}/auth/validate`, {
        method: 'POST', redirect: 'error', signal: timeout, headers: { authorization },
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new ServiceError(response.status === 401 ? 401 : 503, response.status === 401 ? 'invalid_token' : 'identity_unavailable');
      }
      const data = await readJson(response, timeout, 4096);
      if (!record(data) || typeof data.sub !== 'string' || !UUID.test(data.sub) ||
          typeof data.sid !== 'string' || !UUID.test(data.sid) ||
          !['USER', 'MODERATOR', 'SUPERADMIN'].includes(String(data.role))) {
        throw new ServiceError(503, 'identity_unavailable');
      }
      return data.sub;
    } catch (error) {
      // A request cancelled by drain/disconnect keeps its own reason (e.g. draining), not identity_unavailable.
      if (signal.aborted) throw signal.reason;
      if (error instanceof ServiceError && error.status === 401) throw error;
      throw new ServiceError(503, 'identity_unavailable');
    }
  };
}
