import type { ReadingPosition } from "@ss/shared";

export function buildDaddyAnnotationReplyDelivery(input: {
  conversationPrompt: string;
  title: string;
  sessionId: string;
  annotationId: string;
  position: ReadingPosition;
  operationId: string;
  writebackTool: string;
}) {
  const fixedArguments = {
      sessionId: input.sessionId,
      annotationId: input.annotationId,
      author: "assistant" as const,
      operationId: input.operationId
  };
  return {
    modelContext: {
      task: "reply_to_reading_annotation",
      conversationPrompt: input.conversationPrompt,
      position: input.position,
      writeback: {
        tool: input.writebackTool,
        fixedArguments,
        instruction:
          "先生成最终回复，再调用该工具；除 text 填最终回复全文外，其余参数原样使用。写回成功后，在聊天中只回复完全相同的正文。"
      }
    },
    wakePrompt: `Daddy，回我刚写在《${input.title}》书边的那句。`,
    fixedArguments
  };
}
