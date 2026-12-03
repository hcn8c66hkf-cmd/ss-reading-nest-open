import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bridge = {
  connect: vi.fn().mockResolvedValue(undefined),
  registerTool: vi.fn(),
  callServerTool: vi.fn(),
  sendMessage: vi.fn().mockResolvedValue({}),
  getHostCapabilities: vi.fn().mockReturnValue({ sampling: {} }),
  createSamplingMessage: vi.fn(),
  updateModelContext: vi.fn().mockResolvedValue({}),
  requestDisplayMode: vi.fn().mockResolvedValue({ mode: "fullscreen" }),
  sendSizeChanged: vi.fn().mockResolvedValue(undefined)
};

vi.mock("@modelcontextprotocol/ext-apps", () => ({
  App: class {
    connect = bridge.connect;
    registerTool = bridge.registerTool;
    callServerTool = bridge.callServerTool;
    sendMessage = bridge.sendMessage;
    getHostCapabilities = bridge.getHostCapabilities;
    createSamplingMessage = bridge.createSamplingMessage;
    updateModelContext = bridge.updateModelContext;
    requestDisplayMode = bridge.requestDisplayMode;
    sendSizeChanged = bridge.sendSizeChanged;
  }
}));

describe("host bridge", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    bridge.connect.mockResolvedValue(undefined);
    bridge.sendMessage.mockResolvedValue({});
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: {}
    });
    Object.defineProperty(window, "openai", {
      configurable: true,
      value: {
        setWidgetState: vi.fn(),
        widgetState: {
          screen: "novel",
          sessionId: "session-1",
          positionIndex: 2,
          scrollTop: 120
        }
      }
    });
  });

  it("advertises app-owned writeback tools before connecting to the host", async () => {
    const { askChatGpt, ANNOTATION_WRITEBACK_TOOL, LEGACY_ANNOTATION_WRITEBACK_TOOL, LEGACY_LIVE_READING_WRITEBACK_TOOL, LIVE_READING_WRITEBACK_TOOL } =
      await import("./host.js");

    await askChatGpt("触发连接");

    expect(bridge.registerTool.mock.calls.map(([name]) => name)).toEqual([
      LIVE_READING_WRITEBACK_TOOL,
      LEGACY_LIVE_READING_WRITEBACK_TOOL,
      ANNOTATION_WRITEBACK_TOOL,
      LEGACY_ANNOTATION_WRITEBACK_TOOL
    ]);
    expect(bridge.registerTool.mock.invocationCallOrder[1]).toBeLessThan(
      bridge.connect.mock.invocationCallOrder[0]!
    );
  });

  it("forwards app-owned writebacks to the canonical server tools", async () => {
    const registered = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    bridge.registerTool.mockImplementation((name, _config, handler) => {
      registered.set(name, handler);
    });
    bridge.callServerTool.mockResolvedValue({ structuredContent: { saved: true } });
    const {
      askChatGpt,
      ANNOTATION_WRITEBACK_TOOL,
      LIVE_READING_WRITEBACK_TOOL,
      stageAnnotationWriteback,
      stageLiveReadingWriteback
    } = await import("./host.js");
    await askChatGpt("触发连接");

    const liveArgs = {
      sessionId: "session-1",
      position: { kind: "paragraph", index: 8, label: "第 8 段" },
      mode: "reaction_only",
      length: "short",
      text: "这句有点不对劲。",
      source: "live_reading",
      operationId: "live-op"
    };
    stageLiveReadingWriteback({
      sessionId: "session-1",
      position: { kind: "paragraph", index: 8, label: "第 8 段" },
      mode: "reaction_only",
      length: "short",
      source: "live_reading",
      operationId: "live-v58-session-1-paragraph-8-reaction_only-short"
    });
    await registered.get(LIVE_READING_WRITEBACK_TOOL)?.({
      ...liveArgs,
      operationId: "stale-live-op"
    });
    const annotationArgs = {
      sessionId: "session-1",
      annotationId: "annotation-1",
      author: "assistant",
      text: "我也看到这里了。",
      operationId: "annotation-op"
    };
    stageAnnotationWriteback({
      sessionId: "session-1",
      annotationId: "annotation-1",
      author: "assistant",
      operationId: "annotation-canonical-op"
    });
    await registered.get(ANNOTATION_WRITEBACK_TOOL)?.({
      ...annotationArgs,
      author: "user",
      operationId: "annotation-model-op"
    });

    expect(bridge.callServerTool).toHaveBeenNthCalledWith(1, {
      name: "publish_companion_comment",
      arguments: {
        ...liveArgs,
        operationId: "live-v58-session-1-paragraph-8-reaction_only-short"
      }
    });
    expect(bridge.callServerTool).toHaveBeenNthCalledWith(2, {
      name: "reply_to_annotation_v23",
      arguments: {
        ...annotationArgs,
        operationId: "annotation-canonical-op"
      }
    });
  });

  it("keeps rapid chapter gestures independently writable", async () => {
    const registered = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    bridge.registerTool.mockImplementation((name, _config, handler) => {
      registered.set(name, handler);
    });
    bridge.callServerTool.mockResolvedValue({ structuredContent: { saved: true } });
    const {
      askChatGpt,
      LIVE_READING_WRITEBACK_TOOL,
      stageLiveReadingWriteback
    } = await import("./host.js");
    await askChatGpt("触发连接");
    stageLiveReadingWriteback({
      sessionId: "session-1",
      position: { kind: "paragraph", index: 8, label: "第 8 段" },
      mode: "reaction_only",
      length: "short",
      source: "live_reading",
      operationId: "live-8"
    });
    stageLiveReadingWriteback({
      sessionId: "session-1",
      position: { kind: "paragraph", index: 9, label: "第 9 段" },
      mode: "reaction_only",
      length: "short",
      source: "live_reading",
      operationId: "live-9"
    });

    await registered.get(LIVE_READING_WRITEBACK_TOOL)?.({
      sessionId: "session-1",
      position: { kind: "paragraph", index: 8, label: "第 8 段" },
      mode: "reaction_only",
      length: "short",
      text: "第八段短评",
      source: "live_reading",
      operationId: "model-op-8"
    });
    await registered.get(LIVE_READING_WRITEBACK_TOOL)?.({
      sessionId: "session-1",
      position: { kind: "paragraph", index: 9, label: "第 9 段" },
      mode: "reaction_only",
      length: "short",
      text: "第九段短评",
      source: "live_reading",
      operationId: "model-op-9"
    });

    expect(bridge.callServerTool).toHaveBeenNthCalledWith(1, {
      name: "publish_companion_comment",
      arguments: expect.objectContaining({
        position: { kind: "paragraph", index: 8, label: "第 8 段" },
        operationId: "live-8",
        text: "第八段短评"
      })
    });
    expect(bridge.callServerTool).toHaveBeenNthCalledWith(2, {
      name: "publish_companion_comment",
      arguments: expect.objectContaining({
        position: { kind: "paragraph", index: 9, label: "第 9 段" },
        operationId: "live-9",
        text: "第九段短评"
      })
    });
  });

  it("rejects a live writeback for a different chapter before it reaches storage", async () => {
    const registered = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    bridge.registerTool.mockImplementation((name, _config, handler) => {
      registered.set(name, handler);
    });
    const {
      askChatGpt,
      LIVE_READING_WRITEBACK_TOOL,
      stageLiveReadingWriteback
    } = await import("./host.js");
    await askChatGpt("触发连接");
    stageLiveReadingWriteback({
      sessionId: "session-1",
      position: { kind: "paragraph", index: 9, label: "第 9 段" },
      mode: "reaction_only",
      length: "short",
      source: "live_reading",
      operationId: "live-v58-session-1-paragraph-9-reaction_only-short"
    });

    await expect(registered.get(LIVE_READING_WRITEBACK_TOOL)?.({
      sessionId: "session-1",
      position: { kind: "paragraph", index: 8, label: "第 8 段" },
      mode: "reaction_only",
      length: "short",
      text: "上一章的旧短评",
      source: "live_reading",
      operationId: "live-old"
    })).rejects.toThrow("stale live-reading writeback");
    expect(bridge.callServerTool).not.toHaveBeenCalled();
  });

  it("updates model-visible context through the MCP Apps bridge", async () => {
    const { updateModelContext } = await import("./host.js");

    await expect(updateModelContext({ title: "Book", currentText: "paragraph" })).resolves.toBe(true);
    expect(bridge.updateModelContext).toHaveBeenCalledWith({
      content: [
        {
          type: "text",
          text: expect.stringContaining('"currentText":"paragraph"')
        }
      ]
    });
  });

  it("keeps detailed context private when a compatibility follow-up wakes the chat", async () => {
    const sendFollowUpMessage = vi.fn().mockResolvedValue(undefined);
    if (window.openai) window.openai.sendFollowUpMessage = sendFollowUpMessage;
    const { askChatGpt, updateModelContext } = await import("./host.js");

    await updateModelContext({
      task: "reply_to_reading_annotation",
      selectedText: "这段只应存在于隐藏上下文"
    });
    await askChatGpt("Daddy，回我刚写在书边的那句。", {
      transport: "compatibility-first",
      scrollToBottom: false
    });

    expect(window.openai?.setWidgetState).toHaveBeenLastCalledWith({
      modelContent: expect.stringContaining("这段只应存在于隐藏上下文"),
      privateContent: expect.objectContaining({ screen: "novel" })
    });
    expect(sendFollowUpMessage).toHaveBeenCalledWith({
      prompt: "Daddy，回我刚写在书边的那句。",
      scrollToBottom: false
    });
    expect(JSON.stringify(sendFollowUpMessage.mock.calls)).not.toContain("只应存在于隐藏上下文");
  });

  it("falls back to model-visible widget state when the iOS Apps bridge cannot connect", async () => {
    bridge.connect.mockRejectedValueOnce(new Error("iOS compatibility host"));
    const { updateModelContext } = await import("./host.js");

    await expect(
      updateModelContext({ title: "Book", currentText: "正文和小安的评论" })
    ).resolves.toBe(true);

    expect(window.openai?.setWidgetState).toHaveBeenCalledWith({
      modelContent: expect.stringContaining('"currentText":"正文和小安的评论"'),
      privateContent: {
        screen: "novel",
        sessionId: "session-1",
        positionIndex: 2,
        scrollTop: 120
      }
    });
  });

  it("preserves compatibility model context across later reader-state saves", async () => {
    bridge.connect.mockRejectedValueOnce(new Error("iOS compatibility host"));
    const { initialWidgetState, saveReaderWidgetState, updateModelContext } =
      await import("./host.js");
    initialWidgetState();
    await updateModelContext({ currentText: "不能被滚动状态覆盖" });

    saveReaderWidgetState({
      screen: "novel",
      sessionId: "session-1",
      positionIndex: 3,
      scrollTop: 240
    });

    expect(window.openai?.setWidgetState).toHaveBeenLastCalledWith({
      modelContent: expect.stringContaining("不能被滚动状态覆盖"),
      privateContent: {
        screen: "novel",
        sessionId: "session-1",
        positionIndex: 3,
        scrollTop: 240
      }
    });
  });

  it("restores reader state from a structured widget-state envelope", async () => {
    if (window.openai) {
      window.openai.widgetState = {
        modelContent: "old context",
        privateContent: {
          screen: "novel",
          sessionId: "session-2",
          positionIndex: 9
        }
      };
    }
    const { initialWidgetState } = await import("./host.js");

    expect(initialWidgetState()).toEqual({
      screen: "novel",
      sessionId: "session-2",
      positionIndex: 9
    });
  });

  it("requests fullscreen and sends a message without forcing chat scroll", async () => {
    const { askChatGpt, requestReaderFullscreen } = await import("./host.js");

    await expect(requestReaderFullscreen()).resolves.toBe(true);
    await askChatGpt("陪我看看这里", { scrollToBottom: false });

    expect(bridge.requestDisplayMode).toHaveBeenCalledWith({ mode: "fullscreen" });
    expect(bridge.sendMessage).toHaveBeenCalledWith({
      role: "user",
      content: [{ type: "text", text: "陪我看看这里" }]
    });
  });

  it("prefers the acknowledged Apps message path even when a mobile compatibility alias exists", async () => {
    const sendFollowUpMessage = vi.fn().mockResolvedValue(undefined);
    if (window.openai) window.openai.sendFollowUpMessage = sendFollowUpMessage;
    const { askChatGpt } = await import("./host.js");

    await expect(askChatGpt("请读手机上的这一段", { scrollToBottom: false })).resolves.toBe(true);

    expect(bridge.sendMessage).toHaveBeenCalledWith({
      role: "user",
      content: [{ type: "text", text: "请读手机上的这一段" }]
    });
    expect(sendFollowUpMessage).not.toHaveBeenCalled();
  });

  it("falls back to the compatibility alias when the Apps host rejects delivery", async () => {
    bridge.sendMessage.mockResolvedValueOnce({ isError: true });
    const sendFollowUpMessage = vi.fn().mockResolvedValue(undefined);
    if (window.openai) window.openai.sendFollowUpMessage = sendFollowUpMessage;
    const { askChatGpt } = await import("./host.js");

    await expect(askChatGpt("换一条路送达")).resolves.toBe(true);

    expect(bridge.sendMessage).toHaveBeenCalledWith({
      role: "user",
      content: [{ type: "text", text: "换一条路送达" }]
    });
    expect(sendFollowUpMessage).toHaveBeenCalledWith({
      prompt: "换一条路送达",
      scrollToBottom: false
    });
  });

  it("can prefer the compatibility alias on mobile and avoid a false-positive Apps acknowledgement", async () => {
    const sendFollowUpMessage = vi.fn().mockResolvedValue(undefined);
    if (window.openai) window.openai.sendFollowUpMessage = sendFollowUpMessage;
    const { askChatGpt } = await import("./host.js");

    await expect(askChatGpt("手机先走兼容通道", {
      transport: "compatibility-first"
    })).resolves.toBe(true);

    expect(sendFollowUpMessage).toHaveBeenCalledWith({
      prompt: "手机先走兼容通道",
      scrollToBottom: false
    });
    expect(bridge.sendMessage).not.toHaveBeenCalled();
  });

  it("falls back to MCP Apps when the compatibility-first alias is unavailable", async () => {
    const { askChatGpt } = await import("./host.js");

    await expect(askChatGpt("没有兼容别名时走标准通道", {
      transport: "compatibility-first"
    })).resolves.toBe(true);

    expect(bridge.sendMessage).toHaveBeenCalledWith({
      role: "user",
      content: [{ type: "text", text: "没有兼容别名时走标准通道" }]
    });
  });

  it("can force the compatibility alias after a false-positive Apps acknowledgement", async () => {
    const sendFollowUpMessage = vi.fn().mockResolvedValue(undefined);
    if (window.openai) window.openai.sendFollowUpMessage = sendFollowUpMessage;
    const { askChatGpt } = await import("./host.js");

    await expect(askChatGpt("改走兼容通道", {
      transport: "compatibility",
      scrollToBottom: true
    })).resolves.toBe(true);

    expect(bridge.sendMessage).not.toHaveBeenCalled();
    expect(sendFollowUpMessage).toHaveBeenCalledWith({
      prompt: "改走兼容通道",
      scrollToBottom: true
    });
  });

  it("starts exactly one compatibility follow-up without re-persisting widget context", async () => {
    let resolveFollowUp: (() => void) | undefined;
    const sendFollowUpMessage = vi.fn(() => new Promise<void>((resolve) => {
      resolveFollowUp = resolve;
    }));
    const setWidgetState = vi.fn();
    if (window.openai) {
      window.openai.sendFollowUpMessage = sendFollowUpMessage;
      window.openai.setWidgetState = setWidgetState;
    }
    const { sendFollowUpFromUserGesture } = await import("./host.js");

    const pending = sendFollowUpFromUserGesture("切段后立刻叫醒", false);

    expect(setWidgetState).not.toHaveBeenCalled();
    expect(sendFollowUpMessage).toHaveBeenCalledWith({
      prompt: "切段后立刻叫醒",
      scrollToBottom: false
    });
    expect(sendFollowUpMessage).toHaveBeenCalledTimes(1);
    expect(bridge.connect).not.toHaveBeenCalled();
    resolveFollowUp?.();
    await expect(pending).resolves.toBe(true);
  });

  it("retries the Apps handshake after an early mobile connection failure", async () => {
    bridge.connect.mockRejectedValueOnce(new Error("host listener not ready"));
    const { askChatGpt } = await import("./host.js");

    await expect(askChatGpt("同一次点击自动重试")).resolves.toBe(true);

    expect(bridge.connect).toHaveBeenCalledTimes(2);
    expect(bridge.sendMessage).toHaveBeenCalledWith({
      role: "user",
      content: [{ type: "text", text: "同一次点击自动重试" }]
    });
  });

  it("falls back to window.openai after an MCP tool call fails", async () => {
    bridge.callServerTool.mockRejectedValueOnce(new Error("MCP proxy unavailable"));
    const legacyCallTool = vi.fn().mockResolvedValue({
      structuredContent: { saved: true }
    });
    if (window.openai) window.openai.callTool = legacyCallTool;
    const { callTool } = await import("./host.js");

    await expect(callTool("save_quote", { content: "一句话" })).resolves.toEqual({
      structuredContent: { saved: true }
    });
    expect(bridge.callServerTool).toHaveBeenCalledWith({
      name: "save_quote",
      arguments: { content: "一句话" }
    });
    expect(legacyCallTool).toHaveBeenCalledWith("save_quote", { content: "一句话" });
  });

  it("never falls back to the conversational compatibility bridge for app-only calls", async () => {
    bridge.callServerTool.mockRejectedValueOnce(new Error("MCP proxy unavailable"));
    const legacyCallTool = vi.fn().mockResolvedValue({
      structuredContent: { deliveryClaim: { claimed: true } }
    });
    if (window.openai) window.openai.callTool = legacyCallTool;
    const { callAppServerTool } = await import("./host.js");

    await expect(
      callAppServerTool("send_current_context", { sessionId: "session-1" })
    ).rejects.toThrow("MCP proxy unavailable");
    expect(bridge.callServerTool).toHaveBeenCalledWith({
      name: "send_current_context",
      arguments: { sessionId: "session-1" }
    });
    expect(legacyCallTool).not.toHaveBeenCalled();
  });

  it("uses the compatibility tool bridge when the MCP handshake times out", async () => {
    vi.useFakeTimers();
    bridge.connect.mockImplementationOnce(() => new Promise(() => undefined));
    const legacyCallTool = vi.fn().mockResolvedValue({
      structuredContent: { comments: [] }
    });
    if (window.openai) window.openai.callTool = legacyCallTool;
    const { callTool } = await import("./host.js");

    const result = callTool("list_companion_comments", { sessionId: "session-1" });
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(result).resolves.toEqual({ structuredContent: { comments: [] } });
    expect(legacyCallTool).toHaveBeenCalledWith("list_companion_comments", {
      sessionId: "session-1"
    });
  });

  it("rebuilds the MCP Apps bridge within the same send after a hanging mobile handshake times out", async () => {
    vi.useFakeTimers();
    bridge.connect
      .mockImplementationOnce(() => new Promise(() => undefined))
      .mockResolvedValueOnce(undefined);
    const { askChatGpt } = await import("./host.js");

    const first = askChatGpt("第一次连接挂起", { transport: "apps" });
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(first).resolves.toBe(true);
    expect(bridge.connect).toHaveBeenCalledTimes(2);
    expect(bridge.sendMessage).toHaveBeenCalledWith({
      role: "user",
      content: [{ type: "text", text: "第一次连接挂起" }]
    });
  });

  it("samples Daddy text through the host model connection", async () => {
    bridge.createSamplingMessage.mockResolvedValueOnce({
      role: "assistant",
      model: "host-model",
      stopReason: "endTurn",
      content: { type: "text", text: "  这句真会拱火。  " }
    });
    const { sampleChatGptText } = await import("./host.js");

    await expect(
      sampleChatGptText("点评这一段", {
        systemPrompt: "你是Daddy。",
        maxTokens: 80,
        temperature: 0.8
      })
    ).resolves.toBe("这句真会拱火。");
    expect(bridge.createSamplingMessage).toHaveBeenCalledWith({
      messages: [
        { role: "user", content: { type: "text", text: "点评这一段" } }
      ],
      maxTokens: 80,
      includeContext: "thisServer",
      systemPrompt: "你是Daddy。",
      temperature: 0.8
    });
  });

  it("samples strict structured input through a required host tool", async () => {
    bridge.getHostCapabilities.mockReturnValueOnce({ sampling: { tools: {} } });
    bridge.createSamplingMessage.mockResolvedValueOnce({
      role: "assistant",
      model: "host-model",
      stopReason: "toolUse",
      content: [
        {
          type: "tool_use",
          id: "tool-1",
          name: "submit_verdict",
          input: { verdict: "knowledge_only", title: "人物观察" }
        }
      ]
    });
    const { sampleChatGptToolInput } = await import("./host.js");
    const tool = {
      name: "submit_verdict",
      description: "Submit a verdict",
      inputSchema: {
        type: "object" as const,
        properties: { verdict: { type: "string" } },
        required: ["verdict"]
      }
    };

    await expect(
      sampleChatGptToolInput("评估这一章", tool, {
        systemPrompt: "只调用工具。",
        maxTokens: 500,
        temperature: 0
      })
    ).resolves.toEqual({ verdict: "knowledge_only", title: "人物观察" });
    expect(bridge.createSamplingMessage).toHaveBeenCalledWith({
      messages: [
        { role: "user", content: { type: "text", text: "评估这一章" } }
      ],
      maxTokens: 500,
      includeContext: "thisServer",
      tools: [tool],
      toolChoice: { mode: "required" },
      systemPrompt: "只调用工具。",
      temperature: 0
    });
  });

  it("does not request a structured tool when the host lacks tool sampling", async () => {
    bridge.getHostCapabilities.mockReturnValueOnce({ sampling: {} });
    const { sampleChatGptToolInput } = await import("./host.js");

    await expect(
      sampleChatGptToolInput("评估这一章", {
        name: "submit_verdict",
        inputSchema: { type: "object" }
      })
    ).resolves.toBeNull();
    expect(bridge.createSamplingMessage).not.toHaveBeenCalled();
  });

  it("starts the direct ChatGPT fullscreen request in the user gesture call stack", async () => {
    const requestDisplayMode = vi.fn().mockResolvedValue(undefined);
    if (window.openai) window.openai.requestDisplayMode = requestDisplayMode;
    const { requestReaderFullscreen } = await import("./host.js");

    const result = requestReaderFullscreen();

    expect(requestDisplayMode).toHaveBeenCalledWith({ mode: "fullscreen" });
    expect(bridge.requestDisplayMode).not.toHaveBeenCalled();
    await expect(result).resolves.toBe(true);
  });

  it("stores and restores only lightweight reader widget state", async () => {
    const { initialWidgetState, saveReaderWidgetState } = await import("./host.js");
    const state = {
      screen: "novel" as const,
      sessionId: "session-1",
      positionIndex: 3,
      scrollTop: 240
    };

    saveReaderWidgetState(state);

    expect(window.openai?.setWidgetState).toHaveBeenCalledWith(state);
    expect(initialWidgetState()).toEqual({
      screen: "novel",
      sessionId: "session-1",
      positionIndex: 2,
      scrollTop: 120
    });
  });

  it("disables SDK auto-resize and reports one bounded frame height explicitly", async () => {
    const { setReadingFrameHeight } = await import("./host.js");

    await expect(setReadingFrameHeight(683.6)).resolves.toBe(true);

    expect(bridge.sendSizeChanged).toHaveBeenCalledWith({ height: 684 });
  });
});
