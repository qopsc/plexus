import { clampThinkingLevel } from '@earendil-works/pi-ai';
import type { Interactions } from '@google/genai';

import { getCatalogModel } from '../../services/pi-ai/catalog';
import { budgetToEffort } from '../../services/pi-ai/reasoning';
import type { MessageContent, UnifiedChatRequest, UnifiedMessage } from '../../types/unified';
import { logger } from '../../utils/logger';
import { SKIP_THOUGHT_SIGNATURE, untagInteractionsSignature } from './thought-signature';

type Step = Interactions.Step;
type InputContent = Interactions.TextContent | Interactions.ImageContent;

export interface InteractionsRequest {
  model: string;
  store: false;
  stream: boolean;
  input: Step[];
  system_instruction?: string;
  tools?: Interactions.Tool[];
  response_format?: Interactions.TextResponseFormat;
  generation_config?: Interactions.GenerationConfig;
}

const CATALOG_PROVIDER = 'google-ai-ultra';

function textOf(content: UnifiedMessage['content']): string {
  if (typeof content === 'string') return content;
  return (content ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
}

function toInputContent(part: MessageContent): InputContent | undefined {
  if (part.type === 'text') return part.text ? { type: 'text', text: part.text } : undefined;
  if (part.type !== 'image_url') return undefined;
  const { url } = part.image_url;
  const inline = /^data:([^;,]+)[^,]*,(.*)$/s.exec(url);
  if (inline) return { type: 'image', mime_type: inline[1]!, data: inline[2]! };
  return {
    type: 'image',
    uri: url,
    ...(part.media_type ? { mime_type: part.media_type } : {}),
  };
}

function toInputContents(content: UnifiedMessage['content']): InputContent[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return (content ?? []).flatMap((part) => toInputContent(part) ?? []);
}

function parseArguments(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function assistantSteps(message: UnifiedMessage): Step[] {
  const steps: Step[] = [];
  const toolCalls = message.tool_calls ?? [];
  const signature =
    untagInteractionsSignature(message.thinking?.signature) ??
    untagInteractionsSignature(message.thought_signature) ??
    toolCalls
      .map((call) => untagInteractionsSignature(call.thought_signature))
      .find((value) => value !== undefined);

  // Thinking without Google's signature came from another model, so it is not replayed.
  if (signature) {
    steps.push({
      type: 'thought',
      signature,
      ...(message.thinking?.content?.trim()
        ? { summary: [{ type: 'text', text: message.thinking.content }] }
        : {}),
    });
  }

  const content = toInputContents(message.content);
  if (content.length > 0) steps.push({ type: 'model_output', content });

  if (toolCalls.length > 0 && !signature) {
    steps.push({ type: 'thought', signature: SKIP_THOUGHT_SIGNATURE });
  }
  for (const call of toolCalls) {
    steps.push({
      type: 'function_call',
      id: call.id,
      name: call.function.name,
      arguments: parseArguments(call.function.arguments),
    });
  }
  return steps;
}

function toolResultStep(message: UnifiedMessage, toolNames: ReadonlyMap<string, string>): Step {
  const callId = message.tool_call_id ?? '';
  const name = toolNames.get(callId) ?? message.name;
  const contents = toInputContents(message.content);
  const hasImage = contents.some((part) => part.type === 'image');
  return {
    type: 'function_result',
    call_id: callId,
    ...(name ? { name } : {}),
    result: hasImage ? contents : textOf(message.content),
  };
}

function buildTools(request: UnifiedChatRequest): Interactions.Tool[] {
  const tools: Interactions.Tool[] = [];
  for (const tool of request.tools ?? []) {
    if (tool.type !== 'function' || !tool.function) {
      // The plan serves no built-in tools and fails the whole request if one is sent.
      logger.debug(`Interactions: dropped unsupported built-in tool '${tool.type}'`);
      continue;
    }
    const { name, description, parametersJsonSchema, parameters } = tool.function;
    tools.push({
      type: 'function',
      name,
      ...(description ? { description } : {}),
      parameters: parametersJsonSchema ?? parameters ?? { type: 'object', properties: {} },
    });
  }
  return tools;
}

function buildToolChoice(
  request: UnifiedChatRequest
): Interactions.GenerationConfig['tool_choice'] | undefined {
  const choice = request.tool_choice ?? request.toolConfig?.mode?.toLowerCase();
  if (!choice) return undefined;
  if (typeof choice === 'object') {
    const name = choice.function?.name;
    return name ? { allowed_tools: { mode: 'any', tools: [name] } } : undefined;
  }
  if (choice === 'required') return 'any';
  return choice === 'auto' || choice === 'any' || choice === 'none' ? choice : undefined;
}

function buildThinking(
  request: UnifiedChatRequest
): Pick<Interactions.GenerationConfig, 'thinking_level' | 'thinking_summaries'> {
  const { reasoning } = request;
  if (!reasoning) return {};

  const requested =
    reasoning.enabled === false || reasoning.effort === 'none'
      ? 'off'
      : (reasoning.effort ??
        (reasoning.max_tokens !== undefined && reasoning.max_tokens > 0
          ? budgetToEffort(reasoning.max_tokens)
          : undefined));
  if (!requested) return { thinking_summaries: 'auto' };

  // Gemini 4 cannot turn thinking off, so "off" becomes the model's lowest level.
  const model = getCatalogModel(CATALOG_PROVIDER, request.model);
  const level = model?.thinkingLevelMap ? clampThinkingLevel(model, requested) : requested;
  if (level === 'off') return {};
  return {
    thinking_level: level === 'max' ? 'xhigh' : level,
    ...(requested === 'off' ? {} : { thinking_summaries: 'auto' }),
  };
}

function buildResponseFormat(
  request: UnifiedChatRequest
): Interactions.TextResponseFormat | undefined {
  const format = request.response_format;
  if (!format || format.type === 'text') return undefined;
  // Google always enforces the schema, so a best-effort one is left out (as for Gemini).
  if (format.type === 'json_schema' && format.strict === false) return undefined;
  return {
    type: 'text',
    mime_type: 'application/json',
    ...(format.json_schema !== undefined ? { schema: format.json_schema } : {}),
  };
}

/** Unified request → `POST /interactions`. Stateless: the whole conversation is sent each time. */
export function buildInteractionsRequest(request: UnifiedChatRequest): InteractionsRequest {
  const system: string[] = [];
  const input: Step[] = [];
  const toolNames = new Map<string, string>();

  if (request.systemInstruction) system.push(textOf(request.systemInstruction.content));

  for (const message of request.messages) {
    switch (message.role) {
      case 'system':
      case 'developer':
        // Gemini requests also repeat `systemInstruction` as a system message.
        if (!request.systemInstruction) system.push(textOf(message.content));
        break;
      case 'user': {
        const content = toInputContents(message.content);
        if (content.length > 0) input.push({ type: 'user_input', content });
        break;
      }
      case 'assistant':
        for (const call of message.tool_calls ?? []) toolNames.set(call.id, call.function.name);
        input.push(...assistantSteps(message));
        break;
      case 'tool':
        input.push(toolResultStep(message, toolNames));
        break;
    }
  }

  // Gemini rejects a conversation that ends on the model's own text.
  if (input.at(-1)?.type === 'model_output') {
    input.push({ type: 'user_input', content: [{ type: 'text', text: '.' }] });
  }

  const tools = buildTools(request);
  const toolChoice = tools.length > 0 ? buildToolChoice(request) : undefined;
  const stop = typeof request.stop === 'string' ? [request.stop] : request.stop;
  const generationConfig: Interactions.GenerationConfig = {
    ...buildThinking(request),
    ...(request.max_tokens != null ? { max_output_tokens: request.max_tokens } : {}),
    ...(request.temperature != null ? { temperature: request.temperature } : {}),
    ...(request.seed != null ? { seed: request.seed } : {}),
    ...(stop?.length ? { stop_sequences: stop } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
  };
  const systemInstruction = system.filter(Boolean).join('\n\n');
  const responseFormat = buildResponseFormat(request);

  return {
    model: request.model,
    store: false,
    stream: request.stream === true,
    ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
    ...(tools.length > 0 ? { tools } : {}),
    ...(responseFormat ? { response_format: responseFormat } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
    input,
  };
}
