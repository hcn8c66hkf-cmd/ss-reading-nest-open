import { describe, expect, it } from "vitest";
import { buildDaddyAnnotationReplyDelivery } from "./reply-fallback.js";

describe("Daddy annotation reply delivery", () => {
  it("keeps the detailed prompt private and exposes only a natural wake-up line", () => {
    const delivery = buildDaddyAnnotationReplyDelivery({
      conversationPrompt: "接着回复这句。",
      title: "长夜",
      sessionId: "session-1",
      annotationId: "annotation-1",
      position: { kind: "paragraph", index: 8, label: "第 8 段" },
      operationId: "annotation-daddy-v25:annotation-1:message-1",
      writebackTool: "submit_annotation_reply_v80"
    });

    expect(delivery.wakePrompt).toBe("Daddy，回我刚写在《长夜》书边的那句。");
    expect(delivery.wakePrompt).not.toContain("session-1");
    expect(delivery.wakePrompt).not.toContain("operationId");
    expect(JSON.stringify(delivery.modelContext)).toContain("接着回复这句。");
    expect(delivery.modelContext.writeback).toMatchObject({
      tool: "submit_annotation_reply_v80",
      fixedArguments: {
        sessionId: "session-1",
        annotationId: "annotation-1",
        author: "assistant",
        operationId: "annotation-daddy-v25:annotation-1:message-1"
      }
    });
  });
});
