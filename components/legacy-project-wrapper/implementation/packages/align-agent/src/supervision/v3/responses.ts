// Request building and response parsing for the OpenAI Responses API. Requests are stateless: store is always false
// and the conversation is resent each time, so nothing here ever names a previous response or asks for a stream.
import type { ModelResponse, ToolCall } from "./types.ts";

/** An item of the Responses `input` array, built by the helpers below or resent from a prior output. */
export type InputItem = unknown;

export function userText(text: string): InputItem {
  return { role: "user", content: [{ type: "input_text", text }] };
}

export function assistantText(text: string): InputItem {
  return { role: "assistant", content: text };
}

export function functionOutput(callId: string, output: string): InputItem {
  return { type: "function_call_output", call_id: callId, output };
}

export interface FunctionTool { readonly name: string; readonly description: string; readonly parameters: object }
export interface RequestSpec {
  readonly model: string; readonly instructions: string; readonly input: readonly InputItem[];
  readonly maxOutputTokens: number; readonly tools?: readonly FunctionTool[];
  /** "none" keeps the tool definitions in the request but makes the model answer in text. Default "auto". */
  readonly toolChoice?: "auto" | "none";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Deterministic bytes: fixed key order, no whitespace, always store=false, never previous_response_id, never stream.
 * Throws a TypeError for a malformed spec. The message never contains request content.
 */
export function buildRequestBody(spec: RequestSpec): Buffer {
  if (!isRecord(spec) || typeof spec.model !== "string" || !spec.model || typeof spec.instructions !== "string" ||
      !Array.isArray(spec.input) || !Number.isSafeInteger(spec.maxOutputTokens) || spec.maxOutputTokens <= 0 ||
      (spec.tools !== undefined && !Array.isArray(spec.tools))) throw new TypeError("Malformed request spec");
  const request: Record<string, unknown> = {
    model: spec.model,
    store: false,
    max_output_tokens: spec.maxOutputTokens,
    instructions: spec.instructions,
    input: spec.input,
  };
  if (spec.tools && spec.tools.length > 0) {
    request.tools = spec.tools.map(tool => {
      if (!isRecord(tool) || typeof tool.name !== "string" || !tool.name || typeof tool.description !== "string" ||
          !isRecord(tool.parameters)) throw new TypeError("Malformed tool definition");
      return { type: "function", name: tool.name, description: tool.description, parameters: tool.parameters, strict: false };
    });
    request.tool_choice = spec.toolChoice === "none" ? "none" : "auto";
    request.parallel_tool_calls = false;
    // Reasoning items come back encrypted so a stateless tool loop can resend them.
    request.include = ["reasoning.encrypted_content"];
  }
  return Buffer.from(JSON.stringify(request), "utf8");
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Null for anything that is not a usable completed (or length-limited) response. Never throws. */
export function parseResponse(body: Buffer): (ModelResponse & { readonly truncated: boolean }) | null {
  try {
    if (!Buffer.isBuffer(body)) return null;
    const response: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!isRecord(response) || response.object !== "response") return null;
    if (response.error !== null && response.error !== undefined) return null;
    let truncated = false;
    if (response.status === "incomplete") {
      const details = response.incomplete_details;
      if (!isRecord(details) || details.reason !== "max_output_tokens") return null;
      truncated = true;
    } else if (response.status !== "completed") return null;
    if (!Array.isArray(response.output)) return null;

    const texts: string[] = [];
    const toolCalls: ToolCall[] = [];
    const outputItems: unknown[] = [];
    for (const item of response.output as unknown[]) {
      if (!isRecord(item) || typeof item.type !== "string") return null;
      if (item.type === "message" && item.role === "assistant") {
        if (!Array.isArray(item.content)) return null;
        let text: string | null = null;
        const cleanContent: unknown[] = [];
        for (const part of item.content as unknown[]) {
          if (!isRecord(part)) return null;
          if (part.type === "output_text") {
            if (typeof part.text !== "string" || !part.text.isWellFormed()) return null;
            text = (text ?? "") + part.text;
            cleanContent.push(Object.freeze({ type: "output_text", text: part.text }));
          } else if (part.type === "refusal" && typeof part.refusal === "string" && part.refusal.isWellFormed()) {
            cleanContent.push(Object.freeze({ type: "refusal", refusal: part.refusal }));
          }
        }
        if (text !== null) texts.push(text);
        const cleanMessage: Record<string, unknown> = { type: "message", role: "assistant" };
        if (typeof item.id === "string" && item.id && item.id.isWellFormed()) cleanMessage.id = item.id;
        if (typeof item.status === "string" && item.status && item.status.isWellFormed()) cleanMessage.status = item.status;
        cleanMessage.content = Object.freeze(cleanContent);
        outputItems.push(Object.freeze(cleanMessage));
      } else if (item.type === "function_call") {
        const { call_id: id, name, arguments: args } = item;
        if (typeof id !== "string" || !id || typeof name !== "string" || !name || typeof args !== "string" ||
            !id.isWellFormed() || !name.isWellFormed() || !args.isWellFormed()) return null;
        toolCalls.push(Object.freeze({ id, name, arguments: args }));
        const cleanCall: Record<string, unknown> = { type: "function_call" };
        if (typeof item.id === "string" && item.id && item.id.isWellFormed()) cleanCall.id = item.id;
        cleanCall.call_id = id;
        cleanCall.name = name;
        cleanCall.arguments = args;
        if (typeof item.status === "string" && item.status && item.status.isWellFormed()) cleanCall.status = item.status;
        outputItems.push(Object.freeze(cleanCall));
      } else if (item.type === "reasoning") {
        const cleanReasoning: Record<string, unknown> = { type: "reasoning" };
        if (typeof item.id === "string" && item.id && item.id.isWellFormed()) cleanReasoning.id = item.id;
        if (item.summary !== undefined) {
          if (!Array.isArray(item.summary)) return null;
          const cleanSummary: unknown[] = [];
          for (const part of item.summary as unknown[]) {
            if (!isRecord(part)) return null;
            if (part.type === "summary_text" && typeof part.text === "string" && part.text.isWellFormed()) {
              cleanSummary.push(Object.freeze({ type: "summary_text", text: part.text }));
            }
          }
          cleanReasoning.summary = Object.freeze(cleanSummary);
        }
        if (typeof item.encrypted_content === "string" && item.encrypted_content.isWellFormed()) {
          cleanReasoning.encrypted_content = item.encrypted_content;
        }
        if (typeof item.status === "string" && item.status && item.status.isWellFormed()) cleanReasoning.status = item.status;
        outputItems.push(Object.freeze(cleanReasoning));
      }
    }
    const text = texts.join("\n");
    if (!text.isWellFormed()) return null;
    const usage = isRecord(response.usage) ? response.usage : {};
    return Object.freeze({
      text, toolCalls: Object.freeze(toolCalls), outputItems: Object.freeze(outputItems),
      inputTokens: tokenCount(usage.input_tokens), outputTokens: tokenCount(usage.output_tokens), truncated,
    });
  } catch { return null; }
}
