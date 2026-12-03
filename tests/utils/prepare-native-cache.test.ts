// tests/utils/prepare-native-cache.test.ts
//
// The preparation entry for the shared OMP native runtime payload: identity preflight, the real
// ACP handshake requirement, atomic publish, idempotent reuse, incomplete-destination refusal
// and cleanup. A stub executable stands in for the pinned binary so these paths are exercised
// deterministically, with no network and no 380 MB extraction: the entry's contract is "run the
// verified executable, read what it extracted", which is exactly what the stub emulates.
//
// The real pinned executable is exercised by the documented native acceptance run; this suite
// never claims native success.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { join } from "node:path";
import {
  assertExpectedAddons,
  defaultCacheBase,
  listRegularFiles,
  prepareOmpNativeCache,
  resolveOnPath,
  runAcpInitialize,
  sha256File,
} from "../../scripts/omp/prepare-native-cache.ts";
import type { OmpNativeCachePlatform } from "@utils/omp-native-cache.ts";
import {
  ompDevelopmentNativeCacheBase,
  ompNativeCacheDescriptor,
  resolveOmpNativeCache,
} from "@utils/omp-native-cache.ts";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { test } from "bun:test";
import { makeTempDir, makeTempDirSync } from "../../src/utils/fs-compat.ts";

/** The loader appends the package version beneath the linked `natives` directory. */
const VERSION_DIR = "19.4.1";
/** OMP 19+ extracts ONE addon into a content-addressed `embedded-<hash>` subdirectory. */
const X64_ADDON = "embedded-0123456789abcdef/pi_natives.linux-x64.node";

/**
 * A stand-in for the pinned executable. `--version` reports the pin; `acp` performs the
 * loader's extraction into `$XDG_DATA_HOME/omp/natives/19.4.1/embedded-<hash>` (tolerating a write-protected
 * payload, exactly as the real loader does), then answers the JSON-RPC request.
 */
function stubSource(options: { version?: string; response?: string | null } = {}): string {
  const version = options.version ?? "omp/19.4.1";
  const response = options.response === undefined
    ? JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } })
    : options.response;
  const body = response === null ? "" : `console.log(${JSON.stringify(response)});\n`;
  return `#!/usr/bin/env -S bun run --no-env-file
import fs from "node:fs";
const mode = process.argv[2];
if (mode === "--version") {
  console.log(${JSON.stringify(version)});
} else if (mode === "acp") {
  const xdg = process.env["XDG_DATA_HOME"] ?? "";
  const dir = xdg + "/omp/natives/19.4.1";
  try {
    const path = dir + "/" + ${JSON.stringify(X64_ADDON)};
    fs.mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    if (!(() => { try { return fs.statSync(path).isFile(); } catch { return false; } })()) {
      fs.writeFileSync(path, "stub-addon");
    }
  } catch {
    // Write-protected payload: the real loader tolerates this and loads existing files.
  }
  // Consume the request line before answering, as the real agent does.
  let buffer = "";
  for await (const chunk of process.stdin) {
    buffer += new TextDecoder().decode(chunk);
    if (buffer.includes("\\n")) break;
  }
${body}} else {
  process.exit(2);
}
`;
}

interface StubEnv {
  tempDir: string;
  executable: string;
  cacheBase: string;
}

async function makeStubEnv(
  options: { version?: string; response?: string | null } = {},
): Promise<StubEnv> {
  const tempDir = await makeTempDir();
  const executable = `${tempDir}/omp-stub`;
  await fsp.writeFile(executable, stubSource(options));
  await fsp.chmod(executable, 0o755);
  return { tempDir, executable, cacheBase: `${tempDir}/cache` };
}

async function prepareStub(env: StubEnv, overrides: Partial<{ lockWaitMs: number }> = {}) {
  return await prepareOmpNativeCache({
    executable: env.executable,
    cacheBase: env.cacheBase,
    platform: "linux-x64",
    executableSha256: await sha256File(env.executable),
    timeoutMs: 20_000,
    ...overrides,
  });
}

test("prepareOmpNativeCache - publishes the addon payload plus a sidecar manifest and no probe state", async () => {
  const env = await makeStubEnv();
  try {
    const result = await prepareStub(env);

    assertEquals(result.reused, false);
    assertEquals(result.payloadDir, `${env.cacheBase}/linux-x64/natives`);
    assertEquals(result.manifest.files.map((file) => file.name).sort(), [X64_ADDON]);
    assertEquals(result.manifest.version, "19.4.1");
    assertEquals(result.manifest.platform, "linux-x64");
    for (const file of result.manifest.files) {
      const info = await fsp.stat(`${result.payloadDir}/19.4.1/${file.name}`);
      assertEquals(info.size, file.size, `${file.name} size matches the manifest`);
    }

    // Only the payload and its manifest are published: probe HOME/cwd/sessions are gone.
    const published = [...fs.readdirSync(`${env.cacheBase}/linux-x64`, { withFileTypes: true })]
      .map((e) => e.name).sort();
    assertEquals(published, ["native-manifest.json", "natives"]);
    const leftovers = [...fs.readdirSync(env.cacheBase, { withFileTypes: true })].filter((e) =>
      e.name.startsWith(".staging-") || e.name.includes("prepare-omp-natives")
    );
    assertEquals(leftovers, []);
  } finally {
    await fsp.rm(env.tempDir, { recursive: true });
  }
});

test("prepareOmpNativeCache - a complete matching payload is reused without rewriting it", async () => {
  const env = await makeStubEnv();
  try {
    const first = await prepareStub(env);
    const before = await fsp.stat(`${first.payloadDir}/${VERSION_DIR}/${X64_ADDON}`);

    const second = await prepareStub(env);

    assertEquals(second.reused, true);
    const after = await fsp.stat(`${second.payloadDir}/${VERSION_DIR}/${X64_ADDON}`);
    assertEquals(after.size, before.size);
    assertEquals(after.mtime?.getTime(), before.mtime?.getTime());
    assertEquals(after.ino, before.ino);
  } finally {
    await fsp.rm(env.tempDir, { recursive: true });
  }
});

test("prepareOmpNativeCache - an incomplete destination is refused, never overwritten", async () => {
  const env = await makeStubEnv();
  try {
    const addonPath = `${env.cacheBase}/linux-x64/${VERSION_DIR}/${X64_ADDON}`;
    await fsp.mkdir(addonPath.slice(0, addonPath.lastIndexOf("/")), { recursive: true });
    await fsp.writeFile(addonPath, "short");

    const error = await assertRejects(() => prepareStub(env), Error);
    assertStringIncludes(error.message, "Refusing to overwrite");
    // The half-written destination is untouched.
    assertEquals(
      await fsp.readFile(addonPath, "utf8"),
      "short",
    );
  } finally {
    await fsp.rm(env.tempDir, { recursive: true });
  }
});

test("prepareOmpNativeCache - identity preflight fails closed on a wrong version or checksum", async () => {
  const wrongVersion = await makeStubEnv({ version: "omp/18.10.3" });
  try {
    const wrongVersionSha = await sha256File(wrongVersion.executable);
    const error = await assertRejects(
      () =>
        prepareOmpNativeCache({
          executable: wrongVersion.executable,
          cacheBase: wrongVersion.cacheBase,
          platform: "linux-x64",
          executableSha256: wrongVersionSha,
          timeoutMs: 20_000,
        }),
      Error,
    );
    assertStringIncludes(error.message, "19.4.1");
  } finally {
    await fsp.rm(wrongVersion.tempDir, { recursive: true });
  }

  const env = await makeStubEnv();
  try {
    const error = await assertRejects(
      () =>
        prepareOmpNativeCache({
          executable: env.executable,
          cacheBase: env.cacheBase,
          platform: "linux-x64",
          executableSha256: "0".repeat(64),
          timeoutMs: 20_000,
        }),
      Error,
    );
    assertStringIncludes(
      error.message,
      "refusing to prepare a native payload from unverified bytes",
    );
    assertEquals(await fsp.stat(env.cacheBase).then(() => true).catch(() => false), false);
  } finally {
    await fsp.rm(env.tempDir, { recursive: true });
  }
});

test("prepareOmpNativeCache - a failed or absent handshake is never accepted as preparation", async () => {
  const errorResponse = await makeStubEnv({
    response: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "nope" } }),
  });
  try {
    const error = await assertRejects(() => prepareStub(errorResponse), Error);
    assertStringIncludes(error.message, "initialize returned an error");
  } finally {
    await fsp.rm(errorResponse.tempDir, { recursive: true });
  }

  const silent = await makeStubEnv({ response: null });
  try {
    const error = await assertRejects(() => prepareStub(silent), Error);
    assertStringIncludes(error.message, "no JSON-RPC initialize response");
  } finally {
    await fsp.rm(silent.tempDir, { recursive: true });
  }

  // `--version` alone never satisfies the handshake.
  const env = await makeStubEnv();
  try {
    const outcome = await runAcpInitialize({
      executable: env.executable,
      home: `${env.tempDir}/home`,
      cwd: `${env.tempDir}/cwd`,
      xdgDataHome: `${env.tempDir}/xdg`,
      timeoutMs: 500,
    });
    // The stub does answer, but a directory-only run must not: assert on the missing-response
    // path with an executable that never answers.
    assertEquals(outcome.ok, true);
    const never = await makeStubEnv({ response: null });
    try {
      const missing = await runAcpInitialize({
        executable: never.executable,
        home: `${never.tempDir}/home`,
        cwd: `${never.tempDir}/cwd`,
        xdgDataHome: `${never.tempDir}/xdg`,
        timeoutMs: 500,
      });
      assertEquals(missing.ok, false);
    } finally {
      await fsp.rm(never.tempDir, { recursive: true });
    }
  } finally {
    await fsp.rm(env.tempDir, { recursive: true });
  }
});

test("prepareOmpNativeCache - unsupported identity, missing executable and a held lock fail closed", async () => {
  const env = await makeStubEnv();
  try {
    const platformError = await assertRejects(
      () =>
        prepareOmpNativeCache({
          executable: env.executable,
          cacheBase: env.cacheBase,
          // An invalid identity is the input under test; the entry validates it at runtime.
          platform: "linux-riscv64" as unknown as OmpNativeCachePlatform,
          timeoutMs: 20_000,
        }),
      Error,
    );
    assertStringIncludes(platformError.message, "unsupported native cache platform");

    const missingError = await assertRejects(
      () =>
        prepareOmpNativeCache({
          executable: `${env.tempDir}/absent`,
          cacheBase: env.cacheBase,
          platform: "linux-x64",
          timeoutMs: 20_000,
        }),
      Error,
    );
    assertStringIncludes(missingError.message, "was not found");

    await fsp.mkdir(`${env.cacheBase}/.prepare-omp-natives.lock`, { recursive: true });
    const lockError = await assertRejects(() => prepareStub(env, { lockWaitMs: 0 }), Error);
    assertStringIncludes(lockError.message, "already running");
  } finally {
    await fsp.rm(env.tempDir, { recursive: true });
  }
});

test("runAcpInitialize - an unspawnable executable fails closed instead of raising", async () => {
  // `spawn` reports a missing executable through `error`; the bounded handshake must turn
  // that into a normal failure result with no unhandled error escaping the probe.
  const tempDir = await makeTempDir();
  try {
    const outcome = await runAcpInitialize({
      executable: `${tempDir}/absent-omp`,
      home: `${tempDir}/home`,
      cwd: `${tempDir}/cwd`,
      xdgDataHome: `${tempDir}/xdg`,
      timeoutMs: 500,
    });
    assert(outcome.ok === false);
    assertStringIncludes(outcome.reason, "failed to start");
    assertStringIncludes(outcome.reason, "absent-omp");
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("native payload helpers - expected addon sets and non-regular entries are enforced", async () => {
  assertExpectedAddons("linux-x64", [X64_ADDON]);
  const missing = (() => {
    try {
      assertExpectedAddons("linux-x64", ["notes.txt"]);
      return null;
    } catch (error) {
      return error as Error;
    }
  })();
  assertEquals(missing !== null, true);
  assertStringIncludes(missing!.message, "at least one file matching");
  assertExpectedAddons("linux-arm64", [
    "embedded-0123456789abcdef/pi_natives.linux-arm64.node",
  ]);

  const tempDir = await makeTempDir();
  try {
    await fsp.writeFile(`${tempDir}/pi_natives.linux-x64-modern.node`, "x");
    await fsp.symlink("/nowhere", `${tempDir}/pi_natives.linux-x64-baseline.node`);
    const error = (() => {
      try {
        listRegularFiles(tempDir);
        return null;
      } catch (caught) {
        return caught as Error;
      }
    })();
    assertEquals(error !== null, true);
    assertStringIncludes(error!.message, "non-regular entry");
  } finally {
    await fsp.rm(tempDir, { recursive: true });
  }
});

test("resolveOnPath - resolves names, paths and misses", () => {
  const tempDir = process.env["TMPDIR"] ?? "/tmp";
  assertEquals(resolveOnPath("definitely-not-a-real-binary-xyz", tempDir), undefined);
  assertEquals(resolveOnPath(`${tempDir}/not-here-either`), undefined);
  assertEquals(resolveOnPath("git", "/usr/bin:/bin"), "/usr/bin/git");
});

test("defaultCacheBase - the CLI default is exactly the root the launch resolver reads", () => {
  const absentImageBase = `${makeTempDirSync()}/not-an-installed-image`;
  const platform: OmpNativeCachePlatform = "linux-x64";

  // Development branch: the published install root and the resolved install root must be the
  // SAME path, or the printed remedy would publish where the launch never looks.
  const base = defaultCacheBase(platform, absentImageBase);
  assertEquals(base, ompDevelopmentNativeCacheBase());
  assertEquals(
    ompNativeCacheDescriptor(base, platform, "development").installRoot,
    resolveOmpNativeCache({ platform, imageBase: absentImageBase, developmentBase: base })
      .installRoot,
  );
  // The resolver appends `{platform}` to the base the CLI default returns, and the base keeps
  // its own `air-friends/omp` segment.
  assertEquals(
    resolveOmpNativeCache({ platform, imageBase: absentImageBase, developmentBase: base })
      .installRoot,
    join(ompDevelopmentNativeCacheBase(), platform),
  );
  assertEquals(base.endsWith(join("air-friends", "omp")), true);
});
