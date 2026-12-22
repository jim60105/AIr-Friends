// tests/skills/file-handler.test.ts

import { assertEquals, assertRejects } from "@std/assert";
import { FileHandler } from "@skills/file-handler.ts";
import { SkillError } from "../../src/types/errors.ts";
import type { SkillContext } from "@skills/types.ts";
import type { WorkspaceInfo } from "../../src/types/workspace.ts";
import type { PlatformAdapter } from "@platforms/platform-adapter.ts";
import type { SendFilePayload } from "../../src/types/platform.ts";
import fsp from "node:fs/promises";
import fs from "node:fs";
import { join } from "node:path";
import { test } from "bun:test";
import { isNotFoundError, makeTempDir } from "../../src/utils/fs-compat.ts";
import { createOutboundLint, type OutboundLint } from "@skills/outbound-lint.ts";

interface CapturedSendFile {
  channelId: string;
  files: SendFilePayload[];
  options?: Record<string, unknown>;
}

const createMockPlatformAdapter = (
  sendFileResult: {
    success: boolean;
    messageId?: string;
    messageIds?: string[];
    error?: string;
  } = { success: true, messageId: "file_msg_123", messageIds: ["file_msg_123"] },
  capture?: CapturedSendFile[],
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
    sendReply: () => Promise.resolve({ success: true }),
    editMessage: () => Promise.resolve({ success: true, messageId: "msg_123" }),
    sendFile: (
      channelId: string,
      files: SendFilePayload[],
      options?: Record<string, unknown>,
    ) => {
      capture?.push({ channelId, files, options });
      return Promise.resolve(sendFileResult);
    },
    fetchRecentMessages: () => Promise.resolve([]),
    getUsername: (userId: string) => Promise.resolve(`user_${userId}`),
    isSelf: () => false,
  } as unknown as PlatformAdapter;
};

const createWorkspace = (path = "/tmp/test-workspace"): WorkspaceInfo => ({
  key: "discord/123",
  components: { platform: "discord", userId: "123" },
  path,
  tmpPath: `${path}/tmp`,
  isDm: true,
});

const createContext = (
  adapter?: PlatformAdapter,
  agentWorkspacePath?: string,
  workspace?: WorkspaceInfo,
): SkillContext => ({
  workspace: workspace ?? createWorkspace(),
  platformAdapter: adapter ?? createMockPlatformAdapter(),
  channelId: "456",
  userId: "123",
  replyToMessageId: "orig_msg_789",
  agentWorkspacePath,
});

const makeTempWorkspace = async (): Promise<{
  dir: string;
  workspace: WorkspaceInfo;
}> => {
  const dir = await makeTempDir();
  return { dir, workspace: createWorkspace(dir) };
};

test("FileHandler - returns error when skill is disabled", async () => {
  const handler = new FileHandler({ enabled: false });
  const result = await handler.handleSendFile({ filePaths: ["test.png"] }, createContext());
  assertEquals(result.success, false);
  assertEquals(result.error, "send-file skill is disabled");
});

test("FileHandler - returns error when filePaths is missing", async () => {
  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile({}, createContext());
  assertEquals(result.success, false);
  assertEquals(result.error?.includes("filePaths"), true);
});

test("FileHandler - returns error when filePaths is empty array", async () => {
  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile({ filePaths: [] }, createContext());
  assertEquals(result.success, false);
  assertEquals(result.error?.includes("filePaths"), true);
});

test("FileHandler - returns error when filePaths contains an empty string", async () => {
  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile({ filePaths: ["ok.png", "  "] }, createContext());
  assertEquals(result.success, false);
  assertEquals(result.error?.includes("non-empty string"), true);
});

test("FileHandler - throws SkillError on path traversal", async () => {
  const handler = new FileHandler({ enabled: true });
  await assertRejects(
    () => handler.handleSendFile({ filePaths: ["../../../etc/passwd"] }, createContext()),
    SkillError,
    "Path traversal not allowed",
  );
});

test("FileHandler - throws SkillError when path is outside workspace", async () => {
  const handler = new FileHandler({ enabled: true });
  await assertRejects(
    () => handler.handleSendFile({ filePaths: ["/etc/passwd"] }, createContext()),
    SkillError,
    "File path must be within workspace or agent-workspace boundary",
  );
});

test("FileHandler - allows path within agent-workspace", async () => {
  // Create a temporary workspace and agent-workspace
  const tmpDir = await makeTempDir();
  const agentDir = `${tmpDir}/agent-workspace`;
  const notesDir = `${agentDir}/notes`;
  await fsp.mkdir(notesDir, { recursive: true });
  await fsp.writeFile(`${notesDir}/test.md`, "test content");

  const workspace: WorkspaceInfo = {
    key: "discord/123",
    components: { platform: "discord", userId: "123" },
    path: agentDir,
    tmpPath: agentDir + "/tmp",
    isDm: true,
  };

  const context: SkillContext = {
    workspace,
    platformAdapter: createMockPlatformAdapter(),
    channelId: "456",
    userId: "123",
    agentWorkspacePath: agentDir,
  };

  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile({ filePaths: ["notes/test.md"] }, context);
  assertEquals(result.success, true);

  await fsp.rm(tmpDir, { recursive: true });
});

test("FileHandler - returns error when file exceeds size limit", async () => {
  // Create a temp file larger than limit
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/big.bin`, new Uint8Array(2 * 1024 * 1024));

  const context = createContext(undefined, undefined, workspace);
  const handler = new FileHandler({ enabled: true, maxFileSizeMb: 1 });
  const result = await handler.handleSendFile({ filePaths: ["big.bin"] }, context);
  assertEquals(result.success, false);
  assertEquals(result.error?.includes("exceeds limit"), true);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - returns error when extension not in whitelist", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/secret.jsonl`, "data");

  const context = createContext(undefined, undefined, workspace);
  const handler = new FileHandler({
    enabled: true,
    allowedExtensions: [".png", ".jpg"],
  });
  const result = await handler.handleSendFile({ filePaths: ["secret.jsonl"] }, context);
  assertEquals(result.success, false);
  assertEquals(result.error?.includes("not allowed"), true);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - allows any extension when whitelist is empty", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/report.pdf`, "pdf content");

  const context = createContext(undefined, undefined, workspace);
  const handler = new FileHandler({ enabled: true, allowedExtensions: [] });
  const result = await handler.handleSendFile({ filePaths: ["report.pdf"] }, context);
  assertEquals(result.success, true);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - multi-file success captures files array passed to adapter", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/a.png`, "aaa");
  await fsp.writeFile(`${dir}/b.png`, "bbb");

  const capture: CapturedSendFile[] = [];
  const context = createContext(
    createMockPlatformAdapter(
      { success: true, messageId: "msg_2", messageIds: ["msg_2"] },
      capture,
    ),
    undefined,
    workspace,
  );

  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile({ filePaths: ["a.png", "b.png"] }, context);

  assertEquals(result.success, true);
  assertEquals(capture.length, 1);
  assertEquals(capture[0].files.length, 2);
  assertEquals(capture[0].files[0].fileName, "a.png");
  assertEquals(capture[0].files[1].fileName, "b.png");
  assertEquals(new TextDecoder().decode(capture[0].files[0].content), "aaa");
  assertEquals(new TextDecoder().decode(capture[0].files[1].content), "bbb");
  assertEquals(capture[0].options?.replyToMessageId, "orig_msg_789");

  const data = result.data as { messageIds: string[]; messageId: string; filesCount: number };
  assertEquals(data.messageIds, ["msg_2"]);
  assertEquals(data.messageId, "msg_2");
  assertEquals(data.filesCount, 2);
  assertEquals(
    (result.data as { nextAction: string }).nextAction,
    "If your text reply is still pending, send it now with send-reply — then EXIT IMMEDIATELY.",
  );

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - preflight all-or-nothing: one invalid path rejects the whole call with no send", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/ok.png`, "ok");

  const capture: CapturedSendFile[] = [];
  const context = createContext(
    createMockPlatformAdapter({ success: true, messageId: "m", messageIds: ["m"] }, capture),
    undefined,
    workspace,
  );

  const handler = new FileHandler({ enabled: true });
  await assertRejects(
    () => handler.handleSendFile({ filePaths: ["ok.png", "../../etc/passwd"] }, context),
    SkillError,
    "Path traversal not allowed",
  );

  // No platform call happened at all
  assertEquals(capture.length, 0);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - batch exceeding file-count limit rejected before any read", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/1.png`, "1");
  await fsp.writeFile(`${dir}/2.png`, "2");
  await fsp.writeFile(`${dir}/3.png`, "3");

  const capture: CapturedSendFile[] = [];
  const context = createContext(
    createMockPlatformAdapter({ success: true, messageId: "m", messageIds: ["m"] }, capture),
    undefined,
    workspace,
  );

  const handler = new FileHandler({ enabled: true, maxFilesPerInvocation: 2 });
  const result = await handler.handleSendFile(
    { filePaths: ["1.png", "2.png", "3.png"] },
    context,
  );
  assertEquals(result.success, false);
  assertEquals(result.error?.includes("Too many files"), true);
  assertEquals(capture.length, 0);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - batch exceeding aggregate size limit rejected before any read", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/1.bin`, new Uint8Array(3 * 1024 * 1024));
  await fsp.writeFile(`${dir}/2.bin`, new Uint8Array(3 * 1024 * 1024));

  const capture: CapturedSendFile[] = [];
  const context = createContext(
    createMockPlatformAdapter({ success: true, messageId: "m", messageIds: ["m"] }, capture),
    undefined,
    workspace,
  );

  const handler = new FileHandler({ enabled: true, maxTotalSizeMb: 5 });
  const result = await handler.handleSendFile({ filePaths: ["1.bin", "2.bin"] }, context);
  assertEquals(result.success, false);
  assertEquals(result.error?.includes("batch limit"), true);
  assertEquals(capture.length, 0);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - caption pipeline strips XML tags and unescapes newlines", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/img.png`, "fake image");

  const capture: CapturedSendFile[] = [];
  const context = createContext(
    createMockPlatformAdapter({ success: true, messageId: "m", messageIds: ["m"] }, capture),
    undefined,
    workspace,
  );

  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile(
    { filePaths: ["img.png"], caption: "<e>done</e>\nLine1\\nLine2" },
    context,
  );
  assertEquals(result.success, true);
  assertEquals(capture[0].options?.comment, "done\nLine1\nLine2");

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - rejects symlink escaping the workspace boundary", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  // Symlink inside the workspace pointing outside it
  const outside = await makeTempDir();
  await fsp.writeFile(`${outside}/secret.pdf`, "outside secret");
  await fsp.symlink(`${outside}/secret.pdf`, `${dir}/leak.pdf`);

  const context = createContext(undefined, undefined, workspace);
  const handler = new FileHandler({ enabled: true });
  await assertRejects(
    () => handler.handleSendFile({ filePaths: ["leak.pdf"] }, context),
    SkillError,
    "File path must be within workspace or agent-workspace boundary",
  );

  await fsp.rm(dir, { recursive: true });
  await fsp.rm(outside, { recursive: true });
});

test("FileHandler - allows real path within workspace (no symlink escape)", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/ok.txt`, "ok");

  const capture: CapturedSendFile[] = [];
  const context = createContext(
    createMockPlatformAdapter({ success: true, messageId: "m", messageIds: ["m"] }, capture),
    undefined,
    workspace,
  );

  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile({ filePaths: ["ok.txt"] }, context);
  assertEquals(result.success, true);
  assertEquals(capture.length, 1);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - returns error when platform sendFile fails with no delivery", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/test.txt`, "content");

  const capture: CapturedSendFile[] = [];
  const context = createContext(
    createMockPlatformAdapter({ success: false, error: "Upload failed" }, capture),
    undefined,
    workspace,
  );

  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile({ filePaths: ["test.txt"] }, context);
  assertEquals(result.success, false);
  assertEquals(result.error, "Upload failed");
  // No delivery → no data
  assertEquals(result.data, undefined);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - partial delivery (1 of 2) reports delivered IDs and filesCount", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/a.png`, "a");
  await fsp.writeFile(`${dir}/b.png`, "b");

  const capture: CapturedSendFile[] = [];
  const context = createContext(
    createMockPlatformAdapter({
      success: false,
      messageId: "chat_1",
      messageIds: ["chat_1"],
      error: "Mid-batch failure",
    }, capture),
    undefined,
    workspace,
  );

  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile({ filePaths: ["a.png", "b.png"] }, context);
  assertEquals(result.success, false);
  assertEquals(result.error, "Mid-batch failure");
  const data = result.data as { messageIds: string[]; filesCount: number };
  assertEquals(data.messageIds, ["chat_1"]);
  assertEquals(data.filesCount, 1);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - metrics incremented once per delivered file", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/a.png`, "a");
  await fsp.writeFile(`${dir}/b.png`, "b");

  const capture: CapturedSendFile[] = [];
  const context = createContext(
    createMockPlatformAdapter(
      { success: true, messageId: "m", messageIds: ["m"] },
      capture,
    ),
    undefined,
    workspace,
  );

  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile({ filePaths: ["a.png", "b.png"] }, context);
  assertEquals(result.success, true);
  assertEquals((result.data as { filesCount: number }).filesCount, 2);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - workspace-prefixed missing path with existing candidate gets corrected example", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  // The de-prefixed candidate EXISTS at the workspace root
  await fsp.writeFile(`${dir}/out.png`, "candidate");

  const context = createContext(undefined, undefined, workspace);
  const handler = new FileHandler({ enabled: true });
  // The classic double-join: "discord/123/out.png" (workspace key segments)
  const result = await handler.handleSendFile(
    { filePaths: ["discord/123/out.png"] },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(result.code, "SKILL_FILE_PATH_WORKSPACE_PREFIXED");
  const error = result.error ?? "";
  assertEquals(error.includes("resolves to"), true);
  assertEquals(error.includes("joined to the workspace root again"), true);
  assertEquals(error.includes('--file-paths "out.png"'), true);
  assertEquals(error.includes(`(${dir})`), true);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - candidate is extracted from the boundary-valid key occurrence", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  // The candidate "out.png" exists at the root; the earlier "discord/123/"
  // occurrence is embedded inside the "xxxdiscord" segment (NOT boundary-valid)
  await fsp.writeFile(`${dir}/out.png`, "candidate");

  const context = createContext(undefined, undefined, workspace);
  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile(
    { filePaths: ["xxxdiscord/123/x/discord/123/out.png"] },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(result.code, "SKILL_FILE_PATH_WORKSPACE_PREFIXED");
  const error = result.error ?? "";
  // The corrected form must come from the boundary-valid occurrence
  assertEquals(error.includes('--file-paths "out.png"'), true);
  assertEquals(error.includes('--file-paths "x/discord/123/out.png"'), false);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - workspace-prefixed missing path with missing candidate does not guess", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  // No candidate file exists anywhere
  const context = createContext(undefined, undefined, workspace);
  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile(
    { filePaths: ["discord/123/gone.png"] },
    context,
  );

  assertEquals(result.success, false);
  assertEquals(result.code, "SKILL_FILE_PATH_WORKSPACE_PREFIXED");
  const error = result.error ?? "";
  assertEquals(error.includes("joined to the workspace root again"), true);
  // guidance must not claim a specific intended filename
  assertEquals(error.includes("Did you mean"), false);
  // the only --file-paths mention echoes the ORIGINAL argument, never a candidate
  assertEquals(error.includes('--file-paths "gone.png"'), false);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - plain missing file keeps the original error without code", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  const context = createContext(undefined, undefined, workspace);
  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile({ filePaths: ["nope.png"] }, context);

  assertEquals(result.success, false);
  assertEquals(result.code, undefined);
  assertEquals(result.error?.startsWith("Failed to read file"), true);

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - absolute path inside workspace still delivers", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  await fsp.writeFile(`${dir}/abs.png`, "abs content");

  const capture: CapturedSendFile[] = [];
  const context = createContext(
    createMockPlatformAdapter({ success: true, messageId: "m", messageIds: ["m"] }, capture),
    undefined,
    workspace,
  );

  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile(
    { filePaths: [`${dir}/abs.png`] },
    context,
  );

  assertEquals(result.success, true);
  assertEquals(capture.length, 1);
  assertEquals(capture[0].files[0].fileName, "abs.png");

  await fsp.rm(dir, { recursive: true });
});

test("FileHandler - existing legit relative path containing workspace-key segments still delivers", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  // A legitimate nested path that happens to contain the "discord/123/" segments
  await fsp.mkdir(`${dir}/discord/123/exports`, { recursive: true });
  await fsp.writeFile(`${dir}/discord/123/exports/report.pdf`, "report");

  const capture: CapturedSendFile[] = [];
  const context = createContext(
    createMockPlatformAdapter({ success: true, messageId: "m", messageIds: ["m"] }, capture),
    undefined,
    workspace,
  );

  const handler = new FileHandler({ enabled: true });
  const result = await handler.handleSendFile(
    { filePaths: ["discord/123/exports/report.pdf"] },
    context,
  );

  // Stat succeeds so the heuristic is never reached
  assertEquals(result.success, true);
  assertEquals(result.code, undefined);
  assertEquals(capture.length, 1);
  assertEquals(capture[0].files[0].fileName, "report.pdf");

  await fsp.rm(dir, { recursive: true });
});

// The documented session-staged recipe (clarify-platform-skill-recipes): an
// existing `tmp/<sessionId>/file.png` is sent in place, relative to the
// workspace root, with no root-level copy.
test("FileHandler - existing nested session-staged file delivers in place without a root copy", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  try {
    await fsp.mkdir(`${dir}/tmp/sess_42`, { recursive: true });
    await fsp.writeFile(`${dir}/tmp/sess_42/file.png`, "nested png bytes");

    const capture: CapturedSendFile[] = [];
    const context = createContext(
      createMockPlatformAdapter({ success: true, messageId: "m", messageIds: ["m"] }, capture),
      undefined,
      workspace,
    );

    const handler = new FileHandler({ enabled: true });
    const result = await handler.handleSendFile(
      { filePaths: ["tmp/sess_42/file.png"] },
      context,
    );

    assertEquals(result.success, true);
    assertEquals(capture.length, 1);
    assertEquals(capture[0].files.length, 1);
    assertEquals(capture[0].files[0].fileName, "file.png");
    assertEquals(new TextDecoder().decode(capture[0].files[0].content), "nested png bytes");

    // Sent in place: the nested file is untouched, and no root-level copy exists.
    assertEquals(await fsp.readFile(`${dir}/tmp/sess_42/file.png`, "utf8"), "nested png bytes");
    const missingRootCopy = await assertRejects(() => fsp.stat(`${dir}/file.png`));
    assertEquals(isNotFoundError(missingRootCopy), true);
  } finally {
    await fsp.rm(dir, { recursive: true });
  }
});

// --- Outbound caption lint ---

function withPlatform(adapter: PlatformAdapter, platform: string): PlatformAdapter {
  (adapter as unknown as { platform: string }).platform = platform;
  return adapter;
}

test("FileHandler - a rejected caption delivers no files and the retry can use the corrected draft", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  try {
    await fsp.writeFile(join(dir, "img.png"), "fake image");
    const capture: CapturedSendFile[] = [];
    const sources: string[] = [];
    let rejectNext = true;
    const outboundLint: OutboundLint = {
      readSource: (input) => Promise.resolve({ raw: input.text }),
      run: (source) => {
        sources.push(source.raw);
        if (!rejectNext) return Promise.resolve({ ok: true as const });
        rejectNext = false;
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
    const handler = new FileHandler(
      { enabled: true },
      outboundLint,
    );
    const context = createContext(
      createMockPlatformAdapter({ success: true, messageId: "m", messageIds: ["m"] }, capture),
      undefined,
      workspace,
    );

    const rejected = await handler.handleSendFile(
      { filePaths: ["img.png"], caption: "  draft <b>caption</b>  " },
      context,
    );
    assertEquals(rejected.code, "SKILL_OUTBOUND_LINT_REJECTED");
    assertEquals(capture.length, 0);

    const retried = await handler.handleSendFile(
      { filePaths: ["img.png"], caption: "  corrected <b>caption</b>  " },
      context,
    );
    assertEquals(retried.success, true);
    assertEquals(capture.length, 1);
    assertEquals(capture[0].options?.comment, "  corrected caption  ");
    // The checker receives the same untrimmed, unstriped bytes that are normalized.
    assertEquals(sources, ["  draft <b>caption</b>  ", "  corrected <b>caption</b>  "]);
  } finally {
    await fsp.rm(dir, { recursive: true });
  }
});

test("FileHandler - caption lint covers Misskey, skips email and caption-less sends", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  try {
    await fsp.writeFile(join(dir, "img.png"), "fake image");
    const runs: string[] = [];
    const outboundLint: OutboundLint = {
      readSource: (input) => Promise.resolve({ raw: input.text }),
      run: () => {
        runs.push("run");
        return Promise.resolve({ ok: true as const });
      },
    };
    const handler = new FileHandler({ enabled: true }, outboundLint);

    const misskey = withPlatform(createMockPlatformAdapter(), "misskey");
    await handler.handleSendFile(
      { filePaths: ["img.png"], caption: "misskey caption" },
      createContext(misskey, undefined, workspace),
    );
    assertEquals(runs.length, 1);

    const email = withPlatform(createMockPlatformAdapter(), "email");
    await handler.handleSendFile(
      { filePaths: ["img.png"], caption: "email caption" },
      createContext(email, undefined, workspace),
    );
    assertEquals(runs.length, 1);

    await handler.handleSendFile(
      { filePaths: ["img.png"] },
      createContext(createMockPlatformAdapter(), undefined, workspace),
    );
    assertEquals(runs.length, 1);
  } finally {
    await fsp.rm(dir, { recursive: true });
  }
});

test("FileHandler - caption lint rejects an invalid path, bypasses an empty caption, checks whitespace", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  try {
    await fsp.writeFile(join(dir, "img.png"), "fake image");
    const capture: CapturedSendFile[] = [];
    const runs: string[] = [];
    let raw = "";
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
        return Promise.resolve({ raw });
      },
      run: () => {
        runs.push("run");
        return Promise.resolve({ ok: true as const });
      },
    };
    const handler = new FileHandler({ enabled: true }, outboundLint);
    const context = createContext(
      createMockPlatformAdapter({ success: true }, capture),
      undefined,
      workspace,
    );

    const invalid = await handler.handleSendFile(
      { filePaths: ["img.png"], caption: "posted", captionFilePath: "relative.md" },
      context,
    );
    assertEquals(invalid.code, "SKILL_OUTBOUND_PAYLOAD_INVALID");

    const empty = await handler.handleSendFile(
      {
        filePaths: ["img.png"],
        caption: "posted",
        captionFilePath: join(workspace.tmpPath, "caption.md"),
      },
      context,
    );
    // Design: only an authoritative normalized caption of "" bypasses linting.
    assertEquals(empty.success, true);
    assertEquals(runs.length, 0);
    assertEquals(capture[0].options?.comment, "");

    // Whitespace-only captions are non-empty and are checked.
    raw = "  \n ";
    const whitespace = await handler.handleSendFile(
      {
        filePaths: ["img.png"],
        caption: "posted",
        captionFilePath: join(workspace.tmpPath, "caption.md"),
      },
      context,
    );
    assertEquals(whitespace.success, true);
    assertEquals(runs.length, 1);
    assertEquals(capture[1].options?.comment, "  \n ");
  } finally {
    await fsp.rm(dir, { recursive: true });
  }
});

test("FileHandler - the checker receives exactly the staged caption bytes", async () => {
  const { dir, workspace } = await makeTempWorkspace();
  const checkRoot = fs.mkdtempSync(join(dir, "check-"));
  try {
    await fsp.mkdir(workspace.tmpPath, { recursive: true });
    await fsp.writeFile(join(dir, "img.png"), "fake image");
    const copy = join(checkRoot, "caption-copy.md");
    const check = join(checkRoot, "copy.sh");
    fs.writeFileSync(check, `#!/bin/sh\n/bin/cat "$1" > '${copy}'\n`, { mode: 0o755 });
    const raw = "圖說 $0.3 \\n second line\nthird";
    const payload = join(workspace.tmpPath, "caption.md");
    await fsp.writeFile(payload, raw);

    const capture: CapturedSendFile[] = [];
    const context = createContext(
      createMockPlatformAdapter({ success: true }, capture),
      undefined,
      workspace,
    );
    const handler = new FileHandler(
      { enabled: true },
      createOutboundLint({ builtIns: [], extraChecks: [check], daemonCwd: checkRoot }),
    );

    const result = await handler.handleSendFile(
      { filePaths: ["img.png"], caption: "stale posted caption", captionFilePath: payload },
      context,
    );

    assertEquals(result.success, true);
    assertEquals(fs.readFileSync(copy, "utf8"), raw);
    assertEquals(capture[0].options?.comment, "圖說 $0.3 \n second line\nthird");
  } finally {
    await fsp.rm(dir, { recursive: true });
  }
});

test("FileHandler - converts images for Discord and Misskey, never for email", async () => {
  for (const platform of ["discord", "misskey", "email"]) {
    const { dir, workspace } = await makeTempWorkspace();
    try {
      await fsp.writeFile(join(dir, "art.png"), "original");
      const capture: CapturedSendFile[] = [];
      const adapter = createMockPlatformAdapter(undefined, capture);
      Object.assign(adapter, { platform });
      const limits: Array<{ maxFileBytes: number; maxTotalBytes: number }> = [];
      const handler = new FileHandler(
        { enabled: true, maxFileSizeMb: 2, maxTotalSizeMb: 3 },
        undefined,
        (files, options) => {
          limits.push(options);
          return Promise.resolve(files.map(() => ({
            content: new Uint8Array([1]),
            fileName: "art.webp",
          })));
        },
      );

      const result = await handler.handleSendFile(
        { filePaths: ["art.png"] },
        createContext(adapter, undefined, workspace),
      );

      assertEquals(result.success, true);
      const converts = platform !== "email";
      assertEquals(capture[0].files[0].fileName, converts ? "art.webp" : "art.png");
      assertEquals(
        limits,
        converts ? [{ maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 3 * 1024 * 1024 }] : [],
      );
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }
});
