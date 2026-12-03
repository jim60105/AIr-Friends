// tests/skills/reply-handler.test.ts

import { assert, assertEquals } from "@std/assert";
import { ReplyHandler, stripXmlTags, unescapeNewlines } from "@skills/reply-handler.ts";
import type { SkillContext } from "@skills/types.ts";
import type { WorkspaceInfo } from "../../src/types/workspace.ts";
import type { PlatformAdapter } from "@platforms/platform-adapter.ts";
import type { LocalEmailAttachment, PlatformMessage } from "../../src/types/events.ts";
import { test } from "bun:test";
import fs from "node:fs";
import { join } from "node:path";
import { makeTempDirSync } from "../../src/utils/fs-compat.ts";
import { createOutboundLint, type OutboundLint } from "@skills/outbound-lint.ts";

// Create a mock platform adapter
const createMockPlatformAdapter = (
  sendReplyResult: { success: boolean; messageId?: string; error?: string } = { success: true },
  editMessageResult?: { success: boolean; messageId?: string; error?: string },
): PlatformAdapter => {
  return {
    platform: "discord",
    capabilities: {
      canFetchHistory: true,
      canSearchMessages: true,
      supportsDm: true,
      supportsGuild: true,
      supportsReactions: true,
      maxMessageLength: 2000,
    },
    getConnectionStatus: () => ({
      state: "connected" as const,
      reconnectAttempts: 0,
    }),
    onEvent: () => {},
    offEvent: () => {},
    connect: async () => {},
    disconnect: async () => {},
    sendReply: () => Promise.resolve(sendReplyResult),
    editMessage: () =>
      Promise.resolve(editMessageResult ?? { success: true, messageId: "msg_123" }),
    fetchRecentMessages: () => Promise.resolve([]),
    getUsername: (userId: string) => Promise.resolve(`user_${userId}`),
    fetchMessage: () => Promise.resolve(null),
    isSelf: () => false,
  } as unknown as PlatformAdapter;
};

test("ReplyHandler - handleSendReply sends reply successfully", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/123",
    components: {
      platform: "discord",
      userId: "123",
    },
    path: "/tmp/workspaces/discord/123",
    tmpPath: "/tmp/workspaces/discord/123/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter({ success: true, messageId: "msg_123" }),
    channelId: "456",
    userId: "123",
  };

  const result = await handler.handleSendReply(
    {
      message: "Hello, world!",
    },
    context,
  );

  assertEquals(result.success, true);
  assertEquals(typeof result.data, "object");
});

test("ReplyHandler - handleSendReply allows multiple replies", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/789",
    components: {
      platform: "discord",
      userId: "789",
    },
    path: "/tmp/workspaces/discord/789",
    tmpPath: "/tmp/workspaces/discord/789/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter({ success: true, messageId: "msg_456" }),
    channelId: "012",
    userId: "789",
  };

  // First reply should succeed
  const result1 = await handler.handleSendReply(
    {
      message: "First reply",
    },
    context,
  );

  assertEquals(result1.success, true);

  // Second reply should also succeed
  const result2 = await handler.handleSendReply(
    {
      message: "Second reply",
    },
    context,
  );

  assertEquals(result2.success, true);
});

test("ReplyHandler - handleSendReply validates message parameter", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/345",
    components: {
      platform: "discord",
      userId: "345",
    },
    path: "/tmp/workspaces/discord/345",
    tmpPath: "/tmp/workspaces/discord/345/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter(),
    channelId: "678",
    userId: "345",
  };

  // Test missing message
  const result1 = await handler.handleSendReply({}, context);
  assertEquals(result1.success, false);
  assertEquals(result1.error, "Missing or invalid 'message' parameter");

  // Test empty message
  const result2 = await handler.handleSendReply({ message: "   " }, context);
  assertEquals(result2.success, false);
  assertEquals(result2.error, "Message cannot be empty");
});

test("ReplyHandler - clearReplyState clears state", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/111",
    components: {
      platform: "discord",
      userId: "111",
    },
    path: "/tmp/workspaces/discord/111",
    tmpPath: "/tmp/workspaces/discord/111/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter({ success: true }),
    channelId: "222",
    userId: "111",
  };

  // Send first reply
  await handler.handleSendReply({ message: "First" }, context);

  // Clear state
  handler.clearReplyState(workspace.key, context.channelId);

  // Second reply should now succeed
  const result = await handler.handleSendReply({ message: "Second" }, context);
  assertEquals(result.success, true);
});

test("ReplyHandler - handleSendReply handles platform failure", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/999",
    components: {
      platform: "discord",
      userId: "999",
    },
    path: "/tmp/workspaces/discord/999",
    tmpPath: "/tmp/workspaces/discord/999/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter({
      success: false,
      error: "Platform error",
    }),
    channelId: "888",
    userId: "999",
  };

  const result = await handler.handleSendReply({ message: "Test" }, context);

  assertEquals(result.success, false);
  assertEquals(result.error, "Platform error");
});

test("ReplyHandler - handleSendReply validates attachments type", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/777",
    components: {
      platform: "discord",
      userId: "777",
    },
    path: "/tmp/workspaces/discord/777",
    tmpPath: "/tmp/workspaces/discord/777/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter(),
    channelId: "666",
    userId: "777",
  };

  const result = await handler.handleSendReply(
    { message: "Test", attachments: "not an array" },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(result.error, "Invalid 'attachments' parameter. Must be an array");
});

test("ReplyHandler - handleSendReply logs warning for attachments", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/555",
    components: {
      platform: "discord",
      userId: "555",
    },
    path: "/tmp/workspaces/discord/555",
    tmpPath: "/tmp/workspaces/discord/555/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter({ success: true }),
    channelId: "444",
    userId: "555",
  };

  const result = await handler.handleSendReply(
    {
      message: "Test",
      attachments: [{ type: "image", url: "http://example.com/img.png" }],
    },
    context,
  );

  // Should still succeed but log warning
  assertEquals(result.success, true);
});

// ============ edit-reply tests ============

test("ReplyHandler - handleEditReply succeeds after send-reply", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/edit1",
    components: { platform: "discord", userId: "edit1" },
    path: "/tmp/workspaces/discord/edit1",
    tmpPath: "/tmp/workspaces/discord/edit1/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter(
      { success: true, messageId: "msg_edit1" },
      { success: true, messageId: "msg_edit1" },
    ),
    channelId: "ch_edit1",
    userId: "edit1",
    lastSentMessageId: "msg_edit1",
  };

  // Send reply first
  await handler.handleSendReply({ message: "Original" }, context);

  // Edit should succeed
  const result = await handler.handleEditReply(
    { messageId: "msg_edit1", message: "Corrected" },
    context,
  );

  assertEquals(result.success, true);
  assertEquals((result.data as Record<string, unknown>).messageId, "msg_edit1");
});

test("ReplyHandler - handleEditReply fails without prior send-reply", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/edit2",
    components: { platform: "discord", userId: "edit2" },
    path: "/tmp/workspaces/discord/edit2",
    tmpPath: "/tmp/workspaces/discord/edit2/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter(),
    channelId: "ch_edit2",
    userId: "edit2",
  };

  const result = await handler.handleEditReply(
    { messageId: "msg_x", message: "Edit" },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(result.error, "No reply has been sent yet. Use send-reply first.");
});

test("ReplyHandler - handleEditReply validates messageId parameter", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/edit3",
    components: { platform: "discord", userId: "edit3" },
    path: "/tmp/workspaces/discord/edit3",
    tmpPath: "/tmp/workspaces/discord/edit3/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter({ success: true, messageId: "msg_e3" }),
    channelId: "ch_edit3",
    userId: "edit3",
  };

  await handler.handleSendReply({ message: "First" }, context);

  const result = await handler.handleEditReply({ message: "Edit" }, context);
  assertEquals(result.success, false);
  assertEquals(result.error, "Missing or invalid 'messageId' parameter");
});

test("ReplyHandler - handleEditReply validates message parameter", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/edit4",
    components: { platform: "discord", userId: "edit4" },
    path: "/tmp/workspaces/discord/edit4",
    tmpPath: "/tmp/workspaces/discord/edit4/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter({ success: true, messageId: "msg_e4" }),
    channelId: "ch_edit4",
    userId: "edit4",
    lastSentMessageId: "msg_e4",
  };

  await handler.handleSendReply({ message: "First" }, context);

  // Missing message
  const result1 = await handler.handleEditReply({ messageId: "msg_e4" }, context);
  assertEquals(result1.success, false);
  assertEquals(result1.error, "Missing or invalid 'message' parameter");

  // Empty message
  const result2 = await handler.handleEditReply({ messageId: "msg_e4", message: "   " }, context);
  assertEquals(result2.success, false);
  assertEquals(result2.error, "Message cannot be empty");
});

test("ReplyHandler - handleEditReply handles platform failure", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/edit5",
    components: { platform: "discord", userId: "edit5" },
    path: "/tmp/workspaces/discord/edit5",
    tmpPath: "/tmp/workspaces/discord/edit5/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter(
      { success: true, messageId: "msg_e5" },
      { success: false, error: "Message not found" },
    ),
    channelId: "ch_edit5",
    userId: "edit5",
    lastSentMessageId: "msg_e5",
  };

  await handler.handleSendReply({ message: "First" }, context);

  const result = await handler.handleEditReply(
    { messageId: "msg_e5", message: "Edit" },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(result.error, "Message not found");
});

test("ReplyHandler - handleEditReply allows multiple edits", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/edit6",
    components: { platform: "discord", userId: "edit6" },
    path: "/tmp/workspaces/discord/edit6",
    tmpPath: "/tmp/workspaces/discord/edit6/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter(
      { success: true, messageId: "msg_e6" },
      { success: true, messageId: "msg_e6" },
    ),
    channelId: "ch_edit6",
    userId: "edit6",
    lastSentMessageId: "msg_e6",
  };

  await handler.handleSendReply({ message: "First" }, context);

  const result1 = await handler.handleEditReply(
    { messageId: "msg_e6", message: "Edit 1" },
    context,
  );
  assertEquals(result1.success, true);

  const result2 = await handler.handleEditReply(
    { messageId: "msg_e6", message: "Edit 2" },
    context,
  );
  assertEquals(result2.success, true);
});

test("ReplyHandler - handleEditReply handles thrown exception", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/edit7",
    components: { platform: "discord", userId: "edit7" },
    path: "/tmp/workspaces/discord/edit7",
    tmpPath: "/tmp/workspaces/discord/edit7/tmp",
    isDm: true,
  };

  const throwingAdapter = createMockPlatformAdapter({ success: true, messageId: "msg_e7" });
  throwingAdapter.editMessage = () => {
    throw new Error("Network failure");
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: throwingAdapter,
    channelId: "ch_edit7",
    userId: "edit7",
    lastSentMessageId: "msg_e7",
  };

  await handler.handleSendReply({ message: "First" }, context);

  const result = await handler.handleEditReply(
    { messageId: "msg_e7", message: "Edit" },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(result.error, "Network failure");
});

test("ReplyHandler - handleEditReply handles non-Error exception", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/edit8",
    components: { platform: "discord", userId: "edit8" },
    path: "/tmp/workspaces/discord/edit8",
    tmpPath: "/tmp/workspaces/discord/edit8/tmp",
    isDm: true,
  };

  const throwingAdapter = createMockPlatformAdapter({ success: true, messageId: "msg_e8" });
  throwingAdapter.editMessage = () => {
    throw "string error";
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: throwingAdapter,
    channelId: "ch_edit8",
    userId: "edit8",
    lastSentMessageId: "msg_e8",
  };

  await handler.handleSendReply({ message: "First" }, context);

  const result = await handler.handleEditReply(
    { messageId: "msg_e8", message: "Edit" },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(result.error, "Unknown error");
});

test("ReplyHandler - handleEditReply passes replyToMessageId to editMessage", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/edit9",
    components: { platform: "discord", userId: "edit9" },
    path: "/tmp/workspaces/discord/edit9",
    tmpPath: "/tmp/workspaces/discord/edit9/tmp",
    isDm: true,
  };

  let capturedReplyToMessageId: string | undefined;
  const adapter = createMockPlatformAdapter(
    { success: true, messageId: "msg_e9" },
    { success: true, messageId: "msg_e9" },
  );
  adapter.editMessage = (
    _channelId: string,
    _messageId: string,
    _newContent: string,
    replyToMessageId?: string,
  ) => {
    capturedReplyToMessageId = replyToMessageId;
    return Promise.resolve({ success: true, messageId: "msg_e9" });
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_edit9",
    userId: "edit9",
    lastSentMessageId: "msg_e9",
    replyToMessageId: "trigger_msg_123",
  };

  await handler.handleSendReply({ message: "First" }, context);

  await handler.handleEditReply(
    { messageId: "msg_e9", message: "Edited" },
    context,
  );

  assertEquals(capturedReplyToMessageId, "trigger_msg_123");
});

test("ReplyHandler - handleEditReply passes lastReplyAnchorMessageId to editMessage", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/edit10",
    components: { platform: "discord", userId: "edit10" },
    path: "/tmp/workspaces/discord/edit10",
    tmpPath: "/tmp/workspaces/discord/edit10/tmp",
    isDm: true,
  };

  let capturedAnchor: string | undefined;
  const adapter = createMockPlatformAdapter(
    { success: true, messageId: "msg_e10" },
    { success: true, messageId: "msg_e10" },
  );
  adapter.editMessage = (
    _channelId: string,
    _messageId: string,
    _newContent: string,
    replyToMessageId?: string,
  ) => {
    capturedAnchor = replyToMessageId;
    return Promise.resolve({ success: true, messageId: "msg_e10" });
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_edit10",
    userId: "edit10",
    lastSentMessageId: "msg_e10",
    // The reply was created as a reply to the trigger; a later file send
    // changed the current anchor — the edit must use the recorded anchor.
    replyToMessageId: "file_msg_after",
    lastReplyAnchorMessageId: "trigger_msg_original",
  };

  await handler.handleSendReply({ message: "First" }, context);

  await handler.handleEditReply(
    { messageId: "msg_e10", message: "Edited" },
    context,
  );

  assertEquals(capturedAnchor, "trigger_msg_original");
});

// ============ stripXmlTags tests ============

test("stripXmlTags - strips simple XML tags", () => {
  assertEquals(stripXmlTags("<e>😆</e>"), "😆");
});

test("stripXmlTags - strips multiple different tags", () => {
  assertEquals(stripXmlTags("<e>😆</e> <t>text</t>"), "😆 text");
});

test("stripXmlTags - strips nested-looking tags", () => {
  assertEquals(stripXmlTags("<a><e>😆</e></a>"), "😆");
});

test("stripXmlTags - preserves text without tags", () => {
  assertEquals(stripXmlTags("Hello, world!"), "Hello, world!");
});

test("stripXmlTags - strips multi-character tag names", () => {
  assertEquals(stripXmlTags("<scenario>text</scenario>"), "text");
});

test("stripXmlTags - preserves angle brackets in non-tag contexts", () => {
  assertEquals(stripXmlTags("1 < 2 and 3 > 1"), "1 < 2 and 3 > 1");
});

test("stripXmlTags - handles empty string", () => {
  assertEquals(stripXmlTags(""), "");
});

test("stripXmlTags - strips tags with alphanumeric names", () => {
  assertEquals(stripXmlTags("<h1>Title</h1>"), "Title");
});

test("stripXmlTags - strips self-closing-like tag pairs", () => {
  assertEquals(stripXmlTags("before <r>reaction</r> after"), "before reaction after");
});

// ============ XML tag stripping integration tests ============

test("ReplyHandler - handleSendReply strips XML tags from message", async () => {
  const handler = new ReplyHandler();

  let capturedContent = "";
  const adapter = createMockPlatformAdapter({ success: true, messageId: "msg_xml1" });
  adapter.sendReply = (_channelId: string, content: string) => {
    capturedContent = content;
    return Promise.resolve({ success: true, messageId: "msg_xml1" });
  };

  const workspace: WorkspaceInfo = {
    key: "discord/xml1",
    components: { platform: "discord", userId: "xml1" },
    path: "/tmp/workspaces/discord/xml1",
    tmpPath: "/tmp/workspaces/discord/xml1/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_xml1",
    userId: "xml1",
  };

  const result = await handler.handleSendReply(
    { message: "Hello <e>😆</e> world" },
    context,
  );

  assertEquals(result.success, true);
  assertEquals(capturedContent, "Hello 😆 world");
});

test("ReplyHandler - handleEditReply strips XML tags from message", async () => {
  const handler = new ReplyHandler();

  let capturedContent = "";
  const adapter = createMockPlatformAdapter({ success: true, messageId: "msg_xml2" });
  adapter.editMessage = (
    _channelId: string,
    _messageId: string,
    newContent: string,
  ) => {
    capturedContent = newContent;
    return Promise.resolve({ success: true, messageId: "msg_xml2" });
  };

  const workspace: WorkspaceInfo = {
    key: "discord/xml2",
    components: { platform: "discord", userId: "xml2" },
    path: "/tmp/workspaces/discord/xml2",
    tmpPath: "/tmp/workspaces/discord/xml2/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_xml2",
    userId: "xml2",
    lastSentMessageId: "msg_xml2",
  };

  // Send reply first
  await handler.handleSendReply({ message: "First" }, context);

  const result = await handler.handleEditReply(
    { messageId: "msg_xml2", message: "<scenario>edited</scenario> <e>🎉</e>" },
    context,
  );

  assertEquals(result.success, true);
  assertEquals(capturedContent, "edited 🎉");
});

test("ReplyHandler - handleEditReply skips edit when content is unchanged", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/cmp1",
    components: { platform: "discord", userId: "cmp1" },
    path: "/tmp/workspaces/discord/cmp1",
    tmpPath: "/tmp/workspaces/discord/cmp1/tmp",
    isDm: true,
  };

  const adapter = createMockPlatformAdapter({ success: true, messageId: "msg_cmp1" });
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () =>
    Promise.resolve({
      messageId: "msg_cmp1",
      userId: "user1",
      username: "TestUser",
      content: "Same content",
      timestamp: new Date(),
      isBot: false,
    });

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_cmp1",
    userId: "cmp1",
    lastSentMessageId: "msg_cmp1",
  };

  await handler.handleSendReply({ message: "First reply" }, context);

  const result = await handler.handleEditReply(
    { messageId: "msg_cmp1", message: "Same content" },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(
    result.error,
    "The edit content is the same as the current message content. No changes were made.",
  );
});

test("ReplyHandler - handleEditReply proceeds when content is different", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/cmp2",
    components: { platform: "discord", userId: "cmp2" },
    path: "/tmp/workspaces/discord/cmp2",
    tmpPath: "/tmp/workspaces/discord/cmp2/tmp",
    isDm: true,
  };

  const adapter = createMockPlatformAdapter(
    { success: true, messageId: "msg_cmp2" },
    { success: true, messageId: "msg_cmp2" },
  );
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () =>
    Promise.resolve({
      messageId: "msg_cmp2",
      userId: "user1",
      username: "TestUser",
      content: "Old content",
      timestamp: new Date(),
      isBot: false,
    });

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_cmp2",
    userId: "cmp2",
    lastSentMessageId: "msg_cmp2",
  };

  await handler.handleSendReply({ message: "First reply" }, context);

  const result = await handler.handleEditReply(
    { messageId: "msg_cmp2", message: "New content" },
    context,
  );

  assertEquals(result.success, true);
  assertEquals((result.data as Record<string, unknown>).messageId, "msg_cmp2");
});

test("ReplyHandler - handleEditReply proceeds when fetchMessage returns null", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/cmp3",
    components: { platform: "discord", userId: "cmp3" },
    path: "/tmp/workspaces/discord/cmp3",
    tmpPath: "/tmp/workspaces/discord/cmp3/tmp",
    isDm: true,
  };

  const adapter = createMockPlatformAdapter(
    { success: true, messageId: "msg_cmp3" },
    { success: true, messageId: "msg_cmp3" },
  );
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () =>
    Promise.resolve(null);

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_cmp3",
    userId: "cmp3",
    lastSentMessageId: "msg_cmp3",
  };

  await handler.handleSendReply({ message: "First reply" }, context);

  const result = await handler.handleEditReply(
    { messageId: "msg_cmp3", message: "Updated content" },
    context,
  );

  assertEquals(result.success, true);
});

test("ReplyHandler - handleEditReply proceeds when fetchMessage throws", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/cmp4",
    components: { platform: "discord", userId: "cmp4" },
    path: "/tmp/workspaces/discord/cmp4",
    tmpPath: "/tmp/workspaces/discord/cmp4/tmp",
    isDm: true,
  };

  const adapter = createMockPlatformAdapter(
    { success: true, messageId: "msg_cmp4" },
    { success: true, messageId: "msg_cmp4" },
  );
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () => {
    throw new Error("API error");
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_cmp4",
    userId: "cmp4",
    lastSentMessageId: "msg_cmp4",
  };

  await handler.handleSendReply({ message: "First reply" }, context);

  const result = await handler.handleEditReply(
    { messageId: "msg_cmp4", message: "Updated content" },
    context,
  );

  assertEquals(result.success, true);
});

test("ReplyHandler - handleEditReply compares content after XML strip and unescape", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/cmp5",
    components: { platform: "discord", userId: "cmp5" },
    path: "/tmp/workspaces/discord/cmp5",
    tmpPath: "/tmp/workspaces/discord/cmp5/tmp",
    isDm: true,
  };

  const adapter = createMockPlatformAdapter({ success: true, messageId: "msg_cmp5" });
  // Current content is "hello\nworld" (real newline), new content is "hello\\nworld" (escaped)
  // After unescapeNewlines they should be the same → skips edit
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () =>
    Promise.resolve({
      messageId: "msg_cmp5",
      userId: "user1",
      username: "TestUser",
      content: "hello\nworld",
      timestamp: new Date(),
      isBot: false,
    });

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_cmp5",
    userId: "cmp5",
    lastSentMessageId: "msg_cmp5",
  };

  await handler.handleSendReply({ message: "First reply" }, context);

  // "hello\\nworld" becomes "hello\nworld" after unescape — same as current
  const result = await handler.handleEditReply(
    { messageId: "msg_cmp5", message: "hello\\nworld" },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(
    result.error,
    "The edit content is the same as the current message content. No changes were made.",
  );
});

test("ReplyHandler - handleEditReply success response includes nextAction", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/cmp6",
    components: { platform: "discord", userId: "cmp6" },
    path: "/tmp/workspaces/discord/cmp6",
    tmpPath: "/tmp/workspaces/discord/cmp6/tmp",
    isDm: true,
  };

  const adapter = createMockPlatformAdapter(
    { success: true, messageId: "msg_cmp6" },
    { success: true, messageId: "msg_cmp6" },
  );

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_cmp6",
    userId: "cmp6",
    lastSentMessageId: "msg_cmp6",
  };

  await handler.handleSendReply({ message: "First reply" }, context);

  const result = await handler.handleEditReply(
    { messageId: "msg_cmp6", message: "Edited content" },
    context,
  );

  assertEquals(result.success, true);
  const data = result.data as Record<string, unknown>;
  assertEquals(
    data.nextAction,
    "You have done your job. EXIT IMMEDIATELY or you will be terminated.",
  );
});

// ============ F7: edit-reply scoping to session's own last-sent message ============

test("F7 handleEditReply - rejects foreign messageId (no edit/delete)", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "misskey/f7a",
    components: { platform: "misskey", userId: "f7a" },
    path: "/tmp/workspaces/misskey/f7a",
    tmpPath: "/tmp/workspaces/misskey/f7a/tmp",
    isDm: false,
  };

  let editCalled = false;
  const adapter = createMockPlatformAdapter({ success: true, messageId: "note_A" });
  adapter.editMessage = () => {
    editCalled = true;
    return Promise.resolve({ success: true, messageId: "note_A" });
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "note:note_A",
    userId: "f7a",
    lastSentMessageId: "note_A",
  };

  await handler.handleSendReply({ message: "Original" }, context);

  // Attempt to edit a DIFFERENT (foreign) note from another conversation.
  const result = await handler.handleEditReply(
    { messageId: "note_FOREIGN", message: "hijack" },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(editCalled, false);
});

test("F7 handleEditReply - two consecutive Misskey edits (new ID after delete) both succeed", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "misskey/f7b",
    components: { platform: "misskey", userId: "f7b" },
    path: "/tmp/workspaces/misskey/f7b",
    tmpPath: "/tmp/workspaces/misskey/f7b/tmp",
    isDm: false,
  };

  // Misskey delete-and-recreate returns a NEW note id each edit.
  let editCount = 0;
  const adapter = createMockPlatformAdapter({ success: true, messageId: "note_1" });
  adapter.editMessage = () => {
    editCount++;
    return Promise.resolve({ success: true, messageId: `note_${editCount + 1}` });
  };

  // The Skill API updates lastSentMessageId after each edit; we simulate that here.
  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "note:note_1",
    userId: "f7b",
    lastSentMessageId: "note_1",
  };

  await handler.handleSendReply({ message: "First" }, context);

  // First edit: matches note_1 → succeeds, returns note_2.
  const r1 = await handler.handleEditReply(
    { messageId: "note_1", message: "Edit 1" },
    context,
  );
  assertEquals(r1.success, true);
  assertEquals((r1.data as Record<string, unknown>).messageId, "note_2");

  // Simulate the Skill API updating the tracked last-sent id to the new note.
  context.lastSentMessageId = "note_2";

  // Second edit: must use the NEW id (note_2) to pass scoping.
  const r2 = await handler.handleEditReply(
    { messageId: "note_2", message: "Edit 2" },
    context,
  );
  assertEquals(r2.success, true);
  assertEquals((r2.data as Record<string, unknown>).messageId, "note_3");
});

// --- unescapeNewlines tests ---

test("unescapeNewlines - converts literal backslash-n to newline", () => {
  assertEquals(unescapeNewlines("hello\\nworld"), "hello\nworld");
});

test("unescapeNewlines - converts multiple occurrences", () => {
  assertEquals(unescapeNewlines("a\\nb\\nc"), "a\nb\nc");
});

test("unescapeNewlines - preserves existing real newlines", () => {
  assertEquals(unescapeNewlines("hello\nworld"), "hello\nworld");
});

test("unescapeNewlines - handles empty string", () => {
  assertEquals(unescapeNewlines(""), "");
});

test("unescapeNewlines - handles string without newlines", () => {
  assertEquals(unescapeNewlines("hello world"), "hello world");
});

test("unescapeNewlines - handles mixed real and literal newlines", () => {
  assertEquals(unescapeNewlines("line1\nline2\\nline3"), "line1\nline2\nline3");
});

// ============ get-message tests ============

test("ReplyHandler - handleGetMessage with explicit messageId success", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/gm1",
    components: { platform: "discord", userId: "gm1" },
    path: "/tmp/workspaces/discord/gm1",
    tmpPath: "/tmp/workspaces/discord/gm1/tmp",
    isDm: true,
  };

  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () =>
    Promise.resolve({
      messageId: "msg123",
      userId: "user456",
      username: "TestUser",
      content: "Hello world",
      timestamp: new Date("2024-06-01T12:00:00Z"),
      isBot: false,
    });

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_gm1",
    userId: "gm1",
  };

  const result = await handler.handleGetMessage({ messageId: "msg123" }, context);

  assertEquals(result.success, true);
  const data = result.data as Record<string, unknown>;
  assertEquals(data.messageId, "msg123");
  assertEquals(data.userId, "user456");
  assertEquals(data.username, "TestUser");
  assertEquals(data.content, "Hello world");
  assertEquals(data.isBot, false);
});

test("ReplyHandler - handleGetMessage uses lastSentMessageId fallback", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/gm2",
    components: { platform: "discord", userId: "gm2" },
    path: "/tmp/workspaces/discord/gm2",
    tmpPath: "/tmp/workspaces/discord/gm2/tmp",
    isDm: true,
  };

  let capturedMessageId = "";
  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = (
    _channelId: string,
    messageId: string,
  ) => {
    capturedMessageId = messageId;
    return Promise.resolve({
      messageId,
      userId: "user789",
      username: "BotUser",
      content: "Bot reply",
      timestamp: new Date("2024-06-01T13:00:00Z"),
      isBot: true,
    });
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_gm2",
    userId: "gm2",
    lastSentMessageId: "last_sent_999",
  };

  const result = await handler.handleGetMessage({}, context);

  assertEquals(result.success, true);
  assertEquals(capturedMessageId, "last_sent_999");
});

test("ReplyHandler - handleGetMessage fails with no messageId and no lastSentMessageId", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/gm3",
    components: { platform: "discord", userId: "gm3" },
    path: "/tmp/workspaces/discord/gm3",
    tmpPath: "/tmp/workspaces/discord/gm3/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter(),
    channelId: "ch_gm3",
    userId: "gm3",
  };

  const result = await handler.handleGetMessage({}, context);

  assertEquals(result.success, false);
  assertEquals(
    result.error,
    "Missing 'messageId' parameter and no message has been sent yet in this session.",
  );
});

test("ReplyHandler - handleGetMessage returns error when message not found", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/gm4",
    components: { platform: "discord", userId: "gm4" },
    path: "/tmp/workspaces/discord/gm4",
    tmpPath: "/tmp/workspaces/discord/gm4/tmp",
    isDm: true,
  };

  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () =>
    Promise.resolve(null);

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_gm4",
    userId: "gm4",
  };

  const result = await handler.handleGetMessage({ messageId: "nonexistent" }, context);

  assertEquals(result.success, false);
  assertEquals(result.error, "Message not found: nonexistent");
});

test("ReplyHandler - handleGetMessage handles platform error", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/gm5",
    components: { platform: "discord", userId: "gm5" },
    path: "/tmp/workspaces/discord/gm5",
    tmpPath: "/tmp/workspaces/discord/gm5/tmp",
    isDm: true,
  };

  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () => {
    throw new Error("API connection failed");
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_gm5",
    userId: "gm5",
  };

  const result = await handler.handleGetMessage({ messageId: "msg123" }, context);

  assertEquals(result.success, false);
  assertEquals(result.error, "API connection failed");
});

test("ReplyHandler - handleGetMessage handles non-Error exception", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/gm6",
    components: { platform: "discord", userId: "gm6" },
    path: "/tmp/workspaces/discord/gm6",
    tmpPath: "/tmp/workspaces/discord/gm6/tmp",
    isDm: true,
  };

  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () => {
    throw "string error";
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_gm6",
    userId: "gm6",
  };

  const result = await handler.handleGetMessage({ messageId: "msg123" }, context);

  assertEquals(result.success, false);
  assertEquals(result.error, "Unknown error");
});

test("ReplyHandler - handleGetMessage prefers explicit messageId over lastSentMessageId", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/gm7",
    components: { platform: "discord", userId: "gm7" },
    path: "/tmp/workspaces/discord/gm7",
    tmpPath: "/tmp/workspaces/discord/gm7/tmp",
    isDm: true,
  };

  let capturedMessageId = "";
  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = (
    _channelId: string,
    messageId: string,
  ) => {
    capturedMessageId = messageId;
    return Promise.resolve({
      messageId,
      userId: "user1",
      username: "User",
      content: "Content",
      timestamp: new Date(),
      isBot: false,
    });
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_gm7",
    userId: "gm7",
    lastSentMessageId: "fallback_id",
  };

  await handler.handleGetMessage({ messageId: "explicit_id" }, context);

  assertEquals(capturedMessageId, "explicit_id");
});

test("ReplyHandler - handleGetMessage falls back to lastFileMessageId", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/gm8",
    components: { platform: "discord", userId: "gm8" },
    path: "/tmp/workspaces/discord/gm8",
    tmpPath: "/tmp/workspaces/discord/gm8/tmp",
    isDm: true,
  };

  let capturedMessageId = "";
  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = (
    _channelId: string,
    messageId: string,
  ) => {
    capturedMessageId = messageId;
    return Promise.resolve({
      messageId,
      userId: "bot_user",
      username: "Bot",
      content: "File message",
      timestamp: new Date(),
      isBot: true,
    });
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_gm8",
    userId: "gm8",
    // No text reply sent yet — only a file message
    lastFileMessageId: "file_msg_42",
  };

  const result = await handler.handleGetMessage({}, context);

  assertEquals(result.success, true);
  assertEquals(capturedMessageId, "file_msg_42");
  // `clarify-delivery-recovery-guidance`: the fetched message carries no role
  // LABEL, so the only discriminator the agent has is which ID the lookup used
  // plus what came back. A file message returned through the file fallback is
  // never confirmation that a separate text reply was delivered.
  const data = result.data;
  assert(data !== null && typeof data === "object", "get-message returns message data");
  assertEquals("role" in data, false, "no role label is provided");
  assertEquals(
    "messageId" in data ? data.messageId : undefined,
    "file_msg_42",
    "the returned ID is the file message ID",
  );
  assertEquals("isBot" in data ? data.isBot : undefined, true);
  assertEquals("content" in data ? data.content : undefined, "File message");
});

test("ReplyHandler - handleGetMessage prefers explicit messageId over lastFileMessageId", async () => {
  const handler = new ReplyHandler();

  const workspace: WorkspaceInfo = {
    key: "discord/gm9",
    components: { platform: "discord", userId: "gm9" },
    path: "/tmp/workspaces/discord/gm9",
    tmpPath: "/tmp/workspaces/discord/gm9/tmp",
    isDm: true,
  };

  let capturedMessageId = "";
  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = (
    _channelId: string,
    messageId: string,
  ) => {
    capturedMessageId = messageId;
    return Promise.resolve({
      messageId,
      userId: "user1",
      username: "User",
      content: "Content",
      timestamp: new Date(),
      isBot: false,
    });
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: adapter,
    channelId: "ch_gm9",
    userId: "gm9",
    lastFileMessageId: "fallback_file_msg",
  };

  await handler.handleGetMessage({ messageId: "explicit_file_id" }, context);

  assertEquals(capturedMessageId, "explicit_file_id");
});

const EMAIL_OWNER = "e_" + "1".repeat(64);

function emailMessageWithLocalAttachment(): PlatformMessage {
  return {
    messageId: "email-record-1",
    userId: EMAIL_OWNER,
    username: "sender@example.org",
    content: "Attached",
    timestamp: new Date("2026-01-01T00:00:00Z"),
    isBot: false,
    attachments: [{
      kind: "email-local",
      id: "11111111-1111-4111-8111-111111111111",
      owner: EMAIL_OWNER,
      recordId: "22222222-2222-4222-8222-222222222222",
      attachmentId: "11111111-1111-4111-8111-111111111111",
      filename: "report.pdf",
      mimeType: "application/pdf",
      size: 10,
      isImage: false,
    }],
  };
}

function emailSkillContext(
  adapter: PlatformAdapter,
  prepareEmailMessages: SkillContext["prepareEmailMessages"],
): SkillContext {
  return {
    workspace: {
      key: `email/${EMAIL_OWNER}`,
      components: { platform: "email", userId: EMAIL_OWNER },
      path: `/tmp/workspaces/email/${EMAIL_OWNER}`,
      tmpPath: `/tmp/workspaces/email/${EMAIL_OWNER}/tmp`,
      isDm: true,
    },
    platformAdapter: adapter,
    channelId: `email/${EMAIL_OWNER}/thread`,
    userId: EMAIL_OWNER,
    ...(prepareEmailMessages === undefined ? {} : { prepareEmailMessages }),
  };
}

test("ReplyHandler - handleGetMessage returns current-session staged email attachments", async () => {
  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () =>
    Promise.resolve(emailMessageWithLocalAttachment());
  const context = emailSkillContext(
    adapter,
    (messages) =>
      Promise.resolve(messages.map((message) => ({
        ...message,
        attachments: [{
          ...(message.attachments![0] as LocalEmailAttachment),
          sessionPath: "/workspace/tmp/session-a/attachments/a1/report.pdf",
        }],
      }))),
  );

  const result = await new ReplyHandler().handleGetMessage(
    { messageId: "email-record-1" },
    context,
  );

  assertEquals(result.success, true);
  const data = result.data as { attachments?: LocalEmailAttachment[] };
  assertEquals(
    data.attachments?.[0]?.sessionPath,
    "/workspace/tmp/session-a/attachments/a1/report.pdf",
  );
});

test("ReplyHandler - get-message gives two sessions their own attachment locations", async () => {
  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () =>
    Promise.resolve(emailMessageWithLocalAttachment());
  const handler = new ReplyHandler();
  const prepareFor = (session: string) => (messages: readonly PlatformMessage[]) =>
    Promise.resolve(messages.map((message) => ({
      ...message,
      attachments: [{
        ...(message.attachments![0] as LocalEmailAttachment),
        sessionPath: `/workspace/tmp/${session}/attachments/a1/report.pdf`,
      }],
    })));

  const first = await handler.handleGetMessage(
    { messageId: "email-record-1" },
    emailSkillContext(adapter, prepareFor("session-a")),
  );
  const second = await handler.handleGetMessage(
    { messageId: "email-record-1" },
    emailSkillContext(adapter, prepareFor("session-b")),
  );

  const firstPath = (first.data as { attachments: LocalEmailAttachment[] })
    .attachments[0].sessionPath;
  const secondPath = (second.data as { attachments: LocalEmailAttachment[] })
    .attachments[0].sessionPath;
  assertEquals(firstPath, "/workspace/tmp/session-a/attachments/a1/report.pdf");
  assertEquals(secondPath, "/workspace/tmp/session-b/attachments/a1/report.pdf");
});

test("ReplyHandler - get-message fails explicitly without the staging capability", async () => {
  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () =>
    Promise.resolve(emailMessageWithLocalAttachment());

  const result = await new ReplyHandler().handleGetMessage(
    { messageId: "email-record-1" },
    emailSkillContext(adapter, undefined),
  );

  assertEquals(result.success, false);
  assertEquals(result.error, "email_attachment_unavailable");
});

test("ReplyHandler - get-message hides private detail when staging fails", async () => {
  const adapter = createMockPlatformAdapter();
  (adapter as unknown as { fetchMessage: PlatformAdapter["fetchMessage"] }).fetchMessage = () =>
    Promise.resolve(emailMessageWithLocalAttachment());
  const context = emailSkillContext(
    adapter,
    () => Promise.reject(new Error("/private/archive/report.pdf")),
  );

  const result = await new ReplyHandler().handleGetMessage(
    { messageId: "email-record-1" },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(result.error, "email_attachment_unavailable");
});

// --- Outbound lint integration ---

function lintWorkspace(platform: "discord" | "misskey" | "email" = "discord"): WorkspaceInfo {
  const root = makeTempDirSync({ prefix: "reply-lint-" });
  return {
    key: `${platform}/lint`,
    components: { platform, userId: "lint" },
    path: root,
    tmpPath: root,
    isDm: true,
  };
}

function lintContext(
  workspace: WorkspaceInfo,
  platform: "discord" | "misskey" | "email",
  onSend: (message: string) => void = () => {},
  onEdit: (message: string) => void = () => {},
  currentMessage: PlatformMessage | null = null,
): SkillContext {
  const adapter = {
    platform,
    capabilities: { maxMessageLength: 2000 },
    sendReply: (_channelId: string, message: string) => {
      onSend(message);
      return Promise.resolve({ success: true, messageId: "msg_lint" });
    },
    editMessage: (_channelId: string, _messageId: string, message: string) => {
      onEdit(message);
      return Promise.resolve({ success: true, messageId: "msg_lint" });
    },
    fetchMessage: () => Promise.resolve(currentMessage),
    getUsername: () => Promise.resolve("bot"),
    isSelf: () => false,
  } as unknown as PlatformAdapter;

  return {
    workspace,
    platformAdapter: adapter,
    channelId: "chan",
    userId: "user",
    lastSentMessageId: "msg_lint",
  } as SkillContext;
}

test("ReplyHandler - a lint rejection on Discord delivers nothing and returns the typed result", async () => {
  const sent: string[] = [];
  const lints: number[] = [];
  const outboundLint: OutboundLint = {
    readSource: () => Promise.resolve({ raw: "  checked text  " }),
    run: () => {
      lints.push(1);
      return Promise.resolve({
        ok: false as const,
        result: {
          success: false,
          error: "rejected",
          code: "SKILL_OUTBOUND_LINT_REJECTED",
        },
      });
    },
  };
  const workspace = lintWorkspace("discord");
  try {
    const result = await new ReplyHandler(outboundLint).handleSendReply(
      { message: "posted text", messageFilePath: join(workspace.tmpPath, "reply.md") },
      lintContext(workspace, "discord", (message) => sent.push(message)),
    );

    assertEquals(result.success, false);
    assertEquals(result.code, "SKILL_OUTBOUND_LINT_REJECTED");
    assertEquals(lints.length, 1);
    assertEquals(sent.length, 0);
  } finally {
    fs.rmSync(workspace.path, { recursive: true, force: true });
  }
});

test("ReplyHandler - linting applies to Misskey and bypasses email", async () => {
  const runs: string[] = [];
  const outboundLint: OutboundLint = {
    readSource: (input) => Promise.resolve({ raw: input.text }),
    run: () => {
      runs.push("run");
      return Promise.resolve({ ok: true as const });
    },
  };
  const misskey = lintWorkspace("misskey");
  const email = lintWorkspace("email");
  try {
    await new ReplyHandler(outboundLint).handleSendReply(
      { message: "misskey text" },
      lintContext(misskey, "misskey"),
    );
    assertEquals(runs.length, 1);

    await new ReplyHandler(outboundLint).handleSendReply(
      { message: "email text" },
      lintContext(email, "email"),
    );
    assertEquals(runs.length, 1);
  } finally {
    fs.rmSync(misskey.path, { recursive: true, force: true });
    fs.rmSync(email.path, { recursive: true, force: true });
  }
});

test("ReplyHandler - a payload-path failure and a blank authoritative draft deliver nothing", async () => {
  const sent: string[] = [];
  const runs: string[] = [];
  const outboundLint: OutboundLint = {
    readSource: (input) => {
      if (input.payloadPath === "relative.md") {
        return Promise.resolve({
          failure: {
            success: false,
            error: "payload invalid",
            code: "SKILL_OUTBOUND_PAYLOAD_INVALID",
          },
        });
      }
      return Promise.resolve({ raw: "   \n  " });
    },
    run: () => {
      runs.push("run");
      return Promise.resolve({ ok: true });
    },
  };
  const workspace = lintWorkspace("discord");
  try {
    const invalid = await new ReplyHandler(outboundLint).handleSendReply(
      { message: "posted", messageFilePath: "relative.md" },
      lintContext(workspace, "discord", (message) => sent.push(message)),
    );
    assertEquals(invalid.code, "SKILL_OUTBOUND_PAYLOAD_INVALID");

    const blank = await new ReplyHandler(outboundLint).handleSendReply(
      { message: "posted", messageFilePath: join(workspace.tmpPath, "reply.md") },
      lintContext(workspace, "discord", (message) => sent.push(message)),
    );
    assertEquals(blank.success, false);
    assertEquals(blank.error, "Message cannot be empty");
    assertEquals(runs.length, 0);
    assertEquals(sent.length, 0);
  } finally {
    fs.rmSync(workspace.path, { recursive: true, force: true });
  }
});

test("ReplyHandler - edit-reply lints only when the edit would proceed", async () => {
  const edits: string[] = [];
  const runs: number[] = [];
  let failing = false;
  const outboundLint: OutboundLint = {
    readSource: (input) => Promise.resolve({ raw: input.text }),
    run: () => {
      runs.push(1);
      if (!failing) return Promise.resolve({ ok: true as const });
      return Promise.resolve({
        ok: false as const,
        result: {
          success: false,
          error: "rejected",
          code: "SKILL_OUTBOUND_LINT_REJECTED",
        },
      });
    },
  };
  const handler = new ReplyHandler(outboundLint);
  const workspace = lintWorkspace("discord");
  try {
    // edit-reply requires a prior reply in this workspace/channel.
    await handler.handleSendReply(
      { message: "seed reply" },
      lintContext(workspace, "discord"),
    );
    failing = true;

    const rejected = await handler.handleEditReply(
      {
        messageId: "msg_lint",
        message: "new text",
        messageFilePath: join(workspace.tmpPath, "reply.md"),
      },
      lintContext(workspace, "discord", undefined, (message) => edits.push(message)),
    );
    assertEquals(rejected.code, "SKILL_OUTBOUND_LINT_REJECTED");
    assertEquals(edits.length, 0);
    assertEquals(runs.length, 2);

    // Unchanged content short-circuits BEFORE the checker.
    const current = {
      id: "msg_lint",
      content: "same text",
      authorId: "bot",
    } as unknown as PlatformMessage;
    const unchanged = await handler.handleEditReply(
      { messageId: "msg_lint", message: "same text" },
      lintContext(workspace, "discord", undefined, (message) => edits.push(message), current),
    );
    assertEquals(unchanged.success, false);
    assertEquals(unchanged.error?.includes("same as the current message content"), true);
    assertEquals(runs.length, 2);
    assertEquals(edits.length, 0);
  } finally {
    fs.rmSync(workspace.path, { recursive: true, force: true });
  }
});

test("ReplyHandler - linted staged replies preserve inline Discord emoji at delivery", async () => {
  const workspace = lintWorkspace("discord");
  const checkRoot = makeTempDirSync({ prefix: "reply-lint-check-" });
  try {
    const copy = join(checkRoot, "delivered.md");
    const check = join(checkRoot, "copy.sh");
    fs.writeFileSync(check, `#!/bin/sh\n/bin/cat "$1" > '${copy}'\n`, { mode: 0o755 });
    const payload = join(workspace.tmpPath, "reply.md");
    const raw =
      "第一行 <b>bold</b> <:wave:876320271831793744> \\n second $0.5 <a:wave_anim:223456789012345678>\n第三行";
    fs.writeFileSync(payload, raw);
    const delivered: string[] = [];
    const handler = new ReplyHandler(
      createOutboundLint({ builtIns: [], extraChecks: [check], daemonCwd: checkRoot }),
    );

    const result = await handler.handleSendReply(
      { message: "stale posted text", messageFilePath: payload },
      lintContext(workspace, "discord", (message) => delivered.push(message)),
    );

    assertEquals(result.success, true);
    assertEquals(delivered.length, 1);
    assertEquals(fs.readFileSync(copy, "utf8"), raw);
    assertEquals(
      delivered[0],
      "第一行 bold <:wave:876320271831793744> \n second $0.5 <a:wave_anim:223456789012345678>\n第三行",
    );
  } finally {
    fs.rmSync(workspace.path, { recursive: true, force: true });
    fs.rmSync(checkRoot, { recursive: true, force: true });
  }
});

test("ReplyHandler - edit-reply checker sees the staged bytes and delivery uses them", async () => {
  const workspace = lintWorkspace("discord");
  const checkRoot = makeTempDirSync({ prefix: "reply-lint-edit-" });
  try {
    const copy = join(checkRoot, "delivered.md");
    const check = join(checkRoot, "copy.sh");
    fs.writeFileSync(check, `#!/bin/sh\n/bin/cat "$1" > '${copy}'\n`, { mode: 0o755 });
    const payload = join(workspace.tmpPath, "reply.md");
    fs.writeFileSync(payload, "staged edit $0");
    const edits: string[] = [];
    const handler = new ReplyHandler(
      createOutboundLint({ builtIns: [], extraChecks: [check], daemonCwd: checkRoot }),
    );

    // edit-reply requires a prior reply in this workspace/channel.
    await handler.handleSendReply(
      { message: "seed reply" },
      lintContext(workspace, "discord"),
    );

    const result = await handler.handleEditReply(
      { messageId: "msg_lint", message: "stale edit", messageFilePath: payload },
      lintContext(workspace, "discord", undefined, (message) => edits.push(message)),
    );

    assertEquals(result.success, true);
    assertEquals(fs.readFileSync(copy, "utf8"), "staged edit $0");
    assertEquals(edits, ["staged edit $0"]);
  } finally {
    fs.rmSync(workspace.path, { recursive: true, force: true });
    fs.rmSync(checkRoot, { recursive: true, force: true });
  }
});
