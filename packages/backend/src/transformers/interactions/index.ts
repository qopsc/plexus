import type { Transformer } from '../../types/transformer';
import type { UnifiedChatRequest, UnifiedChatResponse } from '../../types/unified';
import { normalizeInteractionsUsage } from '../../utils/usage-normalizer';
import { buildInteractionsRequest } from './request-builder';
import { transformInteractionsResponse } from './response-transformer';
import { transformInteractionsStream } from './stream-transformer';

/**
 * Google's Interactions API, as an upstream only: it serves the Google AI Ultra
 * plan. Plexus exposes no Interactions endpoint, so the client-facing half of
 * the interface is not supported.
 */
export class InteractionsTransformer implements Transformer {
  readonly name = 'interactions';
  readonly defaultEndpoint = '/interactions:createPerUserQuota';

  async parseRequest(): Promise<UnifiedChatRequest> {
    throw new Error('The Interactions API is not supported as a client format.');
  }

  async transformRequest(request: UnifiedChatRequest) {
    return buildInteractionsRequest(request);
  }

  async transformResponse(response: any): Promise<UnifiedChatResponse> {
    return transformInteractionsResponse(response);
  }

  async formatResponse(): Promise<never> {
    throw new Error('The Interactions API is not supported as a client format.');
  }

  transformStream(stream: ReadableStream): ReadableStream {
    return transformInteractionsStream(stream);
  }

  extractUsage(eventData: string) {
    try {
      const usage = JSON.parse(eventData)?.interaction?.usage;
      return usage ? normalizeInteractionsUsage(usage) : undefined;
    } catch {
      return undefined;
    }
  }
}
