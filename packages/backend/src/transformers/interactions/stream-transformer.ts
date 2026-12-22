import type { Interactions } from '@google/genai';
import { createParser } from 'eventsource-parser';

import type { StreamBlockEventType, UnifiedChatStreamChunk } from '../../types/unified';
import { logger } from '../../utils/logger';
import { normalizeInteractionsUsage } from '../../utils/usage-normalizer';
import { interactionsFailure, interactionsFinishReason } from './status';
import { tagInteractionsSignature } from './thought-signature';

type OpenStep =
  | { kind: 'thinking'; signature: string }
  | { kind: 'text' }
  | { kind: 'toolcall'; toolIndex: number; arguments: unknown; streamedArguments: boolean };

/**
 * Interactions SSE → unified chunks. Steps arrive as `step.start`,
 * `step.delta` and `step.stop`; `interaction.completed` ends the turn. A
 * stream that closes before that was cut off and is reported as an error.
 */
export function transformInteractionsStream(stream: ReadableStream): ReadableStream {
  const decoder = new TextDecoder();
  const steps = new Map<number, OpenStep>();
  let id = '';
  let model = '';
  let started = false;
  let finished = false;
  let toolCalls = 0;
  let signature: string | undefined;
  let emit: (chunk: UnifiedChatStreamChunk) => void;

  const send = (
    event: StreamBlockEventType | undefined,
    delta: UnifiedChatStreamChunk['delta'] = {},
    extra: Partial<UnifiedChatStreamChunk> = {}
  ) => emit({ id, model, created: Date.now(), ...(event ? { event } : {}), delta, ...extra });

  const fail = (message: string, code?: string) => {
    finished = true;
    send('error', {}, { error: interactionsFailure(message, code) });
  };

  const start = () => {
    if (started) return;
    started = true;
    send('message_start', { role: 'assistant' });
  };

  const sendText = (text: string | undefined) => {
    if (text) send('text_delta', { role: 'assistant', content: text });
  };
  const sendThinking = (text: string | undefined) => {
    if (text) send('thinking_delta', { role: 'assistant', reasoning_content: text });
  };

  const startStep = (index: number, step: Interactions.Step) => {
    if (step.type === 'thought') {
      steps.set(index, { kind: 'thinking', signature: step.signature ?? '' });
      send('thinking_start', { role: 'assistant' });
      for (const part of step.summary ?? []) if (part.type === 'text') sendThinking(part.text);
    } else if (step.type === 'model_output') {
      steps.set(index, { kind: 'text' });
      send('text_start', { role: 'assistant' });
      for (const part of step.content ?? []) if (part.type === 'text') sendText(part.text);
    } else if (step.type === 'function_call') {
      const toolIndex = toolCalls++;
      steps.set(index, {
        kind: 'toolcall',
        toolIndex,
        arguments: step.arguments,
        streamedArguments: false,
      });
      send('toolcall_start', { role: 'assistant' });
      send('toolcall_delta', {
        role: 'assistant',
        tool_calls: [
          {
            index: toolIndex,
            id: step.id,
            type: 'function',
            function: { name: step.name, arguments: '' },
            ...(toolIndex === 0 && signature ? { thought_signature: signature } : {}),
          },
        ],
      });
    }
  };

  const sendArguments = (toolIndex: number, args: string) =>
    send('toolcall_delta', { tool_calls: [{ index: toolIndex, function: { arguments: args } }] });

  const stepDelta = (index: number, delta: Interactions.StepDelta['delta']) => {
    const step = steps.get(index);
    if (!step) return;
    if (delta.type === 'text' && step.kind === 'text') {
      sendText(delta.text);
    } else if (delta.type === 'thought_summary' && step.kind === 'thinking') {
      if (delta.content?.type === 'text') sendThinking(delta.content.text);
    } else if (delta.type === 'thought_signature' && step.kind === 'thinking') {
      step.signature += delta.signature ?? '';
    } else if (delta.type === 'arguments_delta' && step.kind === 'toolcall' && delta.arguments) {
      step.streamedArguments = true;
      sendArguments(step.toolIndex, delta.arguments);
    }
  };

  const stopStep = (index: number) => {
    const step = steps.get(index);
    if (!step) return;
    steps.delete(index);
    if (step.kind === 'thinking' && step.signature) {
      signature = tagInteractionsSignature(step.signature);
      send('thinking_delta', { role: 'assistant', thinking: { signature } });
    } else if (step.kind === 'toolcall' && !step.streamedArguments) {
      sendArguments(step.toolIndex, JSON.stringify(step.arguments ?? {}));
    }
    send(`${step.kind}_end`);
  };

  const handle = (event: Interactions.InteractionSSEEvent) => {
    switch (event.event_type) {
      case 'interaction.created':
        id = event.interaction.id || id;
        model = event.interaction.model || model;
        start();
        break;
      case 'step.start':
        start();
        startStep(event.index, event.step);
        break;
      case 'step.delta':
        stepDelta(event.index, event.delta);
        break;
      case 'step.stop':
        stopStep(event.index);
        break;
      case 'interaction.completed': {
        const { interaction } = event;
        id = interaction.id || id;
        model = interaction.model || model;
        start();
        for (const index of [...steps.keys()]) stopStep(index);
        const finishReason = interactionsFinishReason(interaction.status, toolCalls > 0);
        if (!finishReason) {
          fail(`Google interaction ended with status '${interaction.status}'`);
          break;
        }
        finished = true;
        send(
          undefined,
          {},
          {
            finish_reason: finishReason,
            ...(interaction.usage ? { usage: normalizeInteractionsUsage(interaction.usage) } : {}),
          }
        );
        break;
      }
      case 'error':
        fail(event.error?.message ?? 'Google stream error', event.error?.code);
        break;
    }
  };

  const parser = createParser({
    onEvent: ({ data }) => {
      if (finished || !data || data === '[DONE]') return;
      let event: Interactions.InteractionSSEEvent;
      try {
        event = JSON.parse(data);
      } catch (error) {
        logger.error('Error parsing Interactions stream event', error);
        fail('Google sent an unreadable stream event');
        return;
      }
      handle(event);
    },
  });

  return stream.pipeThrough(
    new TransformStream({
      start(controller) {
        emit = (chunk) => controller.enqueue(chunk);
      },
      transform(chunk) {
        parser.feed(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
      },
      flush() {
        parser.feed(`${decoder.decode()}\n\n`);
        if (!finished) fail('Google stream ended before the response was complete');
      },
    })
  );
}
