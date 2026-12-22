import type { Interactions } from '@google/genai';

/**
 * Rebuild one interaction object from a raw response body, streamed or not, for
 * usage records and debug traces. Returns null when nothing usable arrived.
 */
export function reconstructInteraction(rawBody: string): Record<string, unknown> | null {
  const trimmed = rawBody.trim();
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }

  const interaction: Record<string, unknown> = {};
  const steps: Record<string, any>[] = [];
  const argumentText = new Map<number, string>();

  for (const line of rawBody.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    let event: Interactions.InteractionSSEEvent;
    try {
      event = JSON.parse(line.slice(5));
    } catch {
      continue; // `[DONE]` or a frame cut off by a disconnect
    }
    switch (event.event_type) {
      case 'interaction.created':
      case 'interaction.completed':
        Object.assign(interaction, event.interaction);
        break;
      case 'step.start':
        steps[event.index] = { ...event.step };
        break;
      case 'step.delta':
        applyDelta(steps[event.index], event.index, event.delta, argumentText);
        break;
      case 'error':
        Object.assign(interaction, { status: 'failed', error: event.error });
        break;
    }
  }

  for (const [index, text] of argumentText) {
    try {
      steps[index]!.arguments = JSON.parse(text);
    } catch {
      steps[index]!.arguments = text;
    }
  }
  const received = steps.filter(Boolean);
  if (Object.keys(interaction).length === 0 && received.length === 0) return null;
  return { ...interaction, ...(received.length > 0 ? { steps: received } : {}) };
}

function applyDelta(
  step: Record<string, any> | undefined,
  index: number,
  delta: Interactions.StepDelta['delta'],
  argumentText: Map<number, string>
): void {
  if (!step) return;
  const appendText = (field: 'content' | 'summary', text: string) => {
    step[field] = [{ type: 'text', text: (step[field]?.[0]?.text ?? '') + text }];
  };
  if (delta.type === 'text') appendText('content', delta.text ?? '');
  else if (delta.type === 'thought_summary' && delta.content?.type === 'text') {
    appendText('summary', delta.content.text ?? '');
  } else if (delta.type === 'thought_signature') {
    step.signature = (step.signature ?? '') + (delta.signature ?? '');
  } else if (delta.type === 'arguments_delta') {
    argumentText.set(index, (argumentText.get(index) ?? '') + (delta.arguments ?? ''));
  }
}
