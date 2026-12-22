import type { UnifiedClientError } from '../../types/unified';

/** Interaction status → unified finish reason; undefined when the turn failed. */
export function interactionsFinishReason(
  status: string | undefined,
  hasToolCalls: boolean
): string | undefined {
  switch (status) {
    case 'completed':
      return hasToolCalls ? 'tool_calls' : 'stop';
    case 'requires_action':
      return 'tool_calls';
    case 'incomplete':
      return 'length';
    default:
      return undefined;
  }
}

export function interactionsFailure(message: string, code?: string): UnifiedClientError {
  return { statusCode: 502, code: code || 'upstream_error', message };
}
