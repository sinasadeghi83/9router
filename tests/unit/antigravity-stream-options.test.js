import { describe, expect, it } from "vitest";
import { AntigravityExecutor } from "../../open-sse/executors/antigravity.js";

const credentials = {
  projectId: "synthetic-project",
  connectionId: "synthetic-connection",
};

function requestBody(stream) {
  return {
    stream,
    stream_options: { include_usage: true },
    request: {
      contents: [{ role: "user", parts: [{ text: "Reply only OK" }] }],
    },
  };
}

// The ACP envelope is built from scratch (project/model/request only), so the
// OpenAI transport hint stream_options never reaches the wire in either mode.
describe("AntigravityExecutor stream_options normalization", () => {
  it("does not leak stream_options on a non-streaming request", () => {
    const executor = new AntigravityExecutor();
    const output = executor.transformRequest(
      "gpt-oss-120b-medium",
      requestBody(false),
      false,
      credentials,
    );

    expect(output).not.toHaveProperty("stream");
    expect(output).not.toHaveProperty("stream_options");
    expect(output.request.contents).toHaveLength(1);
  });

  it("does not leak stream_options on a streaming request", () => {
    const executor = new AntigravityExecutor();
    const output = executor.transformRequest(
      "gpt-oss-120b-medium",
      requestBody(true),
      true,
      credentials,
    );

    expect(output).not.toHaveProperty("stream");
    expect(output).not.toHaveProperty("stream_options");
    expect(Object.keys(output).sort()).toEqual(["model", "project", "request"]);
  });
});
