import { fetchAdminApi, readAdminResponse } from './apiFetch';
import type { AdminRecord, StoreInput } from './client';

export type StoreProfileDetection = {
  ai_used: boolean;
  profile: Omit<StoreInput, 'active' | 'discovery_active' | 'status' | 'update_active'>;
  unresolved_fields: string[];
};

export type StoreItemStatistics = {
  total_items: number;
  boardgame_true_confirmed_true: number;
  boardgame_true_confirmed_false: number;
  boardgame_false_confirmed_true: number;
  boardgame_false_confirmed_false: number;
  confirmed_boardgame_listed: number;
  confirmed_boardgame_pending: number;
  confirmed_boardgame_rejected: number;
};

export const storeStatisticsApi = {
  getItemStatistics: async (storeId: string, signal?: AbortSignal): Promise<StoreItemStatistics> => {
    const path = `/stores/${encodeURIComponent(storeId)}/item-statistics`;
    const response = await fetchAdminApi(path, {
      method: 'GET',
      signal
    });
    return readResponse<StoreItemStatistics>(path, response, { signal });
  }
};

export const storeCreationApi = {
  createStore: (input: StoreInput) => sendJson<AdminRecord>('/stores', input),
  detectStoreProfile: (websiteUrl: string) =>
    sendJson<StoreProfileDetection>('/admin/store-profile-detections', { website_url: websiteUrl })
};

async function sendJson<T>(path: string, body: unknown): Promise<T> {
  const response = await fetchAdminApi(path, {
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
    method: 'POST'
  });
  return readResponse<T>(path, response, { method: 'POST' });
}

async function readResponse<T>(path: string, response: Response, init?: RequestInit): Promise<T> {
  const payload = (await readAdminResponse(path, response, () => response.json(), init).catch(() => ({}))) as {
    data?: T;
    error?: { message?: string };
  };
  if (!response.ok) {
    throw new Error(payload.error?.message || `Request failed with status ${response.status}`);
  }
  if (!('data' in payload)) {
    throw new Error('Invalid API response: data is required');
  }
  return payload.data as T;
}
