// tests/skill-api/server.test.ts

import { assert, assertEquals, assertExists, assertFalse, assertStringIncludes } from "@std/assert";
import { SkillAPIServer } from "../../src/skill-api/server.ts";
import { SessionRegistry } from "../../src/skill-api/session-registry.ts";
import { SkillRegistry } from "../../src/skills/registry.ts";
import type { OutboundLint } from "../../src/skills/outbound-lint.ts";
import { MemoryStore } from "../../src/core/memory-store.ts";
import { createSkillJwt } from "../../src/utils/skill-jwt.ts";
import { WorkspaceManager } from "../../src/core/workspace-manager.ts";
import type { PlatformAdapter } from "../../src/platforms/platform-adapter.ts";
import type { PlatformMessage, QuotedNote } from "../../src/types/events.ts";
import type { ReplyResult, SendFileResult } from "../../src/types/platform.ts";
import type { EmailComposeMailService } from "../../src/skills/email-handler.ts";
import { normalizeEmailMailbox } from "../../src/platforms/email/email-identity.ts";
import type { EmailReminderSession } from "../../src/types/reminder.ts";
import { EmailMessageStore } from "../../src/platforms/email/message-store.ts";
import { createEmailAttachmentPreparation } from "../../src/platforms/email/attachment-preparation.ts";
import fsp from "node:fs/promises";
import { test } from "bun:test";
import { makeTempDir } from "../../src/utils/fs-compat.ts";

// Build request headers, optionally with the per-session caller token (F13).
function jsonHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

// --- JWT skill auth helpers (per-session HS256 JWT presentation) ---
const TEST_SKILL_SECRET = "0123456789abcdef0123456789abcdef01"; // 36 bytes (>= 32)

async function makeSessionJwt(
  sessionRegistry: SessionRegistry,
  sessionId: string,
): Promise<string> {
  const session = sessionRegistry.get(sessionId)!;
  const callerToken = sessionRegistry.getCallerToken(sessionId) ?? "";
  return await createSkillJwt(TEST_SKILL_SECRET, {
    sub: sessionId,
    channel: session.channelId,
    jti: callerToken,
  });
}

// Helper to wait for server to be ready
async function waitForServer(port: number, maxAttempts = 10): Promise<boolean> {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const response = await fetch(`http://localhost:${port}/api/skill/test`);
      await response.body?.cancel();
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  return false;
}

test("SkillAPIServer - constructs successfully", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port: 3002,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    assertExists(server);

    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - starts and stops", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const port = 3003;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Server should be running (POST to invalid skill returns 404)
    const response = await fetch(`http://localhost:${port}/api/skill/test`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ sessionId: "test" }),
    });
    await response.text(); // Consume the body
    assertEquals(response.status, 401); // Invalid session

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - handles OPTIONS preflight", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const port = 3004;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/test`, {
      method: "OPTIONS",
    });

    assertEquals(response.status, 204);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - rejects non-POST methods", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const port = 3005;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/test`, {
      method: "GET",
    });

    assertEquals(response.status, 405);
    const body = await response.json();
    assertEquals(body.success, false);
    assertEquals(body.error, "Method not allowed");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - returns 404 for invalid routes", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const port = 3006;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/invalid/path`, {
      method: "POST",
    });

    assertEquals(response.status, 404);
    const body = await response.json();
    assertEquals(body.success, false);
    assertEquals(body.error, "Not found");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - validates session ID", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const port = 3007;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Test with missing sessionId
    const response1 = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({}),
    });

    assertEquals(response1.status, 400);
    const body1 = await response1.json();
    assertEquals(body1.success, false);
    assertEquals(body1.error, "Missing sessionId");

    // Test with invalid sessionId
    const response2 = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ sessionId: "invalid-session-id" }),
    });

    assertEquals(response2.status, 401);
    const body2 = await response2.json();
    assertEquals(body2.success, false);
    assertEquals(body2.error, "Invalid or expired session");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - validates skill name", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    // Create a valid session
    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      // oxlint-disable-next-line typescript/no-explicit-any
      platformAdapter: {} as any,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3008;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Test with unknown skill
    const response = await fetch(`http://localhost:${port}/api/skill/unknown-skill`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId }),
    });

    assertEquals(response.status, 404);
    const body = await response.json();
    assertEquals(body.success, false);
    assertEquals(body.error?.includes("Unknown skill"), true);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - allows multiple replies within limit", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    // Create workspace
    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "test123" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3009;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // First reply should succeed (limit is now 1)
    const response = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Message 1" },
      }),
    });

    assertEquals(response.status, 200);
    const body = await response.json();
    assertEquals(body.success, true);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - send-reply rejected after reaching limit", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "test123" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3010;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Send 1 successful reply (new limit is 1)
    const response1 = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Message 1" },
      }),
    });
    await response1.json();

    // 2nd reply should be rejected with 429
    const response4 = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Fourth message" },
      }),
    });

    assertEquals(response4.status, 429);
    const body4 = await response4.json();
    assertEquals(body4.success, false);
    assertEquals(body4.error?.includes("edit-reply"), true);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - reply count not incremented on failed send-reply", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: false, error: "Platform error" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3011;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Send a reply that will fail
    const response = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Test message" },
      }),
    });
    await response.json();

    // Reply count should still be 0
    assertEquals(sessionRegistry.getReplyCount(sessionId), 0);
    // `clarify-delivery-recovery-guidance`: the ambiguity the recovery guidance
    // must not read as a negative acknowledgement. A platform failure with no
    // message ID leaves the session UNRESPONDED (so the missing-response retry
    // still applies) and records NO text-reply anchor — there is nothing to
    // inspect the delivered text with, and nothing proves the reply arrived.
    assertEquals(sessionRegistry.hasReplySent(sessionId), false);
    assertEquals(sessionRegistry.getLastSentMessageId(sessionId), undefined);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - edit-reply not affected by reply limit", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "test123" }),
      editMessage: () => Promise.resolve({ success: true, messageId: "test123" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3012;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Send 1 reply to reach the limit (new limit is 1)
    const replyResponse = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Message 1" },
      }),
    });
    await replyResponse.json();

    // edit-reply should still work
    const editResponse = await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { messageId: "test123", message: "Edited message" },
      }),
    });

    assertEquals(editResponse.status, 200);
    const editBody = await editResponse.json();
    assertEquals(editBody.success, true);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - reply count incremented even on rejection", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "test123" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3013;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // First reply succeeds
    const response1 = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Message 1" },
      }),
    });
    assertEquals(response1.status, 200);
    await response1.json();
    assertEquals(sessionRegistry.getReplyCount(sessionId), 1);

    // Second reply rejected but count still increments
    const response2 = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Message 2" },
      }),
    });
    assertEquals(response2.status, 429);
    await response2.json();
    assertEquals(sessionRegistry.getReplyCount(sessionId), 2);

    // Third reply rejected, count increments again
    const response3 = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Message 3" },
      }),
    });
    assertEquals(response3.status, 429);
    await response3.json();
    assertEquals(sessionRegistry.getReplyCount(sessionId), 3);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - doom-loop triggers agent termination on 4th attempt", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "test123" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    // Set up termination callback tracker
    let terminateCalled = false;
    sessionRegistry.setTerminateCallback(sessionId, () => {
      terminateCalled = true;
      return Promise.resolve();
    });

    const port = 3014;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Send 4 replies: 1 succeeds, 3 rejected, 4th triggers termination
    for (let i = 1; i <= 4; i++) {
      const response = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
        method: "POST",
        headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
        body: JSON.stringify({
          sessionId,
          parameters: { message: `Message ${i}` },
        }),
      });
      await response.json();
    }

    // Wait for setTimeout(100ms) to fire
    await new Promise((resolve) => setTimeout(resolve, 200));

    assertEquals(terminateCalled, true);
    assertEquals(sessionRegistry.getReplyCount(sessionId), 4);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - no crash when onTerminateRequest not set on doom-loop", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "test123" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    // Do NOT set onTerminateRequest callback

    const port = 3015;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Send 4 replies without termination callback — should not crash
    for (let i = 1; i <= 4; i++) {
      const response = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
        method: "POST",
        headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
        body: JSON.stringify({
          sessionId,
          parameters: { message: `Message ${i}` },
        }),
      });
      const body = await response.json();
      if (i === 1) {
        assertEquals(response.status, 200);
        assertEquals(body.success, true);
      } else {
        assertEquals(response.status, 429);
        assertEquals(body.success, false);
      }
    }

    // Wait for setTimeout to fire (should be no-op since callback is not set)
    await new Promise((resolve) => setTimeout(resolve, 200));

    // No crash occurred — test passes
    assertEquals(sessionRegistry.getReplyCount(sessionId), 4);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - send-reply success updates lastSentMessageId", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "sent_msg_001" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    // Verify no lastSentMessageId initially
    assertEquals(sessionRegistry.getLastSentMessageId(sessionId), undefined);

    const port = 3016;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Hello!" },
      }),
    });

    assertEquals(response.status, 200);
    const body = await response.json();
    assertEquals(body.success, true);

    // Verify lastSentMessageId was updated
    assertEquals(sessionRegistry.getLastSentMessageId(sessionId), "sent_msg_001");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - edit-reply success updates lastSentMessageId", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "original_msg" }),
      editMessage: () => Promise.resolve({ success: true, messageId: "edited_msg_new" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3017;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // First send a reply
    const sendResponse = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Original" },
      }),
    });
    await sendResponse.json();
    assertEquals(sessionRegistry.getLastSentMessageId(sessionId), "original_msg");

    // Now edit the reply
    const editResponse = await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { messageId: "original_msg", message: "Edited" },
      }),
    });

    assertEquals(editResponse.status, 200);
    const editBody = await editResponse.json();
    assertEquals(editBody.success, true);

    // Verify lastSentMessageId was updated to the new ID from edit
    assertEquals(sessionRegistry.getLastSentMessageId(sessionId), "edited_msg_new");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - get-message skill via API", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      fetchMessage: () =>
        Promise.resolve({
          messageId: "fetched_msg",
          userId: "user_abc",
          username: "SomeUser",
          content: "Hello from platform",
          timestamp: new Date("2024-07-01T10:00:00Z"),
          isBot: false,
        }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3018;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/get-message`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { messageId: "fetched_msg" },
      }),
    });

    assertEquals(response.status, 200);
    const body = await response.json();
    assertEquals(body.success, true);
    assertEquals(body.data.messageId, "fetched_msg");
    assertEquals(body.data.userId, "user_abc");
    assertEquals(body.data.content, "Hello from platform");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - get-message uses lastSentMessageId from session", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    let capturedMessageId = "";
    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "sent_for_get" }),
      fetchMessage: (_channelId: string, messageId: string) => {
        capturedMessageId = messageId;
        return Promise.resolve({
          messageId,
          userId: "bot_user",
          username: "Bot",
          content: "Bot's message",
          timestamp: new Date("2024-07-01T12:00:00Z"),
          isBot: true,
        });
      },
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3019;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // First send a reply to set lastSentMessageId
    const sendResponse = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Hello!" },
      }),
    });
    await sendResponse.json();

    // Now call get-message without messageId — should use lastSentMessageId
    const getResponse = await fetch(`http://localhost:${port}/api/skill/get-message`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: {},
      }),
    });

    assertEquals(getResponse.status, 200);
    const body = await getResponse.json();
    assertEquals(body.success, true);
    assertEquals(capturedMessageId, "sent_for_get");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - edit-reply succeeds for first 2 calls", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "sent_msg_001" }),
      editMessage: () => Promise.resolve({ success: true, messageId: "edited_msg_001" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3020;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Send initial reply to get a messageId
    const sendResponse = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Initial message" },
      }),
    });
    await sendResponse.json();

    // First edit — should succeed (editCount: 0 → 1)
    const editResponse1 = await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { messageId: "sent_msg_001", message: "First edit" },
      }),
    });
    assertEquals(editResponse1.status, 200);
    const editBody1 = await editResponse1.json();
    assertEquals(editBody1.success, true);
    assertEquals(sessionRegistry.getEditCount(sessionId), 1);

    // Second edit — should succeed (editCount: 1 → 2)
    const editResponse2 = await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { messageId: "edited_msg_001", message: "Second edit" },
      }),
    });
    assertEquals(editResponse2.status, 200);
    const editBody2 = await editResponse2.json();
    assertEquals(editBody2.success, true);
    assertEquals(sessionRegistry.getEditCount(sessionId), 2);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - edit-reply rejected on 3rd call and triggers termination", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "sent_msg_001" }),
      editMessage: () => Promise.resolve({ success: true, messageId: "edited_msg_001" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    let terminateCalled = false;
    sessionRegistry.setTerminateCallback(sessionId, () => {
      terminateCalled = true;
      return Promise.resolve();
    });

    const port = 3021;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Send initial reply
    await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Initial message" },
      }),
    }).then((r) => r.json());

    // Edit 1 — succeeds (editCount: 0 → 1)
    await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { messageId: "sent_msg_001", message: "First edit" },
      }),
    }).then((r) => r.json());

    // Edit 2 — succeeds (editCount: 1 → 2)
    await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { messageId: "edited_msg_001", message: "Second edit" },
      }),
    }).then((r) => r.json());

    assertEquals(sessionRegistry.getEditCount(sessionId), 2);

    // Edit 3 — should be rejected (editCount=2 >= 3) and trigger termination
    const editResponse3 = await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { messageId: "edited_msg_001", message: "Third edit" },
      }),
    });
    assertEquals(editResponse3.status, 429);
    const editBody3 = await editResponse3.json();
    assertEquals(editBody3.success, false);
    assertEquals(editBody3.error?.includes("Edit limit reached"), true);

    // editCount should NOT increment on rejected call (rejection happens before execution)
    assertEquals(sessionRegistry.getEditCount(sessionId), 2);

    // Wait for setTimeout(100ms) to fire
    await new Promise((resolve) => setTimeout(resolve, 200));
    assertEquals(terminateCalled, true);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - edit-reply no crash when onTerminateRequest not set", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "sent_msg_001" }),
      editMessage: () => Promise.resolve({ success: true, messageId: "edited_msg_001" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    // Do NOT set onTerminateRequest

    const port = 3022;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Send initial reply
    await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Initial message" },
      }),
    }).then((r) => r.json());

    // Execute 2 successful edits to bring editCount to 2. The edit-reply is scoped to the
    // session's last-sent message (F7); since editMessage here returns "edited_msg_001",
    // the tracked lastSentMessageId is "sent_msg_001" for the first edit and
    // "edited_msg_001" for the second.
    const editIds = ["sent_msg_001", "edited_msg_001"];
    for (let i = 1; i <= 2; i++) {
      await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
        method: "POST",
        headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
        body: JSON.stringify({
          sessionId,
          parameters: { messageId: editIds[i - 1], message: `Edit ${i}` },
        }),
      }).then((r) => r.json());
    }

    // 3rd edit should be rejected but not crash (no termination callback)
    const editResponse3 = await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { messageId: "edited_msg_001", message: "Third edit" },
      }),
    });
    assertEquals(editResponse3.status, 429);
    const editBody3 = await editResponse3.json();
    assertEquals(editBody3.success, false);

    // Wait for setTimeout to fire (should be no-op)
    await new Promise((resolve) => setTimeout(resolve, 200));

    // No crash — test passes
    assertEquals(sessionRegistry.getEditCount(sessionId), 2);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - edit-reply count independent from reply count", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: {
        platform: "discord" as const,
        userId: "123",
      },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "sent_msg_001" }),
      editMessage: () => Promise.resolve({ success: true, messageId: "edited_msg_001" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3023;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Send 1 reply — replyCount=1, editCount=0
    const sendResponse = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { message: "Initial message" },
      }),
    });
    assertEquals(sendResponse.status, 200);
    await sendResponse.json();
    assertEquals(sessionRegistry.getReplyCount(sessionId), 1);
    assertEquals(sessionRegistry.getEditCount(sessionId), 0);

    // Edit reply once — editCount=1, replyCount still 1
    const editResponse = await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { messageId: "sent_msg_001", message: "Edited" },
      }),
    });
    assertEquals(editResponse.status, 200);
    await editResponse.json();
    assertEquals(sessionRegistry.getEditCount(sessionId), 1);
    assertEquals(sessionRegistry.getReplyCount(sessionId), 1);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - skill API call refreshes session timeout", async () => {
  const tempDir = await makeTempDir();
  try {
    // Create workspace directory structure for memory-stats
    await fsp.mkdir(`${tempDir}/workspaces/discord/123`, { recursive: true });

    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const port = 3024;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );

    server.start();
    await waitForServer(port);

    // Register session with short timeout (500ms)
    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: {
        key: "discord/123",
        components: { platform: "discord" as const, userId: "123" },
        path: `${tempDir}/workspaces/discord/123`,
        tmpPath: `${tempDir}/workspaces/discord/123/tmp`,
        isDm: false,
      },
      // oxlint-disable-next-line typescript/no-explicit-any
      platformAdapter: { platform: "discord" } as any,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "789",
        isDm: false,
        guildId: "",
        content: "test",
        timestamp: new Date(),
        // oxlint-disable-next-line typescript/no-explicit-any
      } as any,
    });

    // Wait 300ms (past half the original timeout)
    await new Promise((r) => setTimeout(r, 300));

    // Make a skill API call to refresh timeout
    const response = await fetch(`http://localhost:${port}/api/skill/memory-stats`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: {} }),
    });
    const result = await response.json();
    assertEquals(result.success, true);

    // Wait another 300ms (total 600ms from start, exceeds original 500ms timeout,
    // but only 300ms from the touch via API call)
    await new Promise((r) => setTimeout(r, 300));

    // Session should still be valid because the API call refreshed the timeout
    const session = sessionRegistry.get(sessionId);
    assertExists(session);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

// 8.4: edit-reply writes reply_edited audit entry
test("SkillAPIServer - edit-reply success writes reply_edited audit entry", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const mockWorkspace = {
      key: "test/123",
      components: { platform: "discord" as const, userId: "123" },
      path: tempDir,
      tmpPath: tempDir + "/tmp",
      isDm: false,
    };

    const mockAdapter = {
      sendReply: () => Promise.resolve({ success: true, messageId: "original_msg" }),
      editMessage: () => Promise.resolve({ success: true, messageId: "edited_msg" }),
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any;

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      platformAdapter: mockAdapter,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    // Attach audit writer
    const { SessionAuditWriter } = await import("@core/audit-logger.ts");
    const auditDir = `${tempDir}/audit`;
    const auditWriter = new SessionAuditWriter(auditDir, "discord", "123", sessionId, {
      enabled: true,
      retentionDays: 7,
      hashContent: false,
      includedPhases: [],
    });
    sessionRegistry.setAuditWriter(sessionId, auditWriter);

    const port = 3025;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );
    server.start();
    await waitForServer(port);

    // Send initial reply
    await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: { message: "Original" } }),
    }).then((r) => r.json());

    // Edit reply
    const editResponse = await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { messageId: "original_msg", message: "Edited content" },
      }),
    });
    assertEquals(editResponse.status, 200);
    await editResponse.json();

    // Wait for async audit writes
    await new Promise((r) => setTimeout(r, 200));

    // Read audit file and verify reply_edited entry
    const auditPath = `${auditDir}/discord/123/${sessionId}.jsonl`;
    const content = await fsp.readFile(auditPath, "utf8");
    const entries = content.trim().split("\n").map((l: string) => JSON.parse(l));
    const editedEntry = entries.find((e: { phase: string }) => e.phase === "reply_edited");
    assertExists(editedEntry);
    assertEquals(editedEntry.data.originalMessageId, "original_msg");
    assertEquals(editedEntry.data.replyLength, 14);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

// 8.5: memory-save writes memory_operation audit entry
test("SkillAPIServer - memory-save writes memory_operation audit entry", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const wsDir = `${tempDir}/workspaces/discord/123`;
    await fsp.mkdir(wsDir, { recursive: true });

    const mockWorkspace = {
      key: "discord/123",
      components: { platform: "discord" as const, userId: "123" },
      path: wsDir,
      tmpPath: wsDir + "/tmp",
      isDm: false,
    };

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      // oxlint-disable-next-line typescript/no-explicit-any
      platformAdapter: {} as any,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const { SessionAuditWriter } = await import("@core/audit-logger.ts");
    const auditDir = `${tempDir}/audit`;
    const auditWriter = new SessionAuditWriter(auditDir, "discord", "123", sessionId, {
      enabled: true,
      retentionDays: 7,
      hashContent: false,
      includedPhases: [],
    });
    sessionRegistry.setAuditWriter(sessionId, auditWriter);

    const port = 3026;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );
    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/memory-save`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { content: "User likes cats", visibility: "public", tier: "working" },
      }),
    });
    assertEquals(response.status, 200);
    await response.json();

    await new Promise((r) => setTimeout(r, 200));

    const auditPath = `${auditDir}/discord/123/${sessionId}.jsonl`;
    const content = await fsp.readFile(auditPath, "utf8");
    const entries = content.trim().split("\n").map((l: string) => JSON.parse(l));
    const memEntry = entries.find((e: { phase: string }) => e.phase === "memory_operation");
    assertExists(memEntry);
    assertEquals(memEntry.data.operation, "save");
    assertEquals(memEntry.data.visibility, "public");
    assertEquals(memEntry.data.tier, "working");
    assertEquals(auditWriter.getSummaryCounters().memoryOpsCount, 1);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

// 8.5: memory-search writes memory_operation audit entry
test("SkillAPIServer - memory-search writes memory_operation audit entry", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const wsDir = `${tempDir}/workspaces/discord/123`;
    await fsp.mkdir(wsDir, { recursive: true });

    const mockWorkspace = {
      key: "discord/123",
      components: { platform: "discord" as const, userId: "123" },
      path: wsDir,
      tmpPath: wsDir + "/tmp",
      isDm: false,
    };

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: mockWorkspace,
      // oxlint-disable-next-line typescript/no-explicit-any
      platformAdapter: {} as any,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const { SessionAuditWriter } = await import("@core/audit-logger.ts");
    const auditDir = `${tempDir}/audit`;
    const auditWriter = new SessionAuditWriter(auditDir, "discord", "123", sessionId, {
      enabled: true,
      retentionDays: 7,
      hashContent: false,
      includedPhases: [],
    });
    sessionRegistry.setAuditWriter(sessionId, auditWriter);

    const port = 3027;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );
    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/memory-search`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { query: "cats" },
      }),
    });
    assertEquals(response.status, 200);
    await response.json();

    await new Promise((r) => setTimeout(r, 200));

    const auditPath = `${auditDir}/discord/123/${sessionId}.jsonl`;
    const content = await fsp.readFile(auditPath, "utf8");
    const entries = content.trim().split("\n").map((l: string) => JSON.parse(l));
    const memEntry = entries.find((e: { phase: string }) => e.phase === "memory_operation");
    assertExists(memEntry);
    assertEquals(memEntry.data.operation, "search");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

// ============ Send-file quota, doom-loop, and audit tests ============

function createSendFileRig(
  tempDir: string,
  options?: { hashContent?: boolean; adapter?: unknown; outboundLint?: OutboundLint },
) {
  const sessionRegistry = new SessionRegistry();
  const workspaceManager = new WorkspaceManager({
    repoPath: tempDir,
    workspacesDir: "workspaces",
  });
  const memoryStore = new MemoryStore(workspaceManager, {});
  const skillRegistry = new SkillRegistry(
    memoryStore,
    undefined,
    undefined,
    { enabled: true, allowedExtensions: [] },
    undefined,
    undefined,
    undefined,
    options?.outboundLint,
  );

  const mockWorkspace = {
    key: "discord/123",
    components: { platform: "discord" as const, userId: "123" },
    path: tempDir,
    tmpPath: tempDir + "/tmp",
    isDm: false,
  };

  const mockAdapter = options?.adapter ?? {
    platform: "discord",
    sendFile: () =>
      Promise.resolve({
        success: true,
        messageId: "file_msg_1",
        messageIds: ["file_msg_1"],
      }),
    // oxlint-disable-next-line typescript/no-explicit-any
  } as any;

  const sessionId = sessionRegistry.register({
    platform: "discord",
    channelId: "456",
    userId: "123",
    isDm: false,
    workspace: mockWorkspace,
    platformAdapter: mockAdapter,
    triggerEvent: {
      platform: "discord",
      channelId: "456",
      userId: "123",
      messageId: "msg_trigger",
      isDm: false,
      guildId: "",
      content: "",
      timestamp: new Date(),
    },
  });

  return { sessionRegistry, skillRegistry, sessionId, mockWorkspace };
}

test("SkillAPIServer - send-file rejected after one successful call", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir);
    await fsp.writeFile(`${rig.mockWorkspace.path}/a.txt`, "aaa");

    const port = 3101;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    const callSendFile = async (filePaths: string[]) =>
      fetch(`http://localhost:${port}/api/skill/send-file`, {
        method: "POST",
        headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
        body: JSON.stringify({ sessionId: rig.sessionId, parameters: { filePaths } }),
      });

    const response1 = await callSendFile(["a.txt"]);
    const body1 = await response1.json();
    assertEquals(response1.status, 200, JSON.stringify(body1));
    assertEquals(body1.success, true);

    // Second send-file (different parameters to bypass the dedup cache) must be
    // rejected with 429
    const response2 = await callSendFile(["b.txt"]);
    assertEquals(response2.status, 429);
    const body2 = await response2.json();
    assertEquals(body2.success, false);
    assertEquals(body2.error?.includes("File send limit reached"), true);

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

// `clarify-delivery-recovery-guidance`: only a failure that happened BEFORE any
// platform send leaves the file slot unused, and the corrected invocation in
// the same session then delivers exactly once. The payload/argument errors the
// recovery table lists as "confirmed pre-delivery failure" are rejected by the
// script before the Skill API is called; an unreadable path is the equivalent
// server-side preflight rejection and must behave the same way for the quota.
test("SkillAPIServer - send-file preflight rejection leaves the slot unused and a corrected call delivers", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir);
    await fsp.writeFile(`${rig.mockWorkspace.path}/good.png`, "content");

    const port = 3109;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    const callSendFile = async (filePaths: string[]) =>
      fetch(`http://localhost:${port}/api/skill/send-file`, {
        method: "POST",
        headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
        body: JSON.stringify({ sessionId: rig.sessionId, parameters: { filePaths } }),
      });

    // Preflight rejection: the file does not exist, so nothing was dispatched.
    const rejected = await callSendFile(["missing.png"]);
    assertEquals(rejected.status, 400);
    const rejectedBody = await rejected.json();
    assertEquals(rejectedBody.success, false);
    assertEquals(rig.sessionRegistry.getFileSendCount(rig.sessionId), 0);
    assertEquals(rig.sessionRegistry.hasFileSent(rig.sessionId), false);

    // The corrected invocation still has the slot and delivers exactly once.
    const corrected = await callSendFile(["good.png"]);
    assertEquals(corrected.status, 200);
    const correctedBody = await corrected.json();
    assertEquals(correctedBody.success, true);
    assertEquals(rig.sessionRegistry.getFileSendCount(rig.sessionId), 1);
    assertEquals(rig.sessionRegistry.hasFileSent(rig.sessionId), true);
    assertEquals(rig.sessionRegistry.getLastFileMessageId(rig.sessionId), "file_msg_1");

    // The consumed slot is real: a further call is rejected by the quota.
    const afterDelivery = await callSendFile(["good.png", "missing.png"]);
    assertEquals(afterDelivery.status, 429);
    await afterDelivery.json();

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - send-file quota not consumed on total failure (rollback)", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir, {
      adapter: {
        sendFile: () => Promise.resolve({ success: false, error: "Platform error" }),
        // oxlint-disable-next-line typescript/no-explicit-any
      } as any,
    });
    await fsp.writeFile(`${rig.mockWorkspace.path}/a.txt`, "aaa");

    const port = 3102;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    const callSendFile = async (filePath: string) =>
      fetch(`http://localhost:${port}/api/skill/send-file`, {
        method: "POST",
        headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
        body: JSON.stringify({
          sessionId: rig.sessionId,
          parameters: { filePaths: [filePath] },
        }),
      });

    // First attempt fails entirely → slot rolled back
    const response1 = await callSendFile("a.txt");
    assertEquals(response1.status, 400);
    await response1.json();

    // Second attempt (different parameters to bypass the dedup cache) still
    // allowed — the failed attempt did not consume the quota
    const response2 = await callSendFile("b.txt");
    assertEquals(response2.status, 400);
    await response2.json();

    assertEquals(rig.sessionRegistry.getFileSendCount(rig.sessionId), 0);

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

// --- Outbound lint accounting (publish-only delivery flags) ---

const REJECTED_RESULT = {
  success: false,
  error: "The outbound message checker rejected the staged text",
  code: "SKILL_OUTBOUND_LINT_REJECTED",
} as const;

function lintFrom(decide: (raw: string, call: number) => "ok" | "rejected"): OutboundLint {
  let calls = 0;
  return {
    readSource: (input) => Promise.resolve({ raw: input.text }),
    run: (source) => {
      calls += 1;
      const decision = decide(source.raw, calls);
      if (decision === "rejected") {
        return Promise.resolve({ ok: false as const, result: { ...REJECTED_RESULT } });
      }
      return Promise.resolve({ ok: true as const });
    },
  };
}

function lintRejecting(result: Record<string, unknown> = {}): OutboundLint {
  return {
    readSource: (input) => Promise.resolve({ raw: input.text }),
    run: () =>
      Promise.resolve({
        ok: false as const,
        result: { ...REJECTED_RESULT, ...result },
      }),
  };
}

function lintUnavailable(): OutboundLint {
  return {
    readSource: () =>
      Promise.resolve({
        failure: {
          success: false,
          error: "checker unavailable",
          code: "SKILL_OUTBOUND_LINT_UNAVAILABLE",
        },
      }),
    run: () => Promise.resolve({ ok: true as const }),
  };
}

test("SkillAPIServer - a lint rejection's diagnostic never reaches the session audit", async () => {
  const sentinel = "SENTINEL_OUTBOUND_LINT_DIAGNOSTIC_DO_NOT_AUDIT";
  const harness = await createEmailServerHarness({
    port: 3211,
    platform: "discord",
    outboundLint: lintRejecting({
      data: { exitCode: 1, truncated: true, diagnostic: sentinel },
    }),
  });
  try {
    const { SessionAuditWriter } = await import("@core/audit-logger.ts");
    const auditDir = `${harness.tempDir}/audit`;
    const writer = new SessionAuditWriter(auditDir, "discord", "123", harness.sessionId, {
      enabled: true,
      retentionDays: 7,
      hashContent: false,
      includedPhases: [],
    });
    harness.sessionRegistry.setAuditWriter(harness.sessionId, writer);

    const response = await harness.post("send-reply", { message: "Rejected draft" });
    assertEquals(response.status, 400);
    const body = await response.json() as {
      code?: string;
      data?: { diagnostic?: string };
    };
    assertEquals(body.code, "SKILL_OUTBOUND_LINT_REJECTED");
    assertEquals(body.data?.diagnostic, sentinel);

    const auditPath = `${auditDir}/discord/123/${harness.sessionId}.jsonl`;
    const audit = await fsp.readFile(auditPath, "utf8");
    assertEquals(audit.includes(sentinel), false);
    assertEquals(audit.includes("diagnostic"), false);
  } finally {
    await harness.dispose();
  }
});

async function waitForCondition(
  predicate: () => boolean,
  label: string,
): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt++) {
    if (predicate()) return;
    // Yield a macrotask so pending HTTP/skill work can run, without a real delay.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/**
 * A checker whose runs stay pending until the test resolves that exact payload
 * text, so overlapping requests settle in a chosen order without timers.
 */
function gatedLint(): {
  lint: OutboundLint;
  started(raw: string): Promise<void>;
  resolve(raw: string, ok: boolean): void;
} {
  const waiters = new Map<string, Array<() => void>>();
  const gates = new Map<string, (ok: boolean) => void>();
  const lint: OutboundLint = {
    readSource: (input) => Promise.resolve({ raw: input.text }),
    run: (source) => {
      const { promise, resolve } = Promise.withResolvers<
        { ok: true } | { ok: false; result: typeof REJECTED_RESULT }
      >();
      gates.set(
        source.raw,
        (ok) => resolve(ok ? { ok: true } : { ok: false, result: { ...REJECTED_RESULT } }),
      );
      for (const waiter of waiters.get(source.raw) ?? []) waiter();
      waiters.delete(source.raw);
      return promise;
    },
  };
  return {
    lint,
    started: (raw) => {
      if (gates.has(raw)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const list = waiters.get(raw) ?? [];
        list.push(resolve);
        waiters.set(raw, list);
      });
    },
    resolve: (raw, ok) => {
      const gate = gates.get(raw);
      if (gate === undefined) throw new Error(`no pending run for ${raw}`);
      gate(ok);
    },
  };
}

test("SkillAPIServer - a lint rejection increments the attempt counter but delivers and publishes nothing", async () => {
  let reject = true;
  const harness = await createEmailServerHarness({
    platform: "discord",
    port: 3071,
    outboundLint: lintFrom(() => (reject ? "rejected" : "ok")),
  });
  try {
    const first = await harness.post("send-reply", { message: "first draft" });
    const firstBody = await first.json() as { success: boolean; code?: string };
    assertEquals(first.status, 400);
    assertEquals(firstBody.success, false);
    assertEquals(firstBody.code, "SKILL_OUTBOUND_LINT_REJECTED");
    assertEquals(harness.adapter.replies.length, 0);
    assertEquals(harness.sessionRegistry.hasReplySent(harness.sessionId), false);
    assertEquals(harness.sessionRegistry.getReplyCount(harness.sessionId), 0);

    // The corrected draft has not consumed the one-reply quota.
    reject = false;
    const corrected = await harness.post("send-reply", { message: "corrected draft" });
    const correctedBody = await corrected.json() as { success: boolean };
    assertEquals(corrected.status, 200);
    assertEquals(correctedBody.success, true);
    assertEquals(harness.adapter.replies.length, 1);
    assertEquals(harness.sessionRegistry.hasReplySent(harness.sessionId), true);
    assertEquals(harness.sessionRegistry.getReplyCount(harness.sessionId), 1);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - a late rejection cannot clear another request's published delivery flag", async () => {
  const gated = gatedLint();
  const harness = await createEmailServerHarness({
    platform: "discord",
    port: 3072,
    outboundLint: gated.lint,
  });
  try {
    const successPending = harness.post("send-reply", { message: "accepted" });
    const rejectionPending = harness.post("send-reply", { message: "rejected" });
    await Promise.all([gated.started("accepted"), gated.started("rejected")]);

    gated.resolve("accepted", true);
    const success = await successPending;
    gated.resolve("rejected", false);
    const rejection = await rejectionPending;

    const successBody = await success.json() as { success: boolean };
    await rejection.json();
    assertEquals(success.status, 200);
    assertEquals(successBody.success, true);
    assertEquals(rejection.status, 400);
    assertEquals(harness.sessionRegistry.hasReplySent(harness.sessionId), true);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - a rejection settling first leaves a later success free to publish", async () => {
  const gated = gatedLint();
  const harness = await createEmailServerHarness({
    platform: "discord",
    port: 3073,
    outboundLint: gated.lint,
  });
  try {
    const rejectionPending = harness.post("send-reply", { message: "reject now" });
    const successPending = harness.post("send-reply", { message: "accept later" });
    await Promise.all([gated.started("reject now"), gated.started("accept later")]);

    gated.resolve("reject now", false);
    const rejection = await rejectionPending;
    gated.resolve("accept later", true);
    const success = await successPending;

    await rejection.json();
    await success.json();
    assertEquals(rejection.status, 400);
    assertEquals(success.status, 200);
    assertEquals(harness.sessionRegistry.hasReplySent(harness.sessionId), true);
    assertEquals(harness.sessionRegistry.getReplyCount(harness.sessionId), 1);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - outbound lint correction: a successful reaction marks only the owning session", async () => {
  const harness = await createEmailServerHarness({ platform: "discord", port: 3074 });
  try {
    const owner = harness.sessionRegistry.get(harness.sessionId)!;
    const siblingId = harness.sessionRegistry.register({
      platform: "discord",
      channelId: owner.channelId,
      userId: owner.userId,
      isDm: owner.isDm,
      workspace: owner.workspace,
      platformAdapter: harness.adapter as unknown as PlatformAdapter,
      agentWorkspacePath: harness.tempDir,
      triggerEvent: owner.triggerEvent,
    });

    const response = await harness.post("react-message", { emoji: "👍" });
    assertEquals(response.status, 200);
    assertEquals(harness.adapter.reactions.length, 1);
    assertEquals(harness.sessionRegistry.get(harness.sessionId)?.reactionSent, true);
    assertFalse(harness.sessionRegistry.get(siblingId)?.reactionSent);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - outbound lint correction: rejection records evidence without delivery counters", async () => {
  const harness = await createEmailServerHarness({
    platform: "discord",
    port: 3075,
    outboundLint: lintRejecting(),
  });
  try {
    const response = await harness.post("send-reply", {
      message: "draft",
      messageFilePath: `${harness.tempDir}/tmp/${harness.sessionId}/reply.md`,
    });
    const body = await response.json() as { success: boolean; code?: string };
    assertEquals(response.status, 400);
    assertEquals(body.code, "SKILL_OUTBOUND_LINT_REJECTED");
    const session = harness.sessionRegistry.get(harness.sessionId)!;
    assertEquals(session.outboundReplyLintRejected, true);
    assertEquals(session.replySent, false);
    assertEquals(session.outboundReplyDispatchStarted ?? false, false);
    assertEquals(harness.sessionRegistry.getReplyCount(harness.sessionId), 0);
    assertEquals(harness.adapter.replies.length, 0);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - outbound lint correction: unavailable and unrelated skills do not arm", async () => {
  const harness = await createEmailServerHarness({
    platform: "discord",
    port: 3076,
    outboundLint: lintUnavailable(),
  });
  try {
    const unavailable = await harness.post("send-reply", {
      message: "draft",
      messageFilePath: `${harness.tempDir}/tmp/${harness.sessionId}/reply.md`,
    });
    const unavailableBody = await unavailable.json() as { code?: string };
    assertEquals(unavailable.status, 400);
    assertEquals(unavailableBody.code, "SKILL_OUTBOUND_LINT_UNAVAILABLE");
    assertEquals(
      harness.sessionRegistry.get(harness.sessionId)?.outboundReplyLintRejected ?? false,
      false,
    );

    const reaction = await harness.post("react-message", { emoji: "👍" });
    assertEquals(reaction.status, 200);
    assertEquals(
      harness.sessionRegistry.get(harness.sessionId)?.outboundReplyLintRejected ?? false,
      false,
    );
    assertEquals(harness.adapter.replies.length, 0);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - outbound lint correction: adapter failure and in-flight attempt are distinguishable", async () => {
  const harness = await createEmailServerHarness({
    platform: "discord",
    port: 3077,
    outboundLint: lintFrom(() => "ok"),
  });
  try {
    const gate = Promise.withResolvers<void>();
    harness.adapter.sendReply = (channelId, _content, options) => {
      harness.adapter.replies.push({ channelId, options });
      return gate.promise.then(() => ({ success: false, error: "platform boom" }));
    };

    const pending = harness.post("send-reply", {
      message: "draft",
      messageFilePath: `${harness.tempDir}/tmp/${harness.sessionId}/reply.md`,
    });
    await waitForCondition(() => harness.adapter.replies.length === 1, "adapter attempt");
    const inFlight = harness.sessionRegistry.get(harness.sessionId)!;
    assertEquals(inFlight.outboundReplyDispatchStarted, true);
    assertEquals(inFlight.outboundReplyLintRejected ?? false, false);
    assertEquals(inFlight.replySent, false);

    gate.resolve();
    const response = await pending;
    await response.json();
    assertEquals(response.status, 400);
    const failed = harness.sessionRegistry.get(harness.sessionId)!;
    assertEquals(failed.outboundReplyLintRejected ?? false, false);
    assertEquals(failed.replySent, false);
    assertEquals(harness.sessionRegistry.getReplyCount(harness.sessionId), 0);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - outbound lint correction: fenced and second concurrent sends never reach the adapter", async () => {
  const harness = await createEmailServerHarness({
    platform: "discord",
    port: 3078,
    outboundLint: lintFrom(() => "ok"),
  });
  try {
    const session = harness.sessionRegistry.get(harness.sessionId)!;
    session.outboundReplyCorrectionActive = true;
    session.recoveryFenced = true;
    const fenced = await harness.post("send-reply", {
      message: "draft",
      messageFilePath: `${harness.tempDir}/tmp/${harness.sessionId}/reply.md`,
    });
    const fencedBody = await fenced.json() as { error?: string };
    assertEquals(fenced.status, 409);
    assertStringIncludes(fencedBody.error ?? "", "crash recovery");
    assertEquals(harness.adapter.replies.length, 0);

    session.outboundReplyCorrectionActive = false;
    session.recoveryFenced = false;
    const gate = Promise.withResolvers<void>();
    harness.adapter.sendReply = (channelId, _content, options) => {
      harness.adapter.replies.push({ channelId, options });
      return gate.promise.then(() => ({ success: true, messageId: "reply-1" }));
    };
    const first = harness.post("send-reply", {
      message: "first",
      messageFilePath: `${harness.tempDir}/tmp/${harness.sessionId}/reply.md`,
    });
    await waitForCondition(() => harness.adapter.replies.length === 1, "first dispatch");
    session.outboundReplyCorrectionActive = true;
    const second = await harness.post("send-reply", {
      message: "second",
      messageFilePath: `${harness.tempDir}/tmp/${harness.sessionId}/reply.md`,
    });
    const secondBody = await second.json() as { code?: string };
    assertEquals(second.status, 400);
    assertEquals(secondBody.code, "SKILL_REPLY_DISPATCH_BLOCKED");
    assertEquals(harness.adapter.replies.length, 1);

    gate.resolve();
    const firstResponse = await first;
    await firstResponse.json();
    assertEquals(firstResponse.status, 200);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - outbound lint correction: text-only rejection does not arm the latch", async () => {
  const harness = await createEmailServerHarness({
    platform: "discord",
    port: 3079,
    outboundLint: lintRejecting(),
  });
  try {
    const response = await harness.post("send-reply", { message: "draft" });
    const body = await response.json() as { success: boolean; code?: string };
    assertEquals(response.status, 400);
    assertEquals(body.code, "SKILL_OUTBOUND_LINT_REJECTED");
    const session = harness.sessionRegistry.get(harness.sessionId)!;
    assertEquals(session.outboundReplyLintRejected ?? false, false);
    assertEquals(session.outboundReplyCorrectionActive ?? false, false);
    assertEquals(harness.adapter.replies.length, 0);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - outbound lint correction: receipts are visible while the audit write is stalled", async () => {
  const harness = await createEmailServerHarness({
    platform: "discord",
    port: 3080,
    outboundLint: lintFrom(() => "ok"),
  });
  const { SessionAuditWriter } = await import("../../src/core/audit-logger.ts");
  const auditWriter = new SessionAuditWriter(
    `${harness.tempDir}/audit`,
    "discord",
    "123",
    harness.sessionId,
    { enabled: true, retentionDays: 7, hashContent: false, includedPhases: [] },
  );
  const gate = Promise.withResolvers<void>();
  let stalled = 0;
  const originalWrite = auditWriter.write.bind(auditWriter);
  auditWriter.write = async (phase, data, timestamp) => {
    if (phase === "skill_call") {
      stalled += 1;
      await gate.promise;
    }
    return await originalWrite(phase, data, timestamp);
  };
  harness.sessionRegistry.setAuditWriter(harness.sessionId, auditWriter);

  const pending: Promise<Response>[] = [];
  try {
    pending.push(harness.post("send-reply", {
      message: "draft",
      messageFilePath: `${harness.tempDir}/tmp/${harness.sessionId}/reply.md`,
    }));
    await waitForCondition(() => stalled === 1, "reply audit write");
    const afterReply = harness.sessionRegistry.get(harness.sessionId)!;
    assertEquals(afterReply.replySent, true);
    assertEquals(afterReply.reactionSent, false);

    pending.push(harness.post("react-message", { emoji: "👍" }));
    await waitForCondition(() => stalled === 2, "reaction audit write");
    assertEquals(harness.sessionRegistry.get(harness.sessionId)?.reactionSent, true);

    await fsp.writeFile(`${harness.tempDir}/full.txt`, "full");
    pending.push(harness.post("send-file", { filePaths: ["full.txt"] }));
    await waitForCondition(() => stalled === 3, "full file audit write");
    assertEquals(harness.sessionRegistry.get(harness.sessionId)?.fileSent, true);

    harness.sessionRegistry.get(harness.sessionId)!.fileSent = false;
    harness.sessionRegistry.decrementFileSendCount(harness.sessionId);
    harness.adapter.fileResult = { success: false, messageIds: ["file-partial"], error: "partial" };
    await fsp.writeFile(`${harness.tempDir}/partial.txt`, "partial");
    pending.push(harness.post("send-file", { filePaths: ["partial.txt"] }));
    await waitForCondition(() => stalled === 4, "partial file audit write");
    assertEquals(harness.sessionRegistry.get(harness.sessionId)?.fileSent, true);

    gate.resolve();
    await Promise.all(pending);
  } finally {
    gate.resolve();
    await harness.dispose();
  }
});

test("SkillAPIServer - a lint-rejected file batch keeps the slot, then the corrected batch delivers once", async () => {
  const tempDir = await makeTempDir();
  try {
    let reject = true;
    const rig = createSendFileRig(tempDir, {
      outboundLint: lintFrom(() => (reject ? "rejected" : "ok")),
    });
    await fsp.writeFile(`${rig.mockWorkspace.path}/a.txt`, "aaa");
    const port = 3103;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    const callSendFile = async (caption: string) =>
      fetch(`http://localhost:${port}/api/skill/send-file`, {
        method: "POST",
        headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
        body: JSON.stringify({
          sessionId: rig.sessionId,
          parameters: { filePaths: ["a.txt"], caption },
        }),
      });

    const rejected = await callSendFile("bad caption");
    const rejectedBody = await rejected.json() as { code?: string };
    assertEquals(rejected.status, 400);
    assertEquals(rejectedBody.code, "SKILL_OUTBOUND_LINT_REJECTED");
    assertEquals(rig.sessionRegistry.getFileSendCount(rig.sessionId), 0);
    assertEquals(rig.sessionRegistry.hasFileSent(rig.sessionId), false);

    reject = false;
    const corrected = await callSendFile("good caption");
    const correctedBody = await corrected.json() as { success: boolean; error?: string };
    if (corrected.status !== 200) throw new Error(JSON.stringify(correctedBody));
    assertEquals(correctedBody.success, true, JSON.stringify(correctedBody));
    assertEquals(rig.sessionRegistry.getFileSendCount(rig.sessionId), 1);
    assertEquals(rig.sessionRegistry.hasFileSent(rig.sessionId), true);

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - a vanished session is still a 404 before any handler runs", async () => {
  const harness = await createEmailServerHarness({ platform: "discord", port: 3074 });
  try {
    const token = await makeSessionJwt(harness.sessionRegistry, harness.sessionId);
    harness.sessionRegistry.remove(harness.sessionId);
    const response = await fetch("http://localhost:3074/api/skill/send-reply", {
      method: "POST",
      headers: jsonHeaders(token),
      body: JSON.stringify({ sessionId: harness.sessionId, parameters: { message: "hello" } }),
    });
    await response.text();
    assertEquals(response.status === 401 || response.status === 404, true);
    assertEquals(harness.adapter.replies.length, 0);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - send-file doom-loop terminates agent after 4 attempts", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir);
    await fsp.writeFile(`${rig.mockWorkspace.path}/a.txt`, "aaa");

    let terminated = false;
    rig.sessionRegistry.setTerminateCallback(rig.sessionId, () => {
      terminated = true;
      return Promise.resolve();
    });

    const port = 3103;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    const callSendFile = async (filePath: string) =>
      fetch(`http://localhost:${port}/api/skill/send-file`, {
        method: "POST",
        headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
        body: JSON.stringify({
          sessionId: rig.sessionId,
          parameters: { filePaths: [filePath] },
        }),
      });

    // Attempt 1: succeeds (count 1). Attempts 2-4 (distinct params to bypass the
    // dedup cache): rejected; the 4th triggers doom-loop.
    const r1 = await callSendFile("a.txt");
    assertEquals(r1.status, 200);
    await r1.json();
    const attempts = ["b.txt", "c.txt", "d.txt"];
    for (const filePath of attempts) {
      const r = await callSendFile(filePath);
      assertEquals(r.status, 429);
      await r.json();
    }
    assertEquals(rig.sessionRegistry.getFileSendCount(rig.sessionId), 4);

    // Termination is scheduled after the response is sent
    await new Promise((r) => setTimeout(r, 300));
    assertEquals(terminated, true);

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - send-file writes file_sent audit entry (hashContent true)", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir);
    await fsp.writeFile(`${rig.mockWorkspace.path}/a.png`, "aaa");
    await fsp.writeFile(`${rig.mockWorkspace.path}/b.png`, "bbb");

    const { SessionAuditWriter } = await import("@core/audit-logger.ts");
    const auditDir = `${tempDir}/audit`;
    const auditWriter = new SessionAuditWriter(auditDir, "discord", "123", rig.sessionId, {
      enabled: true,
      retentionDays: 7,
      hashContent: true,
      includedPhases: [],
    });
    rig.sessionRegistry.setAuditWriter(rig.sessionId, auditWriter);

    const port = 3104;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
      body: JSON.stringify({
        sessionId: rig.sessionId,
        parameters: { filePaths: ["a.png", "b.png"], caption: "here you go" },
      }),
    });
    const body = await response.json();
    assertEquals(response.status, 200, JSON.stringify(body));
    assertEquals(body.success, true);

    await new Promise((r) => setTimeout(r, 200));

    const auditPath = `${auditDir}/discord/123/${rig.sessionId}.jsonl`;
    const content = await fsp.readFile(auditPath, "utf8");
    const entries = content.trim().split("\n").map((l: string) => JSON.parse(l));
    const sentEntry = entries.find((e: { phase: string }) => e.phase === "file_sent");
    assertExists(sentEntry);
    assertEquals(sentEntry.data.filesCount, 2);
    assertEquals(sentEntry.data.platform, "discord");
    // Delivered message IDs are recorded verbatim (not user content)
    assertEquals(sentEntry.data.messageId, "file_msg_1");
    assertEquals(sentEntry.data.messageIds, ["file_msg_1"]);
    assertStringIncludes(sentEntry.data.captionHash as string, "sha256:");
    assertStringIncludes(sentEntry.data.fileNamesHash as string, "sha256:");
    // File content itself is never hashed/recorded
    assertEquals("fileContent" in sentEntry.data, false);

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - file_sent audit entry without caption and without hashing", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir);
    await fsp.writeFile(`${rig.mockWorkspace.path}/a.png`, "aaa");

    const { SessionAuditWriter } = await import("@core/audit-logger.ts");
    const auditDir = `${tempDir}/audit`;
    const auditWriter = new SessionAuditWriter(auditDir, "discord", "123", rig.sessionId, {
      enabled: true,
      retentionDays: 7,
      hashContent: false,
      includedPhases: [],
    });
    rig.sessionRegistry.setAuditWriter(rig.sessionId, auditWriter);

    const port = 3105;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
      body: JSON.stringify({
        sessionId: rig.sessionId,
        parameters: { filePaths: ["a.png"] },
      }),
    });
    const body = await response.json();
    assertEquals(response.status, 200, JSON.stringify(body));
    assertEquals(body.success, true);

    await new Promise((r) => setTimeout(r, 200));

    const auditPath = `${auditDir}/discord/123/${rig.sessionId}.jsonl`;
    const content = await fsp.readFile(auditPath, "utf8");
    const entries = content.trim().split("\n").map((l: string) => JSON.parse(l));
    const sentEntry = entries.find((e: { phase: string }) => e.phase === "file_sent");
    assertExists(sentEntry);
    assertEquals(sentEntry.data.filesCount, 1);
    // No caption → no captionHash field; no hashing → plain file names
    assertEquals("captionHash" in sentEntry.data, false);
    assertEquals(sentEntry.data.fileNames, "a.png");

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - send-file rejected for triggerless sessions (no triggerEvent)", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(
      memoryStore,
      undefined,
      undefined,
      { enabled: true, allowedExtensions: [] },
    );

    // Session registered WITHOUT a trigger event (spontaneous-like)
    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: {
        key: "discord/123",
        components: { platform: "discord" as const, userId: "123" },
        path: tempDir,
        tmpPath: tempDir + "/tmp",
        isDm: false,
      },
      platformAdapter: {
        sendFile: () =>
          Promise.resolve({
            success: true,
            messageId: "m",
            messageIds: ["m"],
          }),
        // oxlint-disable-next-line typescript/no-explicit-any
      } as any,
    });

    const port = 3106;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );
    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { filePaths: ["a.txt"] },
      }),
    });

    assertEquals(response.status, 403);
    const body = await response.json();
    assertEquals(body.success, false);
    assertStringIncludes(body.error as string, "user-triggered");
    // Nothing was marked or counted
    assertEquals(sessionRegistry.hasFileSent(sessionId), false);
    assertEquals(sessionRegistry.getFileSendCount(sessionId), 0);

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - partial delivery marks fileSent and keeps the quota slot", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir, {
      adapter: {
        sendFile: () =>
          Promise.resolve({
            success: false,
            messageId: "chat_1",
            messageIds: ["chat_1"],
            error: "Mid-batch failure",
          }),
        // oxlint-disable-next-line typescript/no-explicit-any
      } as any,
    });
    await fsp.writeFile(`${rig.mockWorkspace.path}/a.txt`, "aaa");

    const port = 3107;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
      body: JSON.stringify({ sessionId: rig.sessionId, parameters: { filePaths: ["a.txt"] } }),
    });
    assertEquals(response.status, 400);
    const body = await response.json();
    assertEquals(body.success, false);
    assertEquals(body.error, "Mid-batch failure");

    // 1 of 2 delivered → session counts as responded, quota slot kept
    assertEquals(rig.sessionRegistry.hasFileSent(rig.sessionId), true);
    assertEquals(rig.sessionRegistry.getFileSendCount(rig.sessionId), 1);

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - identical repeated send-file calls still reach the doom-loop gate (no result caching)", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir);
    await fsp.writeFile(`${rig.mockWorkspace.path}/a.txt`, "aaa");

    let terminated = false;
    rig.sessionRegistry.setTerminateCallback(rig.sessionId, () => {
      terminated = true;
      return Promise.resolve();
    });

    const port = 3108;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    // All calls use IDENTICAL parameters — the 1s dedup cache must NOT swallow
    // them, otherwise the quota gate and doom-loop detection would be starved.
    const callSendFile = async () =>
      fetch(`http://localhost:${port}/api/skill/send-file`, {
        method: "POST",
        headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
        body: JSON.stringify({ sessionId: rig.sessionId, parameters: { filePaths: ["a.txt"] } }),
      });

    const r1 = await callSendFile();
    assertEquals(r1.status, 200);
    await r1.json();
    for (let i = 0; i < 3; i++) {
      const r = await callSendFile();
      assertEquals(r.status, 429);
      await r.json();
    }
    assertEquals(rig.sessionRegistry.getFileSendCount(rig.sessionId), 4);

    await new Promise((r) => setTimeout(r, 300));
    assertEquals(terminated, true);

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

// ============ Reply threading anchor tests (file-message-reply-threading) ============

test("SkillAPIServer - send-file success stores lastFileMessageId (not lastSentMessageId)", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir);
    await fsp.writeFile(`${rig.mockWorkspace.path}/a.txt`, "aaa");

    const port = 3201;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
      body: JSON.stringify({ sessionId: rig.sessionId, parameters: { filePaths: ["a.txt"] } }),
    });
    const body = await response.json();
    assertEquals(response.status, 200, JSON.stringify(body));
    assertEquals(body.success, true);

    // The delivered ID lands in lastFileMessageId ONLY — the edit scope
    // (lastSentMessageId) must stay untouched so file messages are not
    // editable.
    assertEquals(rig.sessionRegistry.getLastFileMessageId(rig.sessionId), "file_msg_1");
    assertEquals(rig.sessionRegistry.getLastSentMessageId(rig.sessionId), undefined);

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - send-file workspace-prefixed path returns typed guidance code", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir);
    // The de-prefixed candidate EXISTS at the workspace root
    await fsp.writeFile(`${rig.mockWorkspace.path}/out.png`, "candidate");

    const port = 3201;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    // The classic double-join: "discord/123/out.png" (workspace key segments)
    const response = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
      body: JSON.stringify({
        sessionId: rig.sessionId,
        parameters: { filePaths: ["discord/123/out.png"] },
      }),
    });
    assertEquals(response.status, 400);
    const body = await response.json();
    // The typed code must reach the shell-skill client unchanged
    assertEquals(body.success, false);
    assertEquals(body.code, "SKILL_FILE_PATH_WORKSPACE_PREFIXED");
    assertEquals((body.error as string).includes('--file-paths "out.png"'), true);
    assertEquals((body.error as string).includes("joined to the workspace root again"), true);

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - send-file total failure records no message ID", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir, {
      adapter: {
        sendFile: () => Promise.resolve({ success: false, error: "Platform error" }),
        // oxlint-disable-next-line typescript/no-explicit-any
      } as any,
    });
    await fsp.writeFile(`${rig.mockWorkspace.path}/a.txt`, "aaa");

    const port = 3202;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
      body: JSON.stringify({ sessionId: rig.sessionId, parameters: { filePaths: ["a.txt"] } }),
    });
    assertEquals(response.status, 400);
    await response.json();

    assertEquals(rig.sessionRegistry.getLastFileMessageId(rig.sessionId), undefined);

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - send-file delivery without a usable message ID records no anchor", async () => {
  const tempDir = await makeTempDir();
  try {
    const rig = createSendFileRig(tempDir, {
      adapter: {
        sendFile: () => Promise.resolve({ success: true }),
        // oxlint-disable-next-line typescript/no-explicit-any
      } as any,
    });
    await fsp.writeFile(`${rig.mockWorkspace.path}/a.txt`, "aaa");

    const port = 3203;
    const server = new SkillAPIServer(rig.sessionRegistry, rig.skillRegistry, {
      port,
      host: "127.0.0.1",
    }, TEST_SKILL_SECRET);
    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(rig.sessionRegistry, rig.sessionId)),
      body: JSON.stringify({ sessionId: rig.sessionId, parameters: { filePaths: ["a.txt"] } }),
    });
    const body = await response.json();
    assertEquals(response.status, 200, JSON.stringify(body));
    assertEquals(body.success, true);

    // Files were delivered (fileSent marked) but no usable ID exists — the
    // anchor stays on the trigger, never a bogus ID.
    assertEquals(rig.sessionRegistry.hasFileSent(rig.sessionId), true);
    assertEquals(rig.sessionRegistry.getLastFileMessageId(rig.sessionId), undefined);

    await server.stop();
    rig.sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - send-reply success records the per-reply anchor", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: {
        key: "discord/123",
        components: { platform: "discord" as const, userId: "123" },
        path: tempDir,
        tmpPath: tempDir + "/tmp",
        isDm: false,
      },
      platformAdapter: {
        sendReply: () => Promise.resolve({ success: true, messageId: "reply_1" }),
        // oxlint-disable-next-line typescript/no-explicit-any
      } as any,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });

    const port = 3204;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );
    server.start();
    await waitForServer(port);

    const response = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: { message: "Hello!" } }),
    });
    assertEquals(response.status, 200);
    await response.json();

    // The reply was created as a reply to the trigger (no file sent yet)
    assertEquals(sessionRegistry.getLastReplyAnchorMessageId(sessionId), "msg_trigger");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - send-reply after send-file threads to the file message", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(
      memoryStore,
      undefined,
      undefined,
      { enabled: true, allowedExtensions: [] },
    );

    let capturedReplyAnchor: string | undefined;
    let capturedEditAnchor: string | undefined;
    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: {
        key: "discord/123",
        components: { platform: "discord" as const, userId: "123" },
        path: tempDir,
        tmpPath: tempDir + "/tmp",
        isDm: false,
      },
      platformAdapter: {
        sendFile: () =>
          Promise.resolve({
            success: true,
            messageId: "file_msg_1",
            messageIds: ["file_msg_1"],
          }),
        sendReply: (
          _channelId: string,
          _content: string,
          options?: { replyToMessageId?: string },
        ) => {
          capturedReplyAnchor = options?.replyToMessageId;
          return Promise.resolve({ success: true, messageId: "reply_1" });
        },
        fetchMessage: () => Promise.resolve(null),
        editMessage: (
          _channelId: string,
          _messageId: string,
          _newContent: string,
          replyToMessageId?: string,
        ) => {
          capturedEditAnchor = replyToMessageId;
          return Promise.resolve({ success: true, messageId: "reply_1_edited" });
        },
        // oxlint-disable-next-line typescript/no-explicit-any
      } as any,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });
    await fsp.writeFile(`${tempDir}/a.txt`, "aaa");

    const port = 3205;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );
    server.start();
    await waitForServer(port);

    // 1. Send files
    const fileResponse = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: { filePaths: ["a.txt"] } }),
    });
    assertEquals(fileResponse.status, 200);
    await fileResponse.json();

    // 2. Send a reply — the skill context resolves replyToMessageId to the
    //    file message, NOT the trigger
    const replyResponse = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: { message: "Here are the files" } }),
    });
    assertEquals(replyResponse.status, 200);
    await replyResponse.json();

    assertEquals(capturedReplyAnchor, "file_msg_1");
    // The per-reply anchor recorded is the anchor that call used
    assertEquals(sessionRegistry.getLastReplyAnchorMessageId(sessionId), "file_msg_1");
    // Edit scope stays on the text reply
    assertEquals(sessionRegistry.getLastSentMessageId(sessionId), "reply_1");
    assertEquals(sessionRegistry.getLastFileMessageId(sessionId), "file_msg_1");

    // 3. Edit the reply — the recreated message keeps the reply's OWN anchor
    //    (the file message), so Misskey delete-and-recreate never re-threads
    //    the reply to a different parent
    const editResponse = await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: { messageId: "reply_1", message: "Edited" } }),
    });
    assertEquals(editResponse.status, 200);
    await editResponse.json();

    assertEquals(capturedEditAnchor, "file_msg_1");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - react-message after a file send targets the trigger message", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(
      memoryStore,
      undefined,
      undefined,
      { enabled: true, allowedExtensions: [] },
    );

    let reactedMessageId: string | undefined;
    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: {
        key: "discord/123",
        components: { platform: "discord" as const, userId: "123" },
        path: tempDir,
        tmpPath: tempDir + "/tmp",
        isDm: false,
      },
      platformAdapter: {
        sendFile: () =>
          Promise.resolve({
            success: true,
            messageId: "file_msg_1",
            messageIds: ["file_msg_1"],
          }),
        addReaction: (_channelId: string, messageId: string) => {
          reactedMessageId = messageId;
          return Promise.resolve({ success: true });
        },
        // oxlint-disable-next-line typescript/no-explicit-any
      } as any,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });
    await fsp.writeFile(`${tempDir}/a.txt`, "aaa");

    const port = 3206;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );
    server.start();
    await waitForServer(port);

    const fileResponse = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: { filePaths: ["a.txt"] } }),
    });
    assertEquals(fileResponse.status, 200);
    await fileResponse.json();

    // Unauthenticated reaction reaches no platform adapter.
    const unauthorizedReact = await fetch(`http://localhost:${port}/api/skill/react-message`, {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ sessionId, parameters: { emoji: "👍" } }),
    });
    assertEquals(unauthorizedReact.status, 403);
    await unauthorizedReact.json();
    assertEquals(reactedMessageId, undefined);

    const reactResponse = await fetch(`http://localhost:${port}/api/skill/react-message`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: { emoji: "👍" } }),
    });
    assertEquals(reactResponse.status, 200);
    await reactResponse.json();

    // triggerMessageId in the skill context keeps reactions on the user's
    // message, never the bot's file message
    assertEquals(reactedMessageId, "msg_trigger");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - ordering: reply → file → edit keeps the edited reply on the trigger anchor", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(
      memoryStore,
      undefined,
      undefined,
      { enabled: true, allowedExtensions: [] },
    );

    let editAnchor: string | undefined;
    const sessionId = sessionRegistry.register({
      platform: "discord",
      channelId: "456",
      userId: "123",
      isDm: false,
      workspace: {
        key: "discord/123",
        components: { platform: "discord" as const, userId: "123" },
        path: tempDir,
        tmpPath: tempDir + "/tmp",
        isDm: false,
      },
      platformAdapter: {
        sendReply: () => Promise.resolve({ success: true, messageId: "reply_1" }),
        sendFile: () =>
          Promise.resolve({
            success: true,
            messageId: "file_msg_1",
            messageIds: ["file_msg_1"],
          }),
        fetchMessage: () => Promise.resolve(null),
        editMessage: (
          _channelId: string,
          _messageId: string,
          _newContent: string,
          replyToMessageId?: string,
        ) => {
          editAnchor = replyToMessageId;
          return Promise.resolve({ success: true, messageId: "reply_1_edited" });
        },
        // oxlint-disable-next-line typescript/no-explicit-any
      } as any,
      triggerEvent: {
        platform: "discord",
        channelId: "456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: false,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });
    await fsp.writeFile(`${tempDir}/a.txt`, "aaa");

    const port = 3207;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );
    server.start();
    await waitForServer(port);

    // 1. Reply first (threads to the trigger)
    const replyResponse = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: { message: "First" } }),
    });
    assertEquals(replyResponse.status, 200);
    await replyResponse.json();
    assertEquals(sessionRegistry.getLastReplyAnchorMessageId(sessionId), "msg_trigger");

    // 2. Send files afterwards (the current anchor becomes the file message)
    const fileResponse = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: { filePaths: ["a.txt"] } }),
    });
    assertEquals(fileResponse.status, 200);
    await fileResponse.json();

    // 3. Edit the earlier reply — Misskey delete-and-recreate must keep the
    //    reply's ORIGINAL thread parent (the trigger), not the file message
    const editResponse = await fetch(`http://localhost:${port}/api/skill/edit-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: { messageId: "reply_1", message: "Edited" } }),
    });
    assertEquals(editResponse.status, 200);
    await editResponse.json();

    assertEquals(editAnchor, "msg_trigger");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("SkillAPIServer - Misskey chat partial delivery records the last delivered ID and threads to it", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(
      memoryStore,
      undefined,
      undefined,
      { enabled: true, allowedExtensions: [] },
    );

    let capturedReplyAnchor: string | undefined;
    const sessionId = sessionRegistry.register({
      platform: "misskey",
      channelId: "chat:456",
      userId: "123",
      isDm: true,
      workspace: {
        key: "misskey/123",
        components: { platform: "misskey" as const, userId: "123" },
        path: tempDir,
        tmpPath: tempDir + "/tmp",
        isDm: true,
      },
      platformAdapter: {
        sendFile: () =>
          Promise.resolve({
            success: false,
            messageIds: ["file-1", "file-2"],
            error: "Mid-batch failure (2 of 3 delivered)",
          }),
        sendReply: (
          _channelId: string,
          _content: string,
          options?: { replyToMessageId?: string },
        ) => {
          capturedReplyAnchor = options?.replyToMessageId;
          return Promise.resolve({ success: true, messageId: "reply_1" });
        },
        // oxlint-disable-next-line typescript/no-explicit-any
      } as any,
      triggerEvent: {
        platform: "misskey",
        channelId: "chat:456",
        userId: "123",
        messageId: "msg_trigger",
        isDm: true,
        guildId: "",
        content: "",
        timestamp: new Date(),
      },
    });
    await fsp.writeFile(`${tempDir}/a.txt`, "aaa");
    await fsp.writeFile(`${tempDir}/b.txt`, "bbb");
    await fsp.writeFile(`${tempDir}/c.txt`, "ccc");

    const port = 3208;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      {
        port,
        host: "127.0.0.1",
      },
      TEST_SKILL_SECRET,
    );
    server.start();
    await waitForServer(port);

    // 1. Partial delivery (2 of 3 files)
    const fileResponse = await fetch(`http://localhost:${port}/api/skill/send-file`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({
        sessionId,
        parameters: { filePaths: ["a.txt", "b.txt", "c.txt"] },
      }),
    });
    assertEquals(fileResponse.status, 400);
    const fileBody = await fileResponse.json();
    assertEquals(fileBody.success, false);

    // Session responded; anchor = the last DELIVERED message
    assertEquals(sessionRegistry.hasFileSent(sessionId), true);
    assertEquals(sessionRegistry.getLastFileMessageId(sessionId), "file-2");

    // 2. A subsequent send-reply threads to the last delivered chat message
    const replyResponse = await fetch(`http://localhost:${port}/api/skill/send-reply`, {
      method: "POST",
      headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
      body: JSON.stringify({ sessionId, parameters: { message: "Partial delivery" } }),
    });
    assertEquals(replyResponse.status, 200);
    await replyResponse.json();

    assertEquals(capturedReplyAnchor, "file-2");

    await server.stop();
    sessionRegistry.stop();
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

// ==================== fetch-context quoted references over the skill API ====================

/** The `fetch-context` HTTP response as the transport decodes it. */
interface FetchContextResponse {
  success: boolean;
  data: { type: string; data: PlatformMessage[] };
}

/** A Misskey adapter whose history carries one plain and one quoted message. */
function quotedHistoryAdapter(quoted: QuotedNote, plain: PlatformMessage): PlatformAdapter {
  const quotedMessage: PlatformMessage = { ...plain, messageId: "msg-quoted", quotedNote: quoted };

  // Only the three accessors `fetch-context` reads are supplied.
  return {
    fetchRecentMessages: () => Promise.resolve([plain, quotedMessage]),
    searchRelatedMessages: () => Promise.resolve([quotedMessage]),
    getSearchGuildId: (channelId: string) => channelId,
  } as unknown as PlatformAdapter;
}

test("SkillAPIServer - fetch-context preserves quoted references in recent and search results", async () => {
  const tempDir = await makeTempDir();
  try {
    const sessionRegistry = new SessionRegistry();
    const workspaceManager = new WorkspaceManager({
      repoPath: tempDir,
      workspacesDir: "workspaces",
    });
    const memoryStore = new MemoryStore(workspaceManager, {});
    const skillRegistry = new SkillRegistry(memoryStore);

    const quoted: QuotedNote = {
      status: "available",
      noteId: "src1",
      sourceUrl: "https://remote.example/notes/src1",
      author: { userId: "a1", username: "sourceauthor", host: "remote.example" },
      content: "quoted body",
      attachments: [{
        id: "f1",
        url: "https://remote.example/f.png",
        mimeType: "image/png",
        filename: "f.png",
        isImage: true,
      }],
    };
    const plain: PlatformMessage = {
      messageId: "msg-plain",
      userId: "900",
      username: "User Nine",
      content: "plain message",
      timestamp: new Date(0),
      isBot: false,
    };

    const wsDir = `${tempDir}/workspaces/misskey/900`;
    await fsp.mkdir(wsDir, { recursive: true });
    const sessionId = sessionRegistry.register({
      platform: "misskey",
      channelId: "note:chan",
      userId: "900",
      isDm: false,
      workspace: {
        key: "misskey/900",
        components: { platform: "misskey", userId: "900" },
        path: wsDir,
        tmpPath: `${wsDir}/tmp`,
        isDm: false,
      },
      platformAdapter: quotedHistoryAdapter(quoted, plain),
    });

    const port = 3301;
    const server = new SkillAPIServer(
      sessionRegistry,
      skillRegistry,
      { port, host: "127.0.0.1" },
      TEST_SKILL_SECRET,
    );
    server.start();
    await waitForServer(port);

    try {
      const token = await makeSessionJwt(sessionRegistry, sessionId);
      const post = (parameters: Record<string, unknown>) =>
        fetch(`http://localhost:${port}/api/skill/fetch-context`, {
          method: "POST",
          headers: jsonHeaders(token),
          body: JSON.stringify({ sessionId, parameters }),
        });

      const recentResponse = await post({ type: "recent_messages", limit: 10 });
      assertEquals(recentResponse.status, 200);
      // Our own JSON response, read back through the HTTP boundary.
      const recent = await recentResponse.json() as FetchContextResponse;
      assertEquals(recent.success, true);
      assertEquals(recent.data.type, "recent_messages");
      assertEquals(recent.data.data[1].quotedNote, quoted);
      // The outer message keeps its own content and identity.
      assertEquals(recent.data.data[1].content, "plain message");
      assertEquals(recent.data.data[1].userId, "900");
      // An ordinary message gains no quote field.
      assertEquals("quotedNote" in recent.data.data[0], false);

      const searchResponse = await post({ type: "search_messages", query: "quoted", limit: 5 });
      assertEquals(searchResponse.status, 200);
      const search = await searchResponse.json() as FetchContextResponse;
      assertEquals(search.success, true);
      assertEquals(search.data.type, "search_messages");
      assertEquals(search.data.data[0].quotedNote, quoted);
    } finally {
      await server.stop();
      sessionRegistry.stop();
    }
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

// --- Row 22: email response accounting over the real API path ---------------------

/** The session's verified sender, and the owner identity derived from it. */
const EMAIL_ADDRESS = "user@example.com";
const EMAIL_OWNER = normalizeEmailMailbox(EMAIL_ADDRESS).userId;
const EMAIL_WORK_ID = "11111111-2222-3333-4444-555555555555";
const EMAIL_CHANNEL = `mail:${EMAIL_OWNER}:00000000-1111-2222-3333-444444444444`;

/** Records the options of every adapter send, so the host context is observable. */
interface CapturingAdapter {
  platform: "email" | "discord";
  replies: { channelId: string; options?: Record<string, unknown> }[];
  files: { channelId: string; options?: Record<string, unknown> }[];
  reactions: { channelId: string; messageId: string; emoji: string }[];
  replyResult: ReplyResult;
  fileResult: SendFileResult;
  sendReply: (
    channelId: string,
    _content: string,
    options?: Record<string, unknown>,
  ) => Promise<ReplyResult>;
  sendFile: (
    channelId: string,
    _files: unknown,
    options?: Record<string, unknown>,
  ) => Promise<SendFileResult>;
  addReaction: (
    channelId: string,
    messageId: string,
    emoji: string,
  ) => Promise<{ success: boolean; error?: string }>;
}

function capturingAdapter(
  platform: "email" | "discord",
  overrides: { reply?: Partial<ReplyResult>; file?: Partial<SendFileResult> } = {},
): CapturingAdapter {
  const adapter: CapturingAdapter = {
    platform,
    replies: [],
    files: [],
    reactions: [],
    replyResult: { success: true, messageId: "reply-1" },
    fileResult: { success: true, messageId: "file-1" },
    sendReply: (channelId, _content, options) => {
      adapter.replies.push({ channelId, options });
      return Promise.resolve(adapter.replyResult);
    },
    sendFile: (channelId, _files, options) => {
      adapter.files.push({ channelId, options });
      return Promise.resolve(adapter.fileResult);
    },
    addReaction: (channelId, messageId, emoji) => {
      adapter.reactions.push({ channelId, messageId, emoji });
      return Promise.resolve({ success: true });
    },
  };
  if (overrides.reply) adapter.replyResult = { ...adapter.replyResult, ...overrides.reply };
  if (overrides.file) adapter.fileResult = { ...adapter.fileResult, ...overrides.file };
  return adapter;
}

interface EmailServerHarness {
  sessionRegistry: SessionRegistry;
  server: SkillAPIServer;
  sessionId: string;
  adapter: CapturingAdapter;
  tempDir: string;
  post(skill: string, parameters: Record<string, unknown>): Promise<Response>;
  dispose(): Promise<void>;
}

async function createEmailServerHarness(
  options: {
    platform?: "email" | "discord";
    reply?: Partial<ReplyResult>;
    file?: Partial<SendFileResult>;
    mailService?: EmailComposeMailService;
    /** Row 23: bind the session as a scheduled email reminder instead of an inbound one. */
    reminder?: EmailReminderSession;
    outboundLint?: OutboundLint;
    port: number;
  },
): Promise<EmailServerHarness> {
  const tempDir = await makeTempDir();
  const platform = options.platform ?? "email";
  const sessionRegistry = new SessionRegistry();
  const workspaceManager = new WorkspaceManager({
    repoPath: tempDir,
    workspacesDir: "workspaces",
  });
  const memoryStore = new MemoryStore(workspaceManager, {});
  const skillRegistry = new SkillRegistry(
    memoryStore,
    undefined,
    undefined,
    {
      enabled: true,
      maxFilesPerInvocation: 10,
      maxTotalSizeMb: 50,
      maxFileSizeMb: 25,
      allowedExtensions: [".txt"],
    } as never,
    undefined,
    options.mailService === undefined ? undefined : { mailService: options.mailService },
    undefined,
    options.outboundLint,
  );
  const adapter = capturingAdapter(platform, { reply: options.reply, file: options.file });
  const workspace = {
    key: platform === "email" ? "email/account" : "test/123",
    components: { platform, userId: platform === "email" ? EMAIL_OWNER : "123" },
    path: tempDir,
    tmpPath: `${tempDir}/tmp`,
    isDm: true,
  };
  const sessionId = sessionRegistry.register({
    platform,
    channelId: platform === "email" ? EMAIL_CHANNEL : "456",
    userId: platform === "email" ? EMAIL_OWNER : "123",
    isDm: platform === "email",
    workspace: workspace as never,
    platformAdapter: adapter as unknown as PlatformAdapter,
    agentWorkspacePath: tempDir,
    // A reminder session is TRIGGERLESS and carries no inbound work id: its
    // identity is the host-bound reminder operation alone.
    ...(platform === "email" && options.reminder !== undefined
      ? { emailReminder: options.reminder }
      : {
        triggerEvent: {
          platform,
          channelId: platform === "email" ? EMAIL_CHANNEL : "456",
          userId: platform === "email" ? EMAIL_OWNER : "123",
          messageId: "msg_trigger",
          isDm: platform === "email",
          guildId: "",
          content: "",
          timestamp: new Date(),
        },
      }),
    ...(platform === "email" && options.reminder === undefined
      ? { emailWorkId: EMAIL_WORK_ID }
      : {}),
  });

  const server = new SkillAPIServer(
    sessionRegistry,
    skillRegistry,
    { port: options.port, host: "127.0.0.1" },
    TEST_SKILL_SECRET,
  );
  server.start();
  await waitForServer(options.port);

  return {
    sessionRegistry,
    server,
    sessionId,
    adapter,
    tempDir,
    post: async (skill, parameters) => {
      return await fetch(`http://localhost:${options.port}/api/skill/${skill}`, {
        method: "POST",
        headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
        body: JSON.stringify({ sessionId, parameters }),
      });
    },
    dispose: async () => {
      await server.stop();
      sessionRegistry.stop();
      await fsp.rm(tempDir, { recursive: true });
    },
  };
}

test("SkillAPIServer - email session sends with the host operation context and records accounting", async () => {
  const harness = await createEmailServerHarness({
    port: 3061,
    reply: {
      success: true,
      messageId: "reply-1",
      emailSubmission: { operationId: "op-1", phase: "submitted", targetKind: "user" },
    },
  });
  try {
    const response = await harness.post("send-reply", { message: "hello" });
    const body = await response.json() as { success: boolean };
    assertEquals(response.status, 200);
    assertEquals(body.success, true);

    // The host context is bound by the session alone — same work id, owner and
    // ordinary reply slot the durable journal uses.
    assertEquals(harness.adapter.replies.length, 1);
    assertEquals(harness.adapter.replies[0].options?.emailSend, {
      workId: EMAIL_WORK_ID,
      owner: EMAIL_OWNER,
      actionSlot: "reply",
    });

    const accounting = harness.sessionRegistry.emailResponseOf(harness.sessionId);
    assertEquals(accounting.submittedToUser, true);
    assertEquals(accounting.submittedToThirdParty, false);
    assertEquals(accounting.unknown, false);
    assertEquals(accounting.operations, [
      { operationId: "op-1", phase: "submitted", targetKind: "user", actionSlot: "reply" },
    ]);
    assertEquals(harness.sessionRegistry.hasEmailSubmitted(harness.sessionId), true);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - an unknown send-reply rolls back the reply flag but latches uncertainty", async () => {
  const harness = await createEmailServerHarness({
    port: 3062,
    reply: {
      success: false,
      error: "submission outcome unknown",
      emailSubmission: { operationId: "op-u", phase: "unknown", targetKind: "user" },
    },
  });
  try {
    const response = await harness.post("send-reply", { message: "hello" });
    await response.json();
    assertEquals(response.status, 400);

    // No delivery was confirmed, so the delivery flag is rolled back ...
    assertEquals(harness.sessionRegistry.hasReplySent(harness.sessionId), false);
    // ... while the unresolved submission forbids any automatic retry.
    const accounting = harness.sessionRegistry.emailResponseOf(harness.sessionId);
    assertEquals(accounting.unknown, true);
    assertEquals(harness.sessionRegistry.hasEmailSubmitted(harness.sessionId), false);
    assertEquals(harness.sessionRegistry.hasEmailResponseOrUncertainty(harness.sessionId), true);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - a recorded submission keeps the reserved reply slot", async () => {
  const harness = await createEmailServerHarness({
    port: 3063,
    reply: {
      success: false,
      error: "response lost after acceptance",
      emailSubmission: { operationId: "op-s", phase: "submitted", targetKind: "user" },
    },
  });
  try {
    const response = await harness.post("send-reply", { message: "hello" });
    await response.json();
    assertEquals(response.status, 400);

    // The mail is out: the reservation must survive the rollback, and the
    // accounting reports the session as responded.
    assertEquals(harness.sessionRegistry.hasReplySent(harness.sessionId), true);
    assertEquals(harness.sessionRegistry.emailResponseOf(harness.sessionId).submittedToUser, true);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - a failing email send with no metadata consults the durable journal", async () => {
  const harness = await createEmailServerHarness({
    port: 3064,
    reply: { success: false, error: "transport error with no recorded result" },
  });
  try {
    const lookedUp: { owner: string; workId: string; actionSlot: string }[] = [];
    harness.server.setEmailSubmissionEvidence({
      lookup: (owner, key) => {
        lookedUp.push({ owner, workId: key.workId, actionSlot: key.actionSlot as string });
        return key.actionSlot === "reply"
          ? { operationId: "op-durable", phase: "submitted", targetKind: "user", reused: true }
          : undefined;
      },
    });

    const response = await harness.post("send-reply", { message: "hello" });
    await response.json();
    assertEquals(response.status, 400);

    assert(lookedUp.some((l) => l.actionSlot === "reply"), "the reply slot was looked up");
    for (const entry of lookedUp) {
      assertEquals(entry.owner, EMAIL_OWNER);
      assertEquals(entry.workId, EMAIL_WORK_ID);
    }
    assertEquals(harness.sessionRegistry.hasReplySent(harness.sessionId), true);
    assertEquals(harness.sessionRegistry.emailResponseOf(harness.sessionId).submittedToUser, true);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - a composed email is accounted on the host work item", async () => {
  const drafts: { workId: string; actionSlot: string }[] = [];
  const mailService: EmailComposeMailService = {
    send: (draft) => {
      drafts.push(draft.operationKey);
      return Promise.resolve({
        operationId: "op-c",
        phase: "submitted" as const,
        targetKind: "user" as const,
        reused: false,
      });
    },
  };
  const harness = await createEmailServerHarness({ port: 3066, mailService });
  try {
    const response = await harness.post("send-email", {
      request: { to: EMAIL_ADDRESS, subject: "Hi", body: "Body" },
    });
    const body = await response.json() as { success: boolean };
    assertEquals(body.success, true);
    // The host supplies the work id and owner; the row-20 handler binds the
    // ordinary compose slot itself (never a model-supplied key).
    assertEquals(drafts, [{ workId: EMAIL_WORK_ID, actionSlot: "compose" }]);
    const accounting = harness.sessionRegistry.emailResponseOf(harness.sessionId);
    assertEquals(accounting.submittedToUser, true);
    assertEquals(accounting.operations[0].operationId, "op-c");
    assertEquals(accounting.operations[0].actionSlot, undefined);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - a Discord session carries no email context or accounting", async () => {
  const harness = await createEmailServerHarness({ port: 3067, platform: "discord" });
  try {
    const response = await harness.post("send-reply", { message: "hello" });
    await response.json();
    assertEquals(response.status, 200);

    assertEquals(harness.adapter.replies.length, 1);
    assertEquals(harness.adapter.replies[0].options?.emailSend, undefined);
    assertEquals(harness.sessionRegistry.emailResponseOf(harness.sessionId).operations.length, 0);
    assertEquals(harness.sessionRegistry.hasEmailSubmitted(harness.sessionId), false);
  } finally {
    await harness.dispose();
  }
});

// --- Row 23: scheduled email reminder sessions over the real API path --------------

const REMINDER_ID = "rem_row23";
const REMINDER_ANCHOR_ID = "00000000-9999-4999-8999-999999999999";

test("SkillAPIServer - a reminder session binds its own operation and persisted anchor", async () => {
  const harness = await createEmailServerHarness({
    port: 3068,
    reminder: {
      reminderId: REMINDER_ID,
      origin: { channelId: EMAIL_CHANNEL, replyAnchorRecordId: REMINDER_ANCHOR_ID },
    },
    reply: {
      success: true,
      messageId: "reply-r",
      emailSubmission: { operationId: "op-r", phase: "submitted", targetKind: "user" },
    },
  });
  try {
    const response = await harness.post("send-reply", { message: "reminder" });
    assertEquals(response.status, 200);

    // The stable reminder operation (never the session's random id) and the
    // PERSISTED anchor the reminder was created with.
    assertEquals(harness.adapter.replies.length, 1);
    assertEquals(harness.adapter.replies[0].options?.emailSend, {
      workId: REMINDER_ID,
      owner: EMAIL_OWNER,
      actionSlot: `reminder:${REMINDER_ID}`,
    });
    assertEquals(harness.adapter.replies[0].options?.replyToMessageId, REMINDER_ANCHOR_ID);
    assertEquals(harness.sessionRegistry.emailResponseOf(harness.sessionId).operations, [
      {
        operationId: "op-r",
        phase: "submitted",
        targetKind: "user",
        actionSlot: `reminder:${REMINDER_ID}`,
      },
    ]);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - a reminder session cannot compose or send files", async () => {
  let composeCalls = 0;
  const mailService = {
    send: () => {
      composeCalls++;
      return Promise.resolve({ operationId: "op-x", phase: "submitted", reused: false });
    },
  } as unknown as EmailComposeMailService;
  const harness = await createEmailServerHarness({
    port: 3069,
    reminder: {
      reminderId: REMINDER_ID,
      origin: { channelId: EMAIL_CHANNEL, replyAnchorRecordId: REMINDER_ANCHOR_ID },
    },
    mailService,
  });
  try {
    // A reminder authorizes only a reply into its own thread.
    const compose = await harness.post("send-email", { requestFile: "compose.json" });
    assertEquals(compose.status, 403);
    // Reminder sessions stay triggerless, so the existing send-file refusal stands.
    const file = await harness.post("send-file", { path: "note.txt" });
    assertEquals(file.status, 403);
    assertEquals(composeCalls, 0);
    assertEquals(harness.adapter.files.length, 0);
  } finally {
    await harness.dispose();
  }
});

test("SkillAPIServer - email retrieval stages archived attachments into each calling session", async () => {
  const tempDir = await makeTempDir();
  const workspacesRoot = `${tempDir}/workspaces`;
  const workspacePath = `${workspacesRoot}/email/${EMAIL_OWNER}`;
  await fsp.mkdir(`${workspacePath}/tmp`, { recursive: true });
  const store = new EmailMessageStore({ workspacesRoot });
  const sessionRegistry = new SessionRegistry();
  const server = new SkillAPIServer(
    sessionRegistry,
    new SkillRegistry(
      new MemoryStore(
        new WorkspaceManager({ repoPath: tempDir, workspacesDir: "workspaces" }),
        {},
      ),
    ),
    { port: 3071, host: "127.0.0.1" },
    TEST_SKILL_SECRET,
  );
  try {
    const bytes = new TextEncoder().encode("archived api attachment bytes");
    const attachmentId = crypto.randomUUID();
    const recordId = await store.putSource(
      EMAIL_OWNER,
      new TextEncoder().encode("From: sender@example.org\r\nSubject: Test\r\n\r\nHi"),
      {
        from: "sender@example.org",
        subject: "Test",
        plainBody: "Hi",
        attachmentPayloads: [{
          id: attachmentId,
          filename: "report.pdf",
          mimeType: "application/pdf",
          content: bytes,
        }],
      },
    );
    const record = await store.getByOwnerRecord(EMAIL_OWNER, recordId);
    assertExists(record);
    const [archived] = store.toPlatformMessages([record]);
    assertExists(archived);

    const adapter = {
      fetchMessage: () => Promise.resolve(archived),
      fetchRecentMessages: () => Promise.resolve([archived]),
    };
    const registerSession = () =>
      sessionRegistry.register({
        platform: "email",
        channelId: EMAIL_CHANNEL,
        userId: EMAIL_OWNER,
        isDm: true,
        workspace: {
          key: `email/${EMAIL_OWNER}`,
          components: { platform: "email" as const, userId: EMAIL_OWNER },
          path: workspacePath,
          tmpPath: `${workspacePath}/tmp`,
          isDm: true,
        } as never,
        platformAdapter: adapter as unknown as PlatformAdapter,
      });

    server.setEmailAttachmentPreparation(createEmailAttachmentPreparation(store));
    server.start();
    await waitForServer(3071);

    const post = async (
      sessionId: string,
      skill: string,
      parameters: Record<string, unknown>,
    ) => {
      const response = await fetch(`http://localhost:3071/api/skill/${skill}`, {
        method: "POST",
        headers: jsonHeaders(await makeSessionJwt(sessionRegistry, sessionId)),
        body: JSON.stringify({ sessionId, parameters }),
      });
      assertEquals(response.status, 200);
      return await response.json();
    };

    const firstSession = registerSession();
    const getBody = await post(firstSession, "get-message", { messageId: recordId });
    assertEquals(getBody.success, true);
    const firstPath = getBody.data.attachments[0].sessionPath as string;
    assert(firstPath.startsWith(`${workspacePath}/tmp/${firstSession}/attachments/`));
    assertEquals(new Uint8Array(await fsp.readFile(firstPath)), bytes);

    const contextBody = await post(firstSession, "fetch-context", {
      type: "recent_messages",
      limit: 10,
    });
    assertEquals(contextBody.success, true);
    assertStringIncludes(JSON.stringify(contextBody), firstPath);

    // A second session retrieving the same source gets its own staging copy.
    const secondSession = registerSession();
    const secondBody = await post(secondSession, "get-message", { messageId: recordId });
    const secondPath = secondBody.data.attachments[0].sessionPath as string;
    assert(secondPath.startsWith(`${workspacePath}/tmp/${secondSession}/attachments/`));
    assert(secondPath !== firstPath);
    assertEquals(new Uint8Array(await fsp.readFile(secondPath)), bytes);

    // The backend archive bytes are exactly what forwarding reads.
    assertEquals(await store.attachment(EMAIL_OWNER, recordId, attachmentId), bytes);
  } finally {
    await server.stop();
    sessionRegistry.stop();
    store.close();
    await fsp.rm(tempDir, { recursive: true });
  }
});
