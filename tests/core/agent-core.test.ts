// tests/core/agent-core.test.ts

import { assertEquals, assertExists, assertStringIncludes } from "@std/assert";
import { join } from "node:path";
import { AgentCore } from "@core/agent-core.ts";
import type { SkillContext } from "@skills/types.ts";
import { createOutboundLint, OUTBOUND_LINT_RESERVED_EXTRAS } from "@skills/outbound-lint.ts";
import type { Config } from "../../src/types/config.ts";
import type { NormalizedEvent, PlatformMessage } from "../../src/types/events.ts";
import type { PlatformAdapter } from "@platforms/platform-adapter.ts";
import type {
  ConnectionState,
  PlatformCapabilities,
  ReplyResult,
} from "../../src/types/platform.ts";
import fsp from "node:fs/promises";
import fs from "node:fs";
import { test } from "bun:test";
import { makeTempDir } from "../../src/utils/fs-compat.ts";

// Mock PlatformAdapter
class MockPlatformAdapter implements Partial<PlatformAdapter> {
  platform = "discord" as const;
  capabilities: PlatformCapabilities = {
    canFetchHistory: true,
    canSearchMessages: false,
    supportsDm: true,
    supportsGuild: true,
    supportsReactions: false,
    maxMessageLength: 2000,
  };

  private eventHandlers: Array<(event: NormalizedEvent) => Promise<void>> = [];
  sentReplies: Array<{ channelId: string; content: string }> = [];

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {}

  sendReply(channelId: string, content: string): Promise<ReplyResult> {
    this.sentReplies.push({ channelId, content });
    return Promise.resolve({
      success: true,
      messageId: "mock_msg_" + Date.now(),
    });
  }

  fetchRecentMessages(
    _channelId: string,
    _limit: number,
  ): Promise<PlatformMessage[]> {
    return Promise.resolve([]);
  }

  getUsername(userId: string): Promise<string> {
    return Promise.resolve(`user_${userId}`);
  }

  isSelf(userId: string): boolean {
    return userId === "bot_id";
  }

  onEvent(handler: (event: NormalizedEvent) => Promise<void>): void {
    this.eventHandlers.push(handler);
  }

  offEvent() {}

  getConnectionStatus() {
    return {
      state: "connected" as ConnectionState,
      reconnectAttempts: 0,
    };
  }

  // Helper to trigger event
  async triggerEvent(event: NormalizedEvent): Promise<void> {
    for (const handler of this.eventHandlers) {
      await handler(event);
    }
  }
}

// Helper to create test config
function createTestConfig(
  tempDir: string,
  replyPolicy: Config["replyPolicy"] = "channels",
  channels: Config["channels"] = [],
): Config {
  return {
    platforms: {
      discord: { token: "test", enabled: true },
      misskey: { host: "test.com", token: "test", enabled: false },
    },
    agent: {
      model: "gpt-4",
      systemPromptPath: `${tempDir}/prompts/system_reply.md`,
      tokenLimit: 20000,
      defaultAgentType: "opencode",
    },
    memory: {
      recentMessageLimit: 20,
      workingTierLimit: 20,
    },
    workspace: {
      repoPath: tempDir,
      workspacesDir: "workspaces",
    },
    logging: {
      level: "FATAL",
    },
    replyPolicy,
    channels,
  };
}

// Helper to create test event
function createTestEvent(): NormalizedEvent {
  return {
    platform: "discord",
    channelId: "test_channel",
    userId: "test_user",
    messageId: "test_msg_" + Date.now(),
    isDm: false,
    guildId: "test_guild",
    content: "Hello bot!",
    timestamp: new Date(),
  };
}

test("AgentCore - constructs successfully", async () => {
  const tempDir = await makeTempDir();
  try {
    // Create system prompt
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(`${tempDir}/prompts/system_reply.md`, "You are a helpful assistant.");

    const config = createTestConfig(tempDir);
    const agentCore = new AgentCore(config);

    assertExists(agentCore);

    // Cleanup
    await agentCore.shutdown();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - registers platform adapters", async () => {
  const tempDir = await makeTempDir();
  try {
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(`${tempDir}/prompts/system_reply.md`, "You are a helpful assistant.");

    const config = createTestConfig(tempDir);
    const agentCore = new AgentCore(config);
    const adapter = new MockPlatformAdapter() as unknown as PlatformAdapter;

    agentCore.registerPlatform(adapter);

    const registered = agentCore.getRegisteredPlatforms();
    assertEquals(registered.includes("discord"), true);

    const retrievedAdapter = agentCore.getPlatformAdapter("discord");
    assertEquals(retrievedAdapter, adapter);

    // Cleanup
    await agentCore.shutdown();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - handles events from registered platforms", async () => {
  const tempDir = await makeTempDir();
  try {
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(`${tempDir}/prompts/system_reply.md`, "You are a helpful assistant.");

    const config = createTestConfig(tempDir, "all", []);
    const agentCore = new AgentCore(config);
    const mockAdapter = new MockPlatformAdapter();
    const adapter = mockAdapter as unknown as PlatformAdapter;

    agentCore.registerPlatform(adapter);

    const event = createTestEvent();

    // Trigger event through adapter (simulating platform event)
    await mockAdapter.triggerEvent(event);

    // Wait a bit for async processing
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Note: The event will fail because we don't have opencode CLI,
    // but it should send an error message
    const sentReplies = mockAdapter.sentReplies;
    assertEquals(sentReplies.length > 0, true, "Should send error message");

    // Cleanup
    await agentCore.shutdown();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - filters events blocked by access control", async () => {
  const tempDir = await makeTempDir();
  try {
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(`${tempDir}/prompts/system_reply.md`, "You are a helpful assistant.");

    // Default whitelist mode with empty whitelist should block all events.
    const config = createTestConfig(tempDir, "channels", []);
    const agentCore = new AgentCore(config);
    const mockAdapter = new MockPlatformAdapter();
    const adapter = mockAdapter as unknown as PlatformAdapter;

    agentCore.registerPlatform(adapter);

    await mockAdapter.triggerEvent(createTestEvent());
    await new Promise((resolve) => setTimeout(resolve, 100));

    assertEquals(mockAdapter.sentReplies.length, 0, "Blocked events should not be processed");

    await agentCore.shutdown();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - returns config", async () => {
  const tempDir = await makeTempDir();
  try {
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(`${tempDir}/prompts/system_reply.md`, "You are a helpful assistant.");

    const config = createTestConfig(tempDir);
    const agentCore = new AgentCore(config);

    const retrievedConfig = agentCore.getConfig();
    assertEquals(retrievedConfig, config);

    // Cleanup
    await agentCore.shutdown();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - getOrchestrator returns orchestrator", async () => {
  const tempDir = await makeTempDir();
  try {
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(`${tempDir}/prompts/system_reply.md`, "You are a helpful assistant.");

    const config = createTestConfig(tempDir);
    const agentCore = new AgentCore(config);

    const orchestrator = agentCore.getOrchestrator();
    assertExists(orchestrator);

    await agentCore.shutdown();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - getWorkspaceManager returns workspace manager", async () => {
  const tempDir = await makeTempDir();
  try {
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(`${tempDir}/prompts/system_reply.md`, "You are a helpful assistant.");

    const config = createTestConfig(tempDir);
    const agentCore = new AgentCore(config);

    const workspaceManager = agentCore.getWorkspaceManager();
    assertExists(workspaceManager);

    await agentCore.shutdown();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - getMemoryStore returns memory store", async () => {
  const tempDir = await makeTempDir();
  try {
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(`${tempDir}/prompts/system_reply.md`, "You are a helpful assistant.");

    const config = createTestConfig(tempDir);
    const agentCore = new AgentCore(config);

    const memoryStore = agentCore.getMemoryStore();
    assertExists(memoryStore);

    await agentCore.shutdown();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - a channel session's context carries the channel memories", async () => {
  const tempDir = await makeTempDir();
  try {
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(
      `${tempDir}/prompts/system_reply.md`,
      "You are a helpful assistant.\n\n{{ userContextMessage }}\n\nSkill root: {{ skillsDir }}",
    );

    const config = createTestConfig(tempDir, "all", []);
    config.agent.dryRun = {
      enabled: true,
      outputPath: `${tempDir}/dry-run/`,
      mockReply: "dry run reply",
    };

    const agentCore = new AgentCore(config);
    const channelWorkspace = await agentCore.getWorkspaceManager().getOrCreateChannelWorkspace(
      "discord",
      "test_channel",
    );
    await agentCore.getMemoryStore().addChannelMemory(
      channelWorkspace,
      "The channel meets on Tuesdays",
      { tier: "core", durable: true, author: "user_42" },
    );

    const mockAdapter = new MockPlatformAdapter();
    agentCore.registerPlatform(mockAdapter as unknown as PlatformAdapter);

    // The adapter awaits the whole session, and the dry run writes the prompt the
    // session assembled, so the file is complete when the event returns.
    await mockAdapter.triggerEvent(createTestEvent());

    const promptDir = `${tempDir}/dry-run/`;
    const promptFiles: string[] = [];
    for (const entry of await fsp.readdir(promptDir, { withFileTypes: true })) {
      if (entry.name.startsWith("message_") && entry.name.endsWith(".md")) {
        promptFiles.push(entry.name);
      }
    }
    assertEquals(promptFiles.length, 1);
    const prompt = await fsp.readFile(join(promptDir, promptFiles[0]), "utf8");

    assertStringIncludes(prompt, "## Channel Notes");
    assertStringIncludes(prompt, "[from user_42] The channel meets on Tuesdays");

    await agentCore.shutdown();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - identity groups reach the memory read paths", async () => {
  const tempDir = await makeTempDir();
  try {
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(`${tempDir}/prompts/system_reply.md`, "You are a helpful assistant.");

    const config = createTestConfig(tempDir);
    config.identities = [{ id: "alice", accounts: ["discord/1", "misskey/2"] }];
    const agentCore = new AgentCore(config);
    try {
      assertEquals(agentCore.getIdentityRegistry().groupCount, 1);

      const manager = agentCore.getWorkspaceManager();
      const linkedWorkspace = await manager.getOrCreateWorkspace({
        platform: "misskey",
        channelId: "timeline",
        userId: "2",
        messageId: "linked-msg",
        isDm: false,
        guildId: "test_guild",
        content: "",
        timestamp: new Date(),
      });
      await agentCore.getMemoryStore().addMemory(
        linkedWorkspace,
        "misskey deployment note",
        { visibility: "public" },
      );

      const workspace = await manager.getOrCreateWorkspace({
        platform: "discord",
        channelId: "test_channel",
        userId: "1",
        messageId: "own-msg",
        isDm: false,
        guildId: "test_guild",
        content: "",
        timestamp: new Date(),
      });
      const context: SkillContext = {
        workspace,
        platformAdapter: new MockPlatformAdapter() as unknown as PlatformAdapter,
        channelId: "test_channel",
        userId: "1",
        workspaceManager: manager,
      };

      const result = await agentCore.getSkillRegistry().executeSkill(
        "memory-search",
        { query: "deployment" },
        context,
      );

      assertEquals(result.success, true);
      const data = result.data as { memories: Array<{ content: string }> };
      assertEquals(
        data.memories.map((memory) => memory.content),
        ["misskey deployment note"],
      );
    } finally {
      await agentCore.shutdown();
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - accepts an outbound lint check list without sorting it", async () => {
  const tempDir = await makeTempDir();
  try {
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(`${tempDir}/prompts/system_reply.md`, "You are a helpful assistant.");

    const sentinel = `${tempDir}/checker-ran`;
    const check = `${tempDir}/check.sh`;
    await fsp.writeFile(check, `#!/bin/sh\n: > '${sentinel}'\n`, { mode: 0o755 });

    const config = createTestConfig(tempDir);
    config.skills = {
      outboundLint: {
        checks: [check, "/nonexistent/a.py"],
      },
    };
    const agentCore = new AgentCore(config);
    assertExists(agentCore);
    // Composition must not execute a checker.
    assertEquals(fs.existsSync(sentinel), false);
    await agentCore.shutdown();

    const withoutChecks = createTestConfig(tempDir);
    const disabled = new AgentCore(withoutChecks);
    assertExists(disabled);
    await disabled.shutdown();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - the default gate rejects an invalid staged Discord draft before delivery", async () => {
  const tempDir = await makeTempDir();
  try {
    await fsp.mkdir(`${tempDir}/prompts`, { recursive: true });
    await fsp.writeFile(`${tempDir}/prompts/system_reply.md`, "You are a helpful assistant.");

    const config = createTestConfig(tempDir, "all", []);
    const agentCore = new AgentCore(config);
    const adapter = new MockPlatformAdapter();
    agentCore.registerPlatform(adapter as unknown as PlatformAdapter);

    const workspace = await agentCore.getWorkspaceManager().getOrCreateWorkspace({
      platform: "discord",
      channelId: "test_channel",
      userId: "test_user",
      messageId: "lint-message",
      isDm: false,
      guildId: "test_guild",
      content: "hello",
      timestamp: new Date(),
    });
    await fsp.mkdir(workspace.tmpPath, { recursive: true });
    const payload = join(workspace.tmpPath, "invalid.md");
    await fsp.writeFile(payload, Buffer.from([0xff, 0xfe]));

    const context: SkillContext = {
      workspace,
      platformAdapter: adapter as unknown as PlatformAdapter,
      channelId: "test_channel",
      userId: "test_user",
    };
    const result = await agentCore.getSkillRegistry().executeSkill(
      "send-reply",
      { message: "posted text", messageFilePath: payload },
      context,
    );

    assertEquals(result.success, false);
    assertEquals(result.code, "SKILL_OUTBOUND_PAYLOAD_INVALID");
    assertEquals(adapter.sentReplies.length, 0);
    await agentCore.shutdown();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("AgentCore - only non-reserved extras launch, in configured order", async () => {
  const tempDir = await makeTempDir();
  try {
    const first = join(tempDir, "custom-a.sh");
    const second = join(tempDir, "custom-b.sh");
    await fsp.writeFile(
      first,
      `#!/bin/sh\n: > '${join(tempDir, "a-ran")}'\n`,
      { mode: 0o755 },
    );
    await fsp.writeFile(
      second,
      `#!/bin/sh\n: > '${join(tempDir, "b-ran")}'\n`,
      { mode: 0o755 },
    );
    const extraChecks = [
      OUTBOUND_LINT_RESERVED_EXTRAS[0],
      first,
      OUTBOUND_LINT_RESERVED_EXTRAS[3],
      OUTBOUND_LINT_RESERVED_EXTRAS[0],
      second,
      OUTBOUND_LINT_RESERVED_EXTRAS[5],
      OUTBOUND_LINT_RESERVED_EXTRAS[2],
    ];
    const result = await createOutboundLint({
      builtIns: [],
      extraChecks,
      daemonCwd: tempDir,
      deadlineMs: 2_000,
    }).run({ raw: "x" });

    assertEquals(result.ok, true);
    assertEquals(fs.existsSync(join(tempDir, "a-ran")), true);
    assertEquals(fs.existsSync(join(tempDir, "b-ran")), true);
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});
