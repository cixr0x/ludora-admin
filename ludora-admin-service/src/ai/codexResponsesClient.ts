import OpenAI from 'openai';
import { APIConnectionError, APIConnectionTimeoutError, APIError, APIUserAbortError } from 'openai/core/error';

import { isOutboundTimeout, logOutboundFailure } from '../apiErrorLogging.js';

export type CodexResponsesClientOptions = {
  baseURL: string;
};

export type OpenAiResponsesClient = {
  create: OpenAI['responses']['create'];
};

export function createCodexResponsesClient(options: CodexResponsesClientOptions): OpenAiResponsesClient {
  const responses = new OpenAI({ apiKey: 'codexapi-local', baseURL: options.baseURL, maxRetries: 0 }).responses;
  return {
    // Keep the SDK's original APIPromise and the overloads for streamed and non-streamed responses.
    create: new Proxy(responses.create.bind(responses), {
      apply(create, receiver, args) {
        const startedAt = performance.now();
        const result: ReturnType<typeof create> = Reflect.apply(create, receiver, args);
        void result.catch((error: unknown) => {
          if (error instanceof APIUserAbortError || (error instanceof Error && error.name === 'AbortError')) return;
          const status = error instanceof APIError ? error.status : undefined;
          const providerId = error instanceof APIError ? error.headers?.get('x-request-id') : null;
          const timedOut = error instanceof APIConnectionTimeoutError || isOutboundTimeout(error) ||
            (error instanceof APIConnectionError && isOutboundTimeout(error.cause));
          const network = error instanceof APIConnectionError || error instanceof TypeError;
          const kind = timedOut ? 'timeout' : network ? 'network' : status !== undefined ? 'http' : 'invalid_response';
          logOutboundFailure({
            provider: 'codexapi', operation: 'responses', attempt: 1, kind, status, startedAt,
            providerRequestId: providerId && /^call_[0-9a-f]{32}$/.test(providerId) ? providerId : undefined
          });
        });
        return result;
      }
    })
  };
}
