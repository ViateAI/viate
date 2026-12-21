import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseAnthropicUsage, parseGoogleInteractionsUsage } from "./index.js";

describe("parseGoogleInteractionsUsage", () => {
  it("reads non-streaming Interactions usage including thought and cached tokens", () => {
    assert.deepEqual(
      parseGoogleInteractionsUsage([
        {
          id: "int_1",
          status: "completed",
          steps: [{ type: "model_output", content: [{ type: "text", text: "hi" }] }],
          usage: {
            total_input_tokens: 120,
            total_output_tokens: 30,
            total_thought_tokens: 45,
            total_cached_tokens: 80,
            total_tool_use_tokens: 10,
            total_tokens: 205,
          },
        },
      ]),
      {
        inputTokens: 120,
        outputTokens: 75,
        cacheReadTokens: 80,
        cacheWriteTokens: 0,
      },
    );
  });

  it("reads nested usage from streaming interaction.completed frames from back to front", () => {
    assert.deepEqual(
      parseGoogleInteractionsUsage([
        { event_type: "step.start", index: 0, step: { type: "model_output" } },
        { event_type: "step.delta", index: 0, delta: { type: "text", text: "hello" } },
        {
          event_type: "interaction.completed",
          interaction: {
            id: "int_stream",
            status: "completed",
            usage: {
              total_input_tokens: 500,
              total_output_tokens: 40,
              total_thought_tokens: 20,
              total_cached_tokens: 200,
            },
          },
        },
        { event_type: "ping", usage: {} },
      ]),
      {
        inputTokens: 500,
        outputTokens: 60,
        cacheReadTokens: 200,
        cacheWriteTokens: 0,
      },
    );
  });

  it("does not match OpenAI Chat, OpenAI Responses, or Anthropic usage frames", () => {
    assert.equal(
      parseGoogleInteractionsUsage([{ usage: { prompt_tokens: 10, completion_tokens: 5 } }]),
      null,
    );
    assert.equal(
      parseGoogleInteractionsUsage([{ response: { usage: { input_tokens: 10, output_tokens: 5 } } }]),
      null,
    );
    assert.equal(
      parseGoogleInteractionsUsage([
        { type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 2 } } },
      ]),
      null,
    );
    assert.equal(parseGoogleInteractionsUsage([]), null);
    assert.equal(
      parseAnthropicUsage([
        { usage: { total_input_tokens: 100, total_output_tokens: 20, total_thought_tokens: 5 } },
      ]),
      null,
    );
  });
});
