import { getBrowserApiEndpoint } from './browserApiEndpoints';

const apiUrl = (import.meta.env.VITE_ADMIN_API_URL ?? 'http://127.0.0.1:4001').replace(/\/+$/, '');
const requestIdPattern = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/;
const operationAreas = new Set(['auth', 'ai', 'feedback', 'operations', 'items', 'stores', 'discovery']);
const responseStartTimes = new WeakMap<Response, number>();

type Failure = ({ kind: 'http'; status: number } | { kind: 'timeout' | 'network' | 'invalid_response' }) & { requestId?: string };

function getOperation(path: string): string {
  const [, area] = /^\/(?:admin\/)?([^/?]+)/.exec(path) ?? [];
  if (area?.startsWith('front-page-')) return 'front-page';
  return operationAreas.has(area) ? area : 'other';
}

function report(path: string, init: RequestInit | undefined, startedAt: number, failure: Failure): void {
  const body = JSON.stringify({
    operation: getOperation(path), method: (init?.method ?? 'GET').toUpperCase(), ...failure,
    endpoint: getBrowserApiEndpoint(path), durationMs: Math.round(performance.now() - startedAt)
  });
  void Promise.resolve().then(() => fetch(`${apiUrl}/client-errors`, {
    body,
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    keepalive: true,
    method: 'POST'
  })).catch(() => undefined);
}

function getRequestId(response?: Response): string | undefined {
  const requestId = response?.headers?.get('X-Request-Id');
  return requestId && requestIdPattern.test(requestId) ? requestId : undefined;
}

function reportError(path: string, init: RequestInit | undefined, startedAt: number, error: unknown, response?: Response): void {
  const name = init?.signal?.reason?.name ?? (error instanceof Error ? error.name : undefined);
  if (name === 'TimeoutError') report(path, init, startedAt, { kind: 'timeout', requestId: getRequestId(response) });
  else if (name !== 'AbortError' && !init?.signal?.aborted) {
    report(path, init, startedAt, { kind: name === 'SyntaxError' ? 'invalid_response' : 'network', requestId: getRequestId(response) });
  }
}

export async function fetchAdminApi(path: string, init?: RequestInit): Promise<Response> {
  const normalizedPath = `/${path.replace(/^\/+/, '')}`;
  const startedAt = performance.now();
  let response: Response;
  try {
    response = await fetch(adminApiUrl(normalizedPath), { credentials: 'include', ...init });
  } catch (error) {
    reportError(normalizedPath, init, startedAt, error);
    throw error;
  }

  responseStartTimes.set(response, startedAt);
  if (response.status >= 400 && response.status <= 599) {
    report(normalizedPath, init, startedAt, { kind: 'http', status: response.status, requestId: getRequestId(response) });
  }
  return response;
}

export function adminApiUrl(path: string): string {
  return apiUrl + '/' + path.replace(/^\/+/, '');
}

export async function readAdminResponse<T>(path: string, response: Response, read: () => Promise<T>, init?: RequestInit): Promise<T> {
  const startedAt = responseStartTimes.get(response) ?? performance.now();
  try {
    return await read();
  } catch (error) {
    if (response.ok) reportError(`/${path.replace(/^\/+/, '')}`, init, startedAt, error, response);
    throw error;
  }
}
