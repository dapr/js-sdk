/*
Copyright 2026 The Dapr Authors
Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at
    http://www.apache.org/licenses/LICENSE-2.0
Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

import type { Temporal } from "@js-temporal/polyfill";

/** Any JSON value, used for tool schemas, response formats and custom parameters. */
export type ConversationJsonValue = null | boolean | number | string | ConversationJsonValue[] | ConversationJsonObject;

/** A JSON object whose values are {@link ConversationJsonValue}s. */
export interface ConversationJsonObject {
  [key: string]: ConversationJsonValue;
}

/** One part of a message's content. */
export interface ConversationMessageContent {
  /** The text of this content part. */
  text: string;
}

/** Instructions from the application developer, which the model follows ahead of user messages. */
export interface ConversationMessageOfDeveloper {
  /** Optional name of the participant, which lets the model tell participants with the same role apart. */
  name?: string;
  /** The content parts of the message. */
  content: ConversationMessageContent[];
}

/** A system message that sets the model's behaviour for the conversation. */
export interface ConversationMessageOfSystem {
  /** Optional name of the participant, which lets the model tell participants with the same role apart. */
  name?: string;
  /** The content parts of the message. */
  content: ConversationMessageContent[];
}

/** A message written by the end user. */
export interface ConversationMessageOfUser {
  /** Optional name of the participant, which lets the model tell participants with the same role apart. */
  name?: string;
  /** The content parts of the message. */
  content: ConversationMessageContent[];
}

/**
 * A message from the model. Send earlier assistant replies back in later requests to keep the
 * conversation going, including any tool calls the model made.
 */
export interface ConversationMessageOfAssistant {
  /** Optional name of the participant. */
  name?: string;
  /** The content parts of the reply. May be omitted when the reply only contains tool calls. */
  content?: ConversationMessageContent[];
  /** Tool calls the model asked the application to run. */
  toolCalls?: ConversationToolCalls[];
}

/** The result of a tool call, sent back to the model by the application. */
export interface ConversationMessageOfTool {
  /**
   * The {@link ConversationToolCalls.id} of the call this message answers. Some providers require it
   * to match tool results to calls; others (for example Mistral) do not.
   */
  toolId?: string;
  /** Name of the tool that produced this result. */
  name: string;
  /** The tool's output. */
  content: ConversationMessageContent[];
}

type MessageTypes = {
  ofDeveloper: ConversationMessageOfDeveloper;
  ofSystem: ConversationMessageOfSystem;
  ofUser: ConversationMessageOfUser;
  ofAssistant: ConversationMessageOfAssistant;
  ofTool: ConversationMessageOfTool;
};

/**
 * One message in a conversation. Exactly one role property is set, which also sets the message's role.
 * Tool-only assistant messages may omit content.
 *
 * @example
 * ```ts
 * const messages: ConversationMessage[] = [
 *   { ofSystem: { content: [{ text: "You are a helpful assistant." }] } },
 *   { ofUser: { content: [{ text: "What is Dapr?" }] } },
 * ];
 * ```
 */
export type ConversationMessage = {
  [Role in keyof MessageTypes]: { [Key in Role]: MessageTypes[Key] } & {
    [Key in Exclude<keyof MessageTypes, Role>]?: never;
  };
}[keyof MessageTypes];

/** One input to the conversation: the messages to send to the model. */
export interface ConversationInputAlpha2 {
  /** The messages to send, in order. */
  messages: ConversationMessage[];
  /** Obfuscate PII in this input's text before it is sent to the model. */
  scrubPii?: boolean;
}

/** A function the model may call. */
export interface ConversationToolsFunction {
  /** The name of the function. Tool calls and `toolChoice` refer to the function by this name. */
  name: string;
  /** What the function does. The model uses it to decide when and how to call the function. */
  description?: string;
  /** JSON Schema describing the function's arguments. Omit it for a function with no parameters. */
  parameters?: ConversationJsonObject;
}

/** A tool made available to the model for one request. */
export interface ConversationTools {
  /** The function the model may call. */
  function: ConversationToolsFunction;
}

/** The function and arguments of a tool call. */
export interface ConversationToolCallsOfFunction {
  /** Name of the function to call. */
  name: string;
  /**
   * Model-generated text; validate before parsing or executing a tool. It is meant to be JSON matching the
   * function's parameter schema, but the model may produce invalid JSON or parameters the schema does not define.
   */
  arguments: string;
}

/** A tool call made by the model. The application runs the tool and replies with a tool message. */
export interface ConversationToolCalls {
  /** Identifier of the call, when the provider supplies one. Echo it as `toolId` in the tool message. */
  id?: string;
  /** The function to call and its arguments. */
  function: ConversationToolCallsOfFunction;
}

/**
 * A request to the Conversation API (Alpha2).
 *
 * @example
 * ```ts
 * const response = await client.conversation.converse({
 *   name: "openai",
 *   inputs: [{ messages: [{ ofUser: { content: [{ text: "What is Dapr?" }] } }] }],
 *   temperature: 0.2,
 * });
 * console.log(response.outputs[0]?.choices[0]?.message?.content);
 * ```
 *
 * @see https://docs.dapr.io/developing-applications/building-blocks/conversation/conversation-overview/
 */
export interface ConversationRequestAlpha2 {
  /** Name of the Conversation component to use. */
  name: string;
  /** Correlation value; does not cause the runtime to retain message history. */
  contextId?: string;
  /** The inputs to send to the model. */
  inputs: ConversationInputAlpha2[];
  /** Reserved by Dapr. JSON values are encoded internally as protobuf Value messages. */
  parameters?: ConversationJsonObject;
  /** Request metadata passed to the component, as string key-value pairs. */
  metadata?: Record<string, string>;
  /** Sampling temperature. Lower values give more predictable output, higher values more varied output. */
  temperature?: number;
  /** Obfuscate PII in response text. */
  scrubPii?: boolean;
  /** Tools the model may call during this request. Tools can differ from one request to the next. */
  tools?: ConversationTools[];
  /**
   * "auto", "none", "required", or an exact function name. "none" stops the model from calling tools,
   * "auto" lets it choose, and "required" makes it call at least one. Defaults to "auto" when tools are
   * given and "none" otherwise.
   */
  toolChoice?: string;
  /**
   * JSON Schema for structured output, when the model's reply must follow a fixed shape.
   * Only some providers support it (for example OpenAI, Anthropic, DeepSeek, Google AI and Hugging Face).
   */
  responseFormat?: ConversationJsonObject;
  /**
   * How long the provider keeps the prompt cache. Nonnegative fixed duration; calendar years, months, and
   * weeks are not supported. With OpenAI, 24 hours enables extended prompt caching.
   */
  promptCacheRetention?: Temporal.Duration;
  /**
   * Maximum number of tokens the model may generate, mapped to each provider's own setting. Overrides the
   * component's maxTokens metadata. Positive integer up to 2147483647. Requires Dapr 1.19 or later.
   */
  maxTokens?: number;
}

/** A message generated by the model. */
export interface ConversationResultMessage {
  /** The text of the reply. */
  content: string;
  /** Tool calls the model asked the application to run. Empty when there are none. */
  toolCalls: ConversationToolCalls[];
}

/** One reply option returned by the model. */
export interface ConversationResultChoices {
  /**
   * Usually "stop", "length", "tool_calls", or "content_filter": the model finished naturally, hit the
   * token limit, called a tool, or had content withheld by a content filter.
   */
  finishReason: string;
  /** Position of this choice in the list of choices. */
  index: number;
  /** The message the model generated. */
  message?: ConversationResultMessage;
}

/** Breakdown of the tokens in the completion. */
export interface ConversationCompletionTokensDetails {
  /** With Predicted Outputs, prediction tokens that appeared in the completion. */
  acceptedPredictionTokens: number;
  /** Audio tokens generated by the model. */
  audioTokens: number;
  /** Tokens the model used for reasoning. */
  reasoningTokens: number;
  /**
   * With Predicted Outputs, prediction tokens that did not appear in the completion.
   * They still count toward billing and context window limits.
   */
  rejectedPredictionTokens: number;
}

/** Breakdown of the tokens in the prompt. */
export interface ConversationPromptTokensDetails {
  /** Audio tokens in the prompt. */
  audioTokens: number;
  /** Prompt tokens served from the provider's cache. */
  cachedTokens: number;
}

/** Counts are safe JavaScript integers; out-of-range responses reject instead of losing precision. */
export interface ConversationCompletionUsage {
  /** Tokens in the generated completion. */
  completionTokens: number;
  /** Tokens in the prompt. */
  promptTokens: number;
  /** Prompt plus completion tokens. */
  totalTokens: number;
  /** Breakdown of the completion tokens, when the provider reports it. */
  completionTokensDetails?: ConversationCompletionTokensDetails;
  /** Breakdown of the prompt tokens, when the provider reports it. */
  promptTokensDetails?: ConversationPromptTokensDetails;
}

/** The model's result for one input. */
export interface ConversationResultAlpha2 {
  /** The reply options returned by the model. */
  choices: ConversationResultChoices[];
  /** The model that produced the result, when the provider reports it. */
  model?: string;
  /** Token usage for the request, when the provider reports it. */
  usage?: ConversationCompletionUsage;
}

/** The response from the Conversation API (Alpha2). */
export interface ConversationResponseAlpha2 {
  /** Correlation value for the conversation, when the runtime returns one. */
  contextId?: string;
  /** The results for the request's inputs. */
  outputs: ConversationResultAlpha2[];
}
