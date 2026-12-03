/**
 * Shared OMP mock-session composition surface.
 *
 * The consume-unchanged builder consumed by the consumer skill-handoff suite
 * (`tests/integration/omp-skill-handoff/`, via `useMockOmpAgent`): one entry
 * point assembles the dimensions every OMP lifecycle scenario needs —
 * mode-scoped OMP launch identity ({permissionMode, native data root}),
 * OMP-shaped config catalogs, scripted connection/subprocess behavior and
 * destructive request fixtures.
 *
 * Honesty posture:
 * - There is NO readiness tuple, handshake, channel or state anywhere on the
 *   builder surface, and no synthetic-approval ledger: mock evidence is
 *   identified as mock evidence by this builder's own shape and by the owning
 *   suites' scenario names.
 * - Nothing here demonstrates native OMP binary behavior: catalogs are
 *   synthetic shapes, subprocess spawns are `bun run` mocks only, and the
 *   real production defaults (factory launch posture, real pool, real
 *   connector) are consumed unchanged wherever the flow touches them.
 *
 * Determinism: no timers are created or depended on by the builder itself;
 * FakeTime is NEVER permitted in tests that construct a real AgentProcessPool
 * or a subprocess connector (their liveness math uses real Date.now).
 */

import { AgentConnector } from "@acp/agent-connector.ts";
import { createAgentConfig } from "@acp/agent-factory.ts";
import { ompXdgDataHome } from "@utils/omp-paths.ts";
import {
  OMP_NATIVE_CACHE_EXECUTABLE_SHA256,
  OMP_NATIVE_CACHE_VERSION,
  ompNativeCacheDescriptor,
  ompNativeCacheExpectedAddons,
  ompNativeCachePlatform,
  type OmpNativeCacheSelection,
  serializeOmpNativeCacheManifest,
} from "@utils/omp-native-cache.ts";
import type { AgentConfig, ClientConfig, OmpPermissionMode } from "@acp/types.ts";
import type { Config } from "../../src/types/config.ts";
import { dirname, join } from "node:path";
import {
  createMockAcpConnection,
  type MockAcpConnection,
  type MockAcpConnectionScript,
} from "./mock-acp-connection.ts";
import fs from "node:fs";
import { makeTempDirSync } from "../../src/utils/fs-compat.ts";

/** The silent connector logger used across the mock suites. */
export const SILENT_LOGGER = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * The synthetic native payload every mock OMP launch selects, created lazily once per process.
 *
 * It must live OUTSIDE any deployment data root (the shipped location guard refuses a cache
 * inside `workspace.repoPath`), and mock suites never run native code, so the addon files are
 * placeholders. Selecting this payload keeps the real factory preflight on its shipped path
 * without claiming any native behavior.
 */
let mockNativeCache: OmpNativeCacheSelection | undefined;

export function mockOmpNativeCache(): OmpNativeCacheSelection {
  if (mockNativeCache !== undefined) return mockNativeCache;
  const platform = ompNativeCachePlatform();
  const cacheBase = makeTempDirSync({ prefix: "air-omp-mock-native-cache-" });
  // Best-effort: the payload is process-scoped, so one directory per test process is bounded
  // even where the runtime does not deliver this event.
  process.on("exit", () => {
    try {
      fs.rmSync(cacheBase, { recursive: true });
    } catch {
      // Already gone.
    }
  });
  const cache = ompNativeCacheDescriptor(cacheBase, platform, "development");
  const { exact } = ompNativeCacheExpectedAddons(platform);
  const arch = platform === "linux-x64" ? "x64" : "arm64";
  const names = exact.length > 0
    ? [...exact]
    : [`embedded-0123456789abcdef/pi_natives.linux-${arch}.node`];
  for (const name of names) {
    const path = join(cache.versionDir, name);
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, "mock-native-payload");
  }
  fs.writeFileSync(
    cache.manifestPath,
    serializeOmpNativeCacheManifest({
      version: OMP_NATIVE_CACHE_VERSION,
      platform,
      executableSha256: OMP_NATIVE_CACHE_EXECUTABLE_SHA256[platform],
      files: names.map((name) => ({ name, size: "mock-native-payload".length })),
    }),
  );
  mockNativeCache = {
    installRoot: cache.installRoot,
    launchExecutableVersion: OMP_NATIVE_CACHE_VERSION,
  };
  return mockNativeCache;
}

/**
 * Per-test Config for the OMP factory/pool: repoPath pinned to the test's
 * temp dir so mode roots land under it (keeps deriveActualRecoveryTarget's
 * namespace math honest against the recorded namespace) and the factory's
 * mkdirSync side effects stay inside the temp dir.
 */
export function createOmpTestConfig(params: {
  tempRepoRoot: string;
  poolKey?: string;
}): Config {
  return {
    platforms: {
      discord: { enabled: false, token: "mock" },
      misskey: { enabled: false, host: "http://localhost", token: "mock" },
    },
    agent: {
      defaultAgentType: "omp",
      model: "mock-model-canonical",
      systemPromptPath: "./test.md",
      tokenLimit: 20000,
      // The shipped `omp` factory requires the shared prepared native payload
      // before it spawns. Mock suites never run native code, so they select the
      // synthetic process-scoped payload below; it is a fixture, never evidence
      // of native behavior.
      ompNativeCache: mockOmpNativeCache(),
      ...(params.poolKey
        ? { sharedProcess: { jwtDir: `${params.tempRepoRoot}/skill-jwt`, reclaimIdleMs: 120_000 } }
        : {}),
    },
    memory: {},
    workspace: { repoPath: params.tempRepoRoot },
    logging: { level: "info" },
    replyPolicy: "channels",
    channels: [],
    // Partial launch-shape fixture: the OMP factory only consumes agent +
    // workspace; loader-gated fields stay at the harness default (same
    // pattern as shared-process.integration.test.ts).
  } as unknown as Config;
}

/**
 * Build the shipped-launch-posture OMP AgentConfig for a mode via the REAL
 * factory (workingDir is the mock subprocess's working directory; the mode data
 * root derives from repoPath). Call AFTER asserting the pinned launch assets
 * exist.
 */
export function buildOmpFactoryAgentConfig(params: {
  mode: OmpPermissionMode;
  tempRepoRoot: string;
  workingDir: string;
  poolKey?: string;
  sessionId?: string;
}): AgentConfig {
  const config = createOmpTestConfig({
    tempRepoRoot: params.tempRepoRoot,
    poolKey: params.poolKey,
  });
  return createAgentConfig(
    "omp",
    params.workingDir,
    config,
    params.mode === "native-yolo",
    undefined,
    params.sessionId,
    params.poolKey,
  );
}

/**
 * The OMP subprocess swap helper (sibling of the OpenCode useMockAgent, which
 * stays untouched): point the factory-built config at the mock agent over
 * stdio. The launch is the Bun form (`bun run --no-env-file <mock>`); the
 * `allowRun` flag stays accepted for the crash-witness callers but is a no-op,
 * because Bun needs no permission flag for the mock's side-process spawn.
 */
export function useMockOmpAgent(
  agentConfig: AgentConfig,
  params: {
    stateDir: string;
    catalog?: "grouped" | "flat" | "miss" | "none";
    loadCatalog?: "grouped" | "flat" | "miss" | "none";
    recordRpcFile?: string;
    crashOnPrompt?: string;
    sidebro?: boolean;
    allowRun?: boolean;
  },
): AgentConfig {
  agentConfig.command = process.execPath;
  agentConfig.args = [
    "run",
    "--no-env-file",
    new URL("./mock-acp-agent.ts", import.meta.url).pathname,
  ];
  agentConfig.env = {
    ...agentConfig.env,
    MOCK_PROMPT_DELAY_MS: "0",
    MOCK_STATE_FILE: `${params.stateDir}/mock-state.json`,
  };
  if (params.catalog) agentConfig.env["MOCK_OMP_CONFIG_CATALOG"] = params.catalog;
  if (params.loadCatalog) agentConfig.env["MOCK_OMP_LOAD_CONFIG_CATALOG"] = params.loadCatalog;
  if (params.recordRpcFile) {
    agentConfig.env["MOCK_OMP_RECORD_RPC"] = params.recordRpcFile;
    agentConfig.env["MOCK_SIDEBRO"] = params.sidebro ? "1" : "0";
  }
  if (params.crashOnPrompt) agentConfig.env["MOCK_CRASH_ON_PROMPT"] = params.crashOnPrompt;
  return agentConfig;
}

/** Connection-tier input to the session builder. */
export interface OmpMockSessionInput {
  /** Mode-scoped launch identity for the connector's OMP env shape. */
  mode: OmpPermissionMode;
  /** Pool base root the native data root derives from (`{baseRoot}/omp-agent/{mode}/xdg-data`). */
  baseRoot: string;
  /** Script for the injected in-process connection (synthetic responses). */
  script: MockAcpConnectionScript;
  /** Client config overrides for the real ChatbotClient under the connector. */
  clientConfig?: Partial<ClientConfig>;
  /** Session cwd for the client config. */
  cwd?: string;
}

export interface OmpMockSession {
  /** Real AgentConnector with the scripted connection + capabilities injected. */
  connector: AgentConnector;
  /** RPC recorder over the injected connection. */
  connection: MockAcpConnection;
  /** The recorded launch posture for the requested mode (factory-shaped env). */
  agentConfig: AgentConfig;
  /**
   * Arm a manual crash signal on the connector: returns a fire() that rejects
   * the raced calls deterministically (no timers, no process).
   */
  armCrashSignal(): (message?: string) => void;
}

/**
 * Compose one connection-tier OMP mock session around a REAL AgentConnector.
 * The connector's connection is replaced with the scripted recorder;
 * capabilities carry loadSession so recovery paths are exercisable. Default
 * posture is fail-closed: empty catalogs unless scripted.
 */
export function buildOmpMockSession(input: OmpMockSessionInput): OmpMockSession {
  const cwd = input.cwd ?? input.baseRoot;
  const nativeDataHome = ompXdgDataHome(input.baseRoot, input.mode);

  const agentConfig: AgentConfig = {
    command: "true",
    args: [],
    cwd,
    env: {
      // The mode-distinct native data root IS this composition's mode-scoped
      // identity (session database, auth side files); the shared TMPDIR
      // convention carries the process temporary root.
      XDG_DATA_HOME: nativeDataHome,
      TMPDIR: `${input.baseRoot}/channel-tmp/${input.mode}`,
    },
  };

  const connector = new AgentConnector({
    agentConfig,
    clientConfig: {
      workingDir: cwd,
      platform: "discord",
      userId: "mock-user",
      channelId: "mock-channel",
      isDM: true,
      ...input.clientConfig,
    },
    skillRegistry: null,
    logger: SILENT_LOGGER,
    agentType: "omp",
    idleTimeoutConfig: { enabled: false, timeoutMs: 300_000, checkIntervalMs: 30_000 },
  });

  const connection = createMockAcpConnection(input.script, {
    deliverNotification: (notification) => {
      // Route scripted follow-ups through the real client when one exists.
      const client = connector.getClient();
      if (client) {
        // Scripted in-process notification: shape is composed by this file's
        // own scripts, so the boundary cast is a test-harness certainty.
        const asNotification = notification as unknown as Parameters<
          typeof client.sessionUpdate
        >[0];
        void client.sessionUpdate(asNotification);
      }
    },
  });

  connector["connection"] = connection.connection as unknown as typeof connector["connection"];
  connector["capabilities"] = { loadSession: true } as typeof connector["capabilities"];

  return {
    connector,
    connection,
    agentConfig,
    armCrashSignal: () => {
      const { promise, reject } = Promise.withResolvers<never>();
      promise.catch(() => {});
      connector["crashSignal"] = promise;
      // Keep the connection-tier liveness check coherent: isConnected reads
      // connection + process; a stub process keeps the surface honest without
      // a real subprocess.
      const stubProcess = {
        pid: -1,
        status: promise.then(() => ({ success: false, code: null, signal: "SIGKILL" as const })),
      } as unknown as typeof connector["process"];
      connector["process"] = stubProcess;
      return (message?: string) => {
        reject(new Error(message ?? "mock crash signal"));
      };
    },
  };
}

/** True while `pid` answers `kill -0` (ESRCH => dead; EPERM => alive-but-foreign). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Node maps ESRCH and EPERM to those `code`s directly.
    const code = error !== null && typeof error === "object" && "code" in error
      ? error.code
      : undefined;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

/**
 * Bounded `kill -0` liveness probe (polls an observable fact; no fixed sleep
 * used to await state) with an explicit failure message naming the
 * kill/ESRCH dependence as part of the subprocess-tier guard.
 */
export async function expectProcessGone(
  pid: number,
  what: string,
  attempts = 120,
): Promise<void> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (!processAlive(pid)) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 25);
    await promise;
  }
  throw new Error(`${what} (pid ${pid}) still live after bounded kill -0 observation`);
}
