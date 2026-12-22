import type { Interactions } from '@google/genai';

import type { UnifiedChatResponse } from '../../types/unified';
import { normalizeInteractionsUsage } from '../../utils/usage-normalizer';
import { interactionsFailure, interactionsFinishReason } from './status';
import { tagInteractionsSignature } from './thought-signature';

/** Complete (non-streaming) interaction → unified response. */
export function transformInteractionsResponse(
  interaction: Interactions.Interaction
): UnifiedChatResponse {
  let content = '';
  let reasoning = '';
  let signature: string | undefined;
  const toolCalls: NonNullable<UnifiedChatResponse['tool_calls']> = [];

  for (const step of interaction.steps ?? []) {
    if (step.type === 'thought') {
      for (const part of step.summary ?? []) if (part.type === 'text') reasoning += part.text;
      if (step.signature) signature = tagInteractionsSignature(step.signature);
    } else if (step.type === 'model_output') {
      for (const part of step.content ?? []) if (part.type === 'text') content += part.text;
    } else if (step.type === 'function_call') {
      toolCalls.push({
        id: step.id,
        type: 'function',
        function: { name: step.name, arguments: JSON.stringify(step.arguments ?? {}) },
        ...(toolCalls.length === 0 && signature ? { thought_signature: signature } : {}),
      });
    }
  }

  const finishReason = interactionsFinishReason(interaction.status, toolCalls.length > 0);
  return {
    id: interaction.id,
    model: interaction.model ?? '',
    content: content || null,
    reasoning_content: reasoning || null,
    thinking: signature ? { content: reasoning, signature } : undefined,
    tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
    finishReason: finishReason ?? 'error',
    usage: interaction.usage ? normalizeInteractionsUsage(interaction.usage) : undefined,
    clientError: finishReason
      ? undefined
      : interactionsFailure(
          interaction.errors?.[0]?.message ??
            `Google interaction ended with status '${interaction.status}'`,
          interaction.errors?.[0]?.code
        ),
  };
}
