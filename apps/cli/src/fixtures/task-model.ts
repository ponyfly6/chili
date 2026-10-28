// Test-only preload: run the real CLI/Host without a remote model or credentials.
import { RuntimeService, type ModelStreamEvent, type ModelStreamInput } from "@chili/core";
import { FakeModelRouter } from "../fake-model.js";

const submit = RuntimeService.prototype.submitPrompt;
RuntimeService.prototype.submitPrompt = function (input) {
  if (process.env.CHILI_CLI_TEST_SCENARIO === "reject" && input.text === "reject this input") {
    throw new Error("Task admission rejected.");
  }
  return submit.call(this, input);
};

const original = FakeModelRouter.prototype.stream;
FakeModelRouter.prototype.stream = async function* (input: ModelStreamInput): AsyncIterable<ModelStreamEvent> {
  const scenario = process.env.CHILI_CLI_TEST_SCENARIO;
  if (input.purpose === "review" || !scenario || scenario === "reject") {
    yield* original.call(this, input);
    return;
  }
  if (scenario === "wait") {
    yield { type: "text_delta", text: "Waiting for cancellation." };
    await new Promise<void>((_resolve, reject) => {
      if (input.signal?.aborted) { reject(input.signal.reason); return; }
      input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
    });
    return;
  }
  yield { type: "text_delta", text: scenario === "length" ? "Incomplete answer" : "Still working" };
  yield { type: "finish", reason: scenario === "length" ? "max_output_tokens" : "tool_use" };
};
