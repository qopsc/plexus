import { describe, expect, it } from 'bun:test';

import type { UnifiedChatRequest, UnifiedChatStreamChunk } from '../../../types/unified';
import { GeminiTransformer } from '../../gemini';
import { InteractionsTransformer } from '../index';
import { reconstructInteraction } from '../reconstruct';
import { buildInteractionsRequest } from '../request-builder';
import { tagInteractionsSignature, untagInteractionsSignature } from '../thought-signature';

const MODEL = 'gemini-4-neon';
const build = (request: Partial<UnifiedChatRequest>) =>
  buildInteractionsRequest({ model: MODEL, messages: [], ...request } as UnifiedChatRequest);

const weatherCall = (extra = {}) => ({
  id: 'call-1',
  type: 'function' as const,
  function: { name: 'weather', arguments: '{"city":"Oslo"}' },
  ...extra,
});

const EVENTS = [
  {
    event_type: 'interaction.created',
    interaction: { id: 'int-1', model: MODEL, status: 'in_progress' },
  },
  { event_type: 'step.start', index: 0, step: { type: 'thought' } },
  {
    event_type: 'step.delta',
    index: 0,
    delta: { type: 'thought_summary', content: { type: 'text', text: 'Thinking' } },
  },
  { event_type: 'step.delta', index: 0, delta: { type: 'thought_signature', signature: 'c2ln' } },
  { event_type: 'step.stop', index: 0 },
  { event_type: 'step.start', index: 1, step: { type: 'model_output' } },
  { event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'Check' } },
  { event_type: 'step.delta', index: 1, delta: { type: 'text', text: 'ing' } },
  { event_type: 'step.stop', index: 1 },
  {
    event_type: 'step.start',
    index: 2,
    step: { type: 'function_call', id: 'call-1', name: 'weather', arguments: {} },
  },
  {
    event_type: 'step.delta',
    index: 2,
    delta: { type: 'arguments_delta', arguments: '{"city":' },
  },
  { event_type: 'step.delta', index: 2, delta: { type: 'arguments_delta', arguments: '"Oslo"}' } },
  { event_type: 'step.stop', index: 2 },
  {
    event_type: 'interaction.completed',
    interaction: {
      id: 'int-1',
      model: MODEL,
      status: 'requires_action',
      usage: {
        total_input_tokens: 100,
        total_cached_tokens: 40,
        total_output_tokens: 10,
        total_thought_tokens: 5,
        total_tokens: 115,
      },
    },
  },
];

const toSse = (events: unknown[]) =>
  events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');

async function streamChunks(sse: string): Promise<UnifiedChatStreamChunk[]> {
  const bytes = new TextEncoder().encode(sse);
  const source = new ReadableStream({
    start(controller) {
      // Split frames mid-line, as a network would.
      for (let i = 0; i < bytes.length; i += 37) controller.enqueue(bytes.slice(i, i + 37));
      controller.close();
    },
  });
  const chunks: UnifiedChatStreamChunk[] = [];
  const reader = new InteractionsTransformer().transformStream(source).getReader();
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    chunks.push(next.value);
  }
  return chunks;
}

describe('Interactions request', () => {
  it('maps a conversation with images, tools and results', () => {
    const body = build({
      stream: true,
      max_tokens: 500,
      tool_choice: 'required',
      messages: [
        { role: 'system', content: 'Be brief' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
        {
          role: 'assistant',
          content: 'Checking',
          thinking: { content: 'Hm', signature: tagInteractionsSignature('c2ln') },
          tool_calls: [weatherCall()],
        },
        { role: 'tool', tool_call_id: 'call-1', content: 'Rain' },
      ],
      tools: [
        {
          type: 'function',
          function: { name: 'weather', description: 'Weather', parameters: { type: 'object' } },
        },
        { type: 'web_search' },
      ] as any,
    });

    expect(body).toEqual({
      model: MODEL,
      store: false,
      stream: true,
      system_instruction: 'Be brief',
      tools: [
        {
          type: 'function',
          name: 'weather',
          description: 'Weather',
          parameters: { type: 'object' },
        },
      ],
      generation_config: { max_output_tokens: 500, tool_choice: 'any' },
      input: [
        {
          type: 'user_input',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', mime_type: 'image/png', data: 'AAAA' },
          ],
        },
        { type: 'thought', signature: 'c2ln', summary: [{ type: 'text', text: 'Hm' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'Checking' }] },
        { type: 'function_call', id: 'call-1', name: 'weather', arguments: { city: 'Oslo' } },
        { type: 'function_result', call_id: 'call-1', name: 'weather', result: 'Rain' },
      ],
    } as any);
  });

  it("never replays another provider's signature or thinking", () => {
    const { input } = build({
      messages: [
        {
          role: 'assistant',
          content: null,
          thinking: { content: 'Claude thoughts', signature: 'Q2xhdWRl' },
          tool_calls: [weatherCall()],
        },
      ],
    });
    expect(input[0]).toEqual({ type: 'thought', signature: 'skip_thought_signature_validator' });
    expect(JSON.stringify(input)).not.toContain('Claude thoughts');
  });

  it('finds the signature on a tool call when the client kept it only there', () => {
    const { input } = build({
      messages: [
        {
          role: 'assistant',
          content: null,
          tool_calls: [weatherCall({ thought_signature: tagInteractionsSignature('c2ln') })],
        },
      ],
    });
    expect(input[0]).toEqual({ type: 'thought', signature: 'c2ln' });
  });

  it('maps thinking effort and asks for summaries', () => {
    expect(build({ reasoning: { effort: 'high' } }).generation_config).toEqual({
      thinking_level: 'high',
      thinking_summaries: 'auto',
    });
    expect(build({}).generation_config).toBeUndefined();
  });

  it('gives the plain Gemini API the untagged signature after a failover', async () => {
    const body = await new GeminiTransformer().transformRequest({
      model: 'gemini-3.5-flash',
      messages: [
        { role: 'user', content: 'Hi' },
        {
          role: 'assistant',
          content: null,
          thinking: { content: 'Hm', signature: tagInteractionsSignature('c2ln') },
          tool_calls: [weatherCall()],
        },
        { role: 'tool', tool_call_id: 'call-1', content: 'Rain' },
      ],
    } as UnifiedChatRequest);
    expect(JSON.stringify(body)).toContain('"thoughtSignature":"c2ln"');
  });
});

describe('thought signature tags', () => {
  it('round-trips and rejects foreign values', () => {
    expect(untagInteractionsSignature(tagInteractionsSignature('abc'))).toBe('abc');
    expect(untagInteractionsSignature('c2ln')).toBeUndefined();
    expect(untagInteractionsSignature(undefined)).toBeUndefined();
  });
});

describe('Interactions stream', () => {
  it('maps thinking, text, tool calls and usage', async () => {
    const chunks = await streamChunks(`${toSse(EVENTS)}data: [DONE]\n\n`);
    const join = (pick: (chunk: UnifiedChatStreamChunk) => string | null | undefined) =>
      chunks.map((chunk) => pick(chunk) ?? '').join('');

    expect(join((c) => c.delta?.reasoning_content)).toBe('Thinking');
    expect(join((c) => c.delta?.content)).toBe('Checking');
    expect(join((c) => c.delta?.tool_calls?.[0]?.function?.arguments)).toBe('{"city":"Oslo"}');

    const signatures = chunks.flatMap((c) => c.delta?.thinking?.signature ?? []);
    expect(signatures.map(untagInteractionsSignature)).toEqual(['c2ln']);

    const last = chunks.at(-1)!;
    expect(last.finish_reason).toBe('tool_calls');
    expect(last.usage).toMatchObject({
      input_tokens: 60,
      cached_tokens: 40,
      output_tokens: 10,
      reasoning_tokens: 5,
      total_tokens: 115,
    });
    expect(chunks.some((c) => c.event === 'error')).toBe(false);
  });

  it('uses the arguments from step.start when none are streamed', async () => {
    const chunks = await streamChunks(
      toSse([
        {
          event_type: 'step.start',
          index: 0,
          step: { type: 'function_call', id: 'c', name: 'f', arguments: { a: 1 } },
        },
        { event_type: 'step.stop', index: 0 },
        { event_type: 'interaction.completed', interaction: { id: 'i', status: 'completed' } },
      ])
    );
    const args = chunks.map((c) => c.delta?.tool_calls?.[0]?.function?.arguments ?? '').join('');
    expect(args).toBe('{"a":1}');
    expect(chunks.at(-1)!.finish_reason).toBe('tool_calls');
  });

  it('reports a cut-off stream, an error event and a failed status as errors', async () => {
    const cutOff = await streamChunks(toSse(EVENTS.slice(0, -1)));
    expect(cutOff.at(-1)).toMatchObject({ event: 'error' });
    expect(cutOff.at(-1)!.error?.message).toContain('before the response was complete');

    const failed = await streamChunks(
      toSse([{ event_type: 'error', error: { code: 'x', message: 'Overloaded' } }])
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]!.error).toMatchObject({ code: 'x', message: 'Overloaded' });

    const status = await streamChunks(
      toSse([{ event_type: 'interaction.completed', interaction: { id: 'i', status: 'failed' } }])
    );
    expect(status.at(-1)!.error?.message).toContain("'failed'");
  });
});

describe('Interactions JSON response', () => {
  it('matches what the stream reconstructs to', async () => {
    const interaction = reconstructInteraction(toSse(EVENTS))!;
    const response = await new InteractionsTransformer().transformResponse(interaction);
    expect(response).toMatchObject({
      id: 'int-1',
      content: 'Checking',
      reasoning_content: 'Thinking',
      finishReason: 'tool_calls',
      usage: { input_tokens: 60, output_tokens: 10, reasoning_tokens: 5 },
    });
    expect(response.tool_calls?.[0]?.function).toEqual({
      name: 'weather',
      arguments: '{"city":"Oslo"}',
    });
  });

  it('carries a failed interaction as a client error', async () => {
    const response = await new InteractionsTransformer().transformResponse({
      id: 'i',
      status: 'failed',
      errors: [{ code: 'internal', message: 'Broke' }],
    });
    expect(response.clientError).toMatchObject({ code: 'internal', message: 'Broke' });
  });
});
