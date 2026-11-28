// tests/skills/outbound-lint.test.ts
//
// Unit tests for the outbound checker runner and payload-source validation.
// Fixtures are local executable shell scripts with absolute interpreter/tool
// paths, because the runner spawns them with an empty environment.

import { assertEquals, assertFalse } from "@std/assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { test } from "bun:test";
import { makeTempDirSync } from "../../src/utils/fs-compat.ts";
import {
  createOutboundLint,
  isSafeProtectedComponent,
  OUTBOUND_LINT_PROTECTED_ROOT,
  OUTBOUND_LINT_REJECTED,
  OUTBOUND_LINT_REJECTED_ERROR,
  OUTBOUND_LINT_RESERVED_EXTRAS,
  OUTBOUND_LINT_UNAVAILABLE,
  OUTBOUND_PAYLOAD_INVALID,
  OUTBOUND_PAYLOAD_MAX_BYTES,
  type OutboundLintBuiltin,
  type ProtectedComponentMeta,
  type ProtectedPackageFs,
  resolveBuiltinOutboundLintChecks,
} from "../../src/skills/outbound-lint.ts";

function makeFixtureRoot(): string {
  return makeTempDirSync({ prefix: "outbound-lint-" });
}

function removePathSync(path: string): void {
  fs.rmSync(path, { recursive: true, force: true });
}

function writeCheck(root: string, name: string, body: string): string {
  const path = join(root, name);
  fs.writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return path;
}

function read(path: string): string {
  return fs.readFileSync(path, "utf8");
}

function exists(path: string): boolean {
  return fs.existsSync(path);
}

test("outbound lint - extension selects the argv convention", async () => {
  const root = makeFixtureRoot();
  try {
    const out = join(root, "args.txt");
    const body = `/usr/bin/printf '%s\\n' "$@" > '${out}'`;
    const sh = writeCheck(root, "check.sh", body);
    const bash = writeCheck(root, "check.bash", body);
    const unknown = writeCheck(root, "check", body);
    const py = writeCheck(root, "convert.py", body);

    const cases: Array<[string, (args: string[]) => boolean]> = [
      [sh, (args) => args.length === 1 && args[0].endsWith("/payload.md")],
      [bash, (args) => args.length === 1 && args[0].endsWith("/payload.md")],
      [unknown, (args) => args.length === 1 && args[0].endsWith("/payload.md")],
      [
        py,
        (args) => args.length === 2 && args[0] === "--check" && args[1].endsWith("/payload.md"),
      ],
    ];
    for (const [check, matchesArgs] of cases) {
      fs.rmSync(out, { force: true });
      const result = await createOutboundLint({
        builtIns: [],
        extraChecks: [check],
        daemonCwd: root,
      }).run({ raw: "x" });
      assertEquals(result.ok, true, check);
      assertEquals(matchesArgs(read(out).trim().split("\n")), true, check);
    }
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - empty environment, fixed cwd and no stdin payload", async () => {
  const root = makeFixtureRoot();
  const previousSentinel = process.env["OUTBOUND_LINT_DAEMON_SENTINEL"];
  process.env["OUTBOUND_LINT_DAEMON_SENTINEL"] = "leaked";
  try {
    const out = join(root, "observation.txt");
    const check = writeCheck(
      root,
      "observe.sh",
      `/usr/bin/printf 'env=%s\\ncwd=%s\\n' "\${OUTBOUND_LINT_DAEMON_SENTINEL:-missing}" "$(/bin/pwd)" > '${out}'\n` +
        `/bin/cat > '${out}.stdin'`,
    );

    const result = await createOutboundLint({ builtIns: [], extraChecks: [check], daemonCwd: root })
      .run({ raw: "payload bytes" });

    assertEquals(result.ok, true);
    const observed = read(out);
    assertEquals(observed.includes("env=missing"), true, observed);
    assertEquals(observed.includes(`cwd=${fs.realpathSync(root)}`), true, observed);
    assertEquals(read(`${out}.stdin`), "");
  } finally {
    if (previousSentinel === undefined) delete process.env["OUTBOUND_LINT_DAEMON_SENTINEL"];
    else process.env["OUTBOUND_LINT_DAEMON_SENTINEL"] = previousSentinel;
    removePathSync(root);
  }
});

test("outbound lint - every check starts before any is awaited", async () => {
  const root = makeFixtureRoot();
  try {
    const markers = [0, 1, 2].map((index) => join(root, `started-${index}`));
    const barrier = markers.map((marker) => `[ -f '${marker}' ]`).join(" && ");
    const checks = markers.map((marker, index) =>
      writeCheck(
        root,
        `barrier-${index}.sh`,
        `: > '${marker}'\nwhile :; do ${barrier} && break; /usr/bin/sleep 0.01; done`,
      )
    );

    const result = await createOutboundLint({ builtIns: [], extraChecks: checks, daemonCwd: root })
      .run({ raw: "x" });
    assertEquals(result.ok, true);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - all-zero exits pass", async () => {
  const root = makeFixtureRoot();
  try {
    const checks = [
      writeCheck(root, "zero.sh", "exit 0"),
      writeCheck(root, "also-zero.sh", "/usr/bin/true"),
    ];
    const result = await createOutboundLint({ builtIns: [], extraChecks: checks, daemonCwd: root })
      .run({ raw: "x" });
    assertEquals(result.ok, true);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - rejection reports the first failing configured check", async () => {
  const root = makeFixtureRoot();
  try {
    const failingFive = writeCheck(root, "five.sh", "exit 5");
    const failingSeven = writeCheck(root, "seven.sh", "exit 7");
    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [writeCheck(root, "zero.sh", "exit 0"), failingFive, failingSeven],
      daemonCwd: root,
    }).run({ raw: "x" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_REJECTED);
    assertEquals(result.result.error, OUTBOUND_LINT_REJECTED_ERROR);
    const data = result.result.data as Record<string, unknown>;
    assertEquals(data.exitCode, 5);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - an unavailable check outranks a rejection", async () => {
  const root = makeFixtureRoot();
  try {
    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [writeCheck(root, "fail.sh", "exit 1"), join(root, "missing-check.sh")],
      daemonCwd: root,
    }).run({ raw: "x" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
    assertEquals("data" in result.result, false);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - merges both streams per rejecting check and dedupes raw lines", async () => {
  const root = makeFixtureRoot();
  try {
    const payload = join(root, "payload.md");
    fs.writeFileSync(payload, "draft");
    const first = writeCheck(
      root,
      "first.sh",
      `/usr/bin/printf '%s:1:1: ERROR [dedupe/rule] only once\\n' "${payload}"\n` +
        `/usr/bin/printf 'alpha\\nshared\\n'\n/usr/bin/printf 'shared\\nbeta\\n' >&2\nexit 1`,
    );
    const second = writeCheck(root, "second.sh", `/usr/bin/printf 'gamma\\n'\nexit 2`);
    const passing = writeCheck(root, "passing.sh", `/usr/bin/printf 'ignored\\n'`);
    const silent = writeCheck(root, "silent.sh", "exit 2");

    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [first, second, passing, silent],
      daemonCwd: root,
    }).run({
      raw: "x",
      path: payload,
    });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    assertEquals(data.exitCode, 1);
    assertEquals(
      data.diagnostic,
      "[first.sh] L1:1 dedupe/rule: only once\n[first.sh]\nalpha\nshared\nbeta\n[second.sh]\ngamma",
    );
    assertEquals(data.truncated, false);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - clips an opaque fallback to the serialized ceiling", async () => {
  const root = makeFixtureRoot();
  try {
    const check = writeCheck(
      root,
      "verbose.sh",
      `/usr/bin/printf '%s\\n' "$(/usr/bin/printf 'a%.0s' $(/usr/bin/seq 1 3000))"\n` +
        `/usr/bin/printf '%s\\n' "$(/usr/bin/printf 'b%.0s' $(/usr/bin/seq 1 3000))"\nexit 1`,
    );

    const result = await createOutboundLint({ builtIns: [], extraChecks: [check], daemonCwd: root })
      .run({ raw: "x" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    assertEquals(data.truncated, true);
    const diagnostic = data.diagnostic as string;
    assertEquals(diagnostic.startsWith("[verbose.sh]\naaaa"), true);
    const serialized = Buffer.byteLength(
      JSON.stringify({
        success: false,
        error: OUTBOUND_LINT_REJECTED_ERROR,
        code: OUTBOUND_LINT_REJECTED,
        data,
        statusCode: 400,
      }),
      "utf8",
    ) + 1;
    assertEquals(serialized <= 768, true);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - a short fallback line is kept whole", async () => {
  const root = makeFixtureRoot();
  try {
    writeCheck(root, "exact.sh", `/usr/bin/printf 'exact-line\\n'\nexit 1`);

    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [join(root, "exact.sh")],
      daemonCwd: root,
    }).run({ raw: "x" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    assertEquals(data.truncated, false);
    assertEquals(data.diagnostic, "[exact.sh]\nexact-line");
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - no retained output omits diagnostic", async () => {
  const root = makeFixtureRoot();
  try {
    const check = writeCheck(root, "quiet.sh", "exit 3");
    const result = await createOutboundLint({ builtIns: [], extraChecks: [check], daemonCwd: root })
      .run({ raw: "x" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    assertEquals(data.exitCode, 3);
    assertEquals(data.truncated, false);
    assertEquals("diagnostic" in data, false);
  } finally {
    removePathSync(root);
  }
});

function serializedBytes(data: Record<string, unknown>): number {
  return Buffer.byteLength(
    JSON.stringify({
      success: false,
      error: OUTBOUND_LINT_REJECTED_ERROR,
      code: OUTBOUND_LINT_REJECTED,
      data,
      statusCode: 400,
    }),
    "utf8",
  ) + 1;
}

test("outbound lint - renders a compact pathless finding and ignores passing checks", async () => {
  const root = makeFixtureRoot();
  try {
    const payload = join(root, "payload.md");
    fs.writeFileSync(payload, "draft");
    const noisy = writeCheck(
      root,
      "noisy.sh",
      `/usr/bin/printf '%s:1:1: ERROR [noise] should not show\\n' "${payload}"\nexit 0`,
    );
    const reject = writeCheck(
      root,
      "reject.sh",
      `/usr/bin/printf '%s:12:3: \\033[1mERROR [style/rule] bad spacing\\033[0m\\n' "${payload}"\nexit 1`,
    );

    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [noisy, reject],
      daemonCwd: root,
    }).run({ raw: "x", path: payload });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    assertEquals(data.diagnostic, "[reject.sh] L12:3 style/rule: bad spacing");
    assertEquals((data.diagnostic as string).includes(payload), false);
    assertEquals((data.diagnostic as string).includes("noise"), false);
    assertEquals(serializedBytes(data) <= 768, true);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - preserves an explicit fix while clipping a long detail", async () => {
  const root = makeFixtureRoot();
  try {
    const payload = join(root, "payload.md");
    fs.writeFileSync(payload, "draft");
    const detail = "x".repeat(900);
    const reject = writeCheck(
      root,
      "reject.sh",
      `/usr/bin/printf '%s:5:2: ERROR [rule/a] ${detail}; fix: replacement\\n' "${payload}"\nexit 1`,
    );

    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [reject],
      daemonCwd: root,
    }).run({ raw: "x", path: payload });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    const diagnostic = data.diagnostic as string;
    assertEquals(diagnostic.includes("(fix: replacement)"), true);
    assertEquals(diagnostic.includes(detail), false);
    assertEquals(data.truncated, true);
    assertEquals(serializedBytes(data) <= 768, true);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - recognizes a finding after the raw capture is full", async () => {
  const root = makeFixtureRoot();
  try {
    const payload = join(root, "payload.md");
    fs.writeFileSync(payload, "draft");
    const reject = writeCheck(
      root,
      "late.sh",
      `/usr/bin/printf '%s\\n' "$(/usr/bin/printf 'z%.0s' $(/usr/bin/seq 1 5000))"\n` +
        `/usr/bin/printf '%s:9:1: ERROR [late/rule] after the cap\\n' "${payload}"\nexit 1`,
    );

    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [reject],
      daemonCwd: root,
    }).run({ raw: "x", path: payload });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    assertEquals(
      (data.diagnostic as string).includes("[late.sh] L9:1 late/rule: after the cap"),
      true,
    );
    assertEquals(data.truncated, true);
    assertEquals(serializedBytes(data) <= 768, true);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - discards an overlong finding tail through the next line", async () => {
  const root = makeFixtureRoot();
  try {
    const payload = join(root, "payload.md");
    fs.writeFileSync(payload, "draft");
    const reject = writeCheck(
      root,
      "long.sh",
      `/usr/bin/printf '%s:1:1: ERROR [long/rule] %s\\n' "${payload}" "$(/usr/bin/printf 'y%.0s' $(/usr/bin/seq 1 1100))"\n` +
        `/usr/bin/printf 'tail output\\n'\nexit 1`,
    );

    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [reject],
      daemonCwd: root,
    }).run({ raw: "x", path: payload });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    const diagnostic = data.diagnostic as string;
    // This checker's line is not a recognized finding, so the fallback keeps
    // its raw prefix and clips the tail rather than synthesizing a location.
    assertEquals(diagnostic.includes("L1:1"), false);
    assertEquals(diagnostic.includes("long/rule"), true);
    assertEquals(diagnostic.startsWith("[long.sh]"), true);
    assertEquals(data.truncated, true);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - handles CRLF, ANSI SGR and an unterminated final finding", async () => {
  const root = makeFixtureRoot();
  try {
    const payload = join(root, "payload.md");
    fs.writeFileSync(payload, "draft");
    const crlf = writeCheck(
      root,
      "crlf.sh",
      `/usr/bin/printf '%s:1:1: \\033[2mERROR [crlf/rule] first\\033[0m\\r\\n' "${payload}"\nexit 1`,
    );
    const unterminated = writeCheck(
      root,
      "final.sh",
      `/usr/bin/printf '%s:2:2: ERROR [final/rule] last' "${payload}"\nexit 1`,
    );

    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [crlf, unterminated],
      daemonCwd: root,
    }).run({
      raw: "x",
      path: payload,
    });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    assertEquals(
      data.diagnostic,
      "[crlf.sh] L1:1 crlf/rule: first\n[final.sh] L2:2 final/rule: last",
    );
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - a silent rejecting check adds no label", async () => {
  const root = makeFixtureRoot();
  try {
    const quiet = writeCheck(root, "quiet.sh", "exit 2");
    const loud = writeCheck(root, "loud.sh", `/usr/bin/printf 'only output\\n'\nexit 1`);

    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [quiet, loud],
      daemonCwd: root,
    }).run({ raw: "x" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    assertEquals(data.diagnostic, "[loud.sh]\nonly output");
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - a spawn failure is unavailable, never a pass", async () => {
  const root = makeFixtureRoot();
  try {
    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [join(root, "does-not-exist.sh"), writeCheck(root, "zero.sh", "exit 0")],
      daemonCwd: root,
    }).run({ raw: "x" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - a signal exit is unavailable", async () => {
  const root = makeFixtureRoot();
  try {
    const check = writeCheck(root, "signal.sh", "kill -TERM $$");
    const result = await createOutboundLint({ builtIns: [], extraChecks: [check], daemonCwd: root })
      .run({ raw: "x" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - a .py check with a missing interpreter is unavailable", async () => {
  const root = makeFixtureRoot();
  try {
    const path = join(root, "broken.py");
    fs.writeFileSync(path, "#!/nonexistent/interpreter\n", { mode: 0o755 });
    const result = await createOutboundLint({ builtIns: [], extraChecks: [path], daemonCwd: root })
      .run({ raw: "x" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - deadline settles a check whose helper holds a pipe open", async () => {
  const root = makeFixtureRoot();
  try {
    const helperPid = join(root, "helper.pid");
    const check = writeCheck(
      root,
      "fork.sh",
      `/usr/bin/sleep 30 & echo $! > '${helperPid}'\nexit 0`,
    );
    const started = Date.now();
    try {
      const result = await createOutboundLint({
        builtIns: [],
        extraChecks: [check],
        daemonCwd: root,
        deadlineMs: 600,
      }).run({ raw: "x" });
      const elapsed = Date.now() - started;

      assertEquals(result.ok, false);
      if (result.ok) return;
      assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
      assertEquals("data" in result.result, false);
      assertEquals(elapsed >= 500 && elapsed < 3000, true, `elapsed=${elapsed}`);
    } finally {
      const pid = Number(read(helperPid).trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - a sleeping check is killed at the deadline", async () => {
  const root = makeFixtureRoot();
  try {
    const pidFile = join(root, "check.pid");
    const check = writeCheck(root, "sleep.sh", `echo $$ > '${pidFile}'\n/usr/bin/sleep 30`);
    const started = Date.now();
    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [check],
      daemonCwd: root,
      deadlineMs: 600,
    }).run({ raw: "x" });
    const elapsed = Date.now() - started;

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
    assertEquals("data" in result.result, false);
    assertEquals(elapsed >= 500 && elapsed < 3000, true, `elapsed=${elapsed}`);

    const pid = Number(read(pidFile).trim());
    let stillAlive = true;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        process.kill(pid, 0);
      } catch {
        stillAlive = false;
        break;
      }
      await Bun.sleep(10);
    }
    assertEquals(stillAlive, false, `checker ${pid} survived SIGKILL`);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - an early spawn failure with a hanging peer settles on the deadline", async () => {
  const root = makeFixtureRoot();
  try {
    const started = Date.now();
    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [join(root, "missing.sh"), writeCheck(root, "hanging.sh", "/usr/bin/sleep 30")],
      daemonCwd: root,
      deadlineMs: 600,
    }).run({ raw: "x" });
    const elapsed = Date.now() - started;

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
    assertEquals(elapsed >= 500 && elapsed < 3000, true, `elapsed=${elapsed}`);
  } finally {
    removePathSync(root);
  }
});

// --- readSource path matrix ---

function stagingWorkspace(): { root: string; tmpRoot: string; staging: string } {
  const root = makeFixtureRoot();
  const tmpRoot = join(root, "tmp");
  const staging = join(tmpRoot, "sess_own");
  fs.mkdirSync(staging, { recursive: true });
  return { root, tmpRoot, staging };
}

async function expectPayloadFailure(
  lint: ReturnType<typeof createOutboundLint>,
  input: {
    text: string;
    payloadPath: unknown;
    workspaceTmpRoot: string;
    stagingRoot: string;
  },
): Promise<void> {
  const source = await lint.readSource(input);
  assertEquals("failure" in source, true);
  if (!("failure" in source)) return;
  assertEquals(source.failure.code, OUTBOUND_PAYLOAD_INVALID);
  assertEquals("data" in source.failure, false);
}

test("outbound lint - readSource accepts a staged regular file", async () => {
  const { root, tmpRoot, staging } = stagingWorkspace();
  try {
    const file = join(staging, "reply.md");
    fs.writeFileSync(file, "hello");
    const lint = createOutboundLint({
      builtIns: [],
      extraChecks: [join(root, "never.sh")],
      daemonCwd: root,
    });
    const source = await lint.readSource({
      text: "different",
      payloadPath: file,
      workspaceTmpRoot: tmpRoot,
      stagingRoot: staging,
    });
    assertEquals("failure" in source, false);
    if ("failure" in source) return;
    assertEquals(source.raw, "hello");
    assertEquals(source.path, fs.realpathSync(file));
    assertFalse(exists(join(root, "sentinel")));
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - readSource rejects a staging directory redirected outside tmp", async () => {
  const { root, tmpRoot, staging } = stagingWorkspace();
  const outside = makeFixtureRoot();
  try {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.writeFileSync(join(outside, "reply.md"), "outside");
    fs.symlinkSync(outside, staging);
    await expectPayloadFailure(
      createOutboundLint({ builtIns: [], extraChecks: [], daemonCwd: root }),
      {
        text: "",
        payloadPath: join(staging, "reply.md"),
        workspaceTmpRoot: tmpRoot,
        stagingRoot: staging,
      },
    );
  } finally {
    removePathSync(root);
    removePathSync(outside);
  }
});

test("outbound lint - readSource rejects a file symlink escaping staging", async () => {
  const { root, tmpRoot, staging } = stagingWorkspace();
  const outside = makeFixtureRoot();
  try {
    const target = join(outside, "secret.md");
    fs.writeFileSync(target, "secret");
    const link = join(staging, "reply.md");
    fs.symlinkSync(target, link);
    await expectPayloadFailure(
      createOutboundLint({ builtIns: [], extraChecks: [], daemonCwd: root }),
      {
        text: "",
        payloadPath: link,
        workspaceTmpRoot: tmpRoot,
        stagingRoot: staging,
      },
    );
  } finally {
    removePathSync(root);
    removePathSync(outside);
  }
});

test("outbound lint - readSource rejects sibling and parent staging redirects", async () => {
  const { root, tmpRoot, staging } = stagingWorkspace();
  try {
    const sibling = join(tmpRoot, "sess_sibling");
    fs.mkdirSync(sibling);
    fs.writeFileSync(join(sibling, "reply.md"), "sibling draft");
    const lint = createOutboundLint({ builtIns: [], extraChecks: [], daemonCwd: root });

    fs.rmSync(staging, { recursive: true, force: true });
    fs.symlinkSync(sibling, staging);
    await expectPayloadFailure(lint, {
      text: "",
      payloadPath: join(staging, "reply.md"),
      workspaceTmpRoot: tmpRoot,
      stagingRoot: staging,
    });

    fs.rmSync(staging, { force: true });
    fs.symlinkSync(tmpRoot, staging);
    await expectPayloadFailure(lint, {
      text: "",
      payloadPath: join(sibling, "reply.md"),
      workspaceTmpRoot: tmpRoot,
      stagingRoot: staging,
    });
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - readSource rejects a sibling-prefix path and a relative path", async () => {
  const { root, tmpRoot, staging } = stagingWorkspace();
  try {
    const sibling = join(tmpRoot, "sess_own-2");
    fs.mkdirSync(sibling);
    fs.writeFileSync(join(sibling, "reply.md"), "sibling");
    const lint = createOutboundLint({ builtIns: [], extraChecks: [], daemonCwd: root });

    await expectPayloadFailure(lint, {
      text: "",
      payloadPath: join(sibling, "reply.md"),
      workspaceTmpRoot: tmpRoot,
      stagingRoot: staging,
    });
    await expectPayloadFailure(lint, {
      text: "",
      payloadPath: "tmp/sess_own/reply.md",
      workspaceTmpRoot: tmpRoot,
      stagingRoot: staging,
    });
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - readSource rejects a directory and a FIFO", async () => {
  const { root, tmpRoot, staging } = stagingWorkspace();
  try {
    const lint = createOutboundLint({ builtIns: [], extraChecks: [], daemonCwd: root });
    const directory = join(staging, "dir.md");
    fs.mkdirSync(directory);
    await expectPayloadFailure(lint, {
      text: "",
      payloadPath: directory,
      workspaceTmpRoot: tmpRoot,
      stagingRoot: staging,
    });

    const fifo = join(staging, "fifo.md");
    execFileSync("/usr/bin/mkfifo", [fifo]);
    await expectPayloadFailure(lint, {
      text: "",
      payloadPath: fifo,
      workspaceTmpRoot: tmpRoot,
      stagingRoot: staging,
    });
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - readSource rejects an unreadable file", async () => {
  const { root, tmpRoot, staging } = stagingWorkspace();
  try {
    const file = join(staging, "unreadable.md");
    fs.writeFileSync(file, "hidden");
    fs.chmodSync(file, 0o000);
    if (process.getuid?.() === 0) return; // root bypasses the permission bits
    await expectPayloadFailure(
      createOutboundLint({ builtIns: [], extraChecks: [], daemonCwd: root }),
      {
        text: "",
        payloadPath: file,
        workspaceTmpRoot: tmpRoot,
        stagingRoot: staging,
      },
    );
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - readSource enforces the payload size cap", async () => {
  const { root, tmpRoot, staging } = stagingWorkspace();
  try {
    const lint = createOutboundLint({ builtIns: [], extraChecks: [], daemonCwd: root });
    const exact = join(staging, "exact.md");
    fs.writeFileSync(exact, Buffer.alloc(OUTBOUND_PAYLOAD_MAX_BYTES, 0x61));
    const accepted = await lint.readSource({
      text: "",
      payloadPath: exact,
      workspaceTmpRoot: tmpRoot,
      stagingRoot: staging,
    });
    assertEquals("failure" in accepted, false);
    if (!("failure" in accepted)) {
      assertEquals(accepted.raw.length, OUTBOUND_PAYLOAD_MAX_BYTES);
    }

    const over = join(staging, "over.md");
    fs.writeFileSync(over, Buffer.alloc(OUTBOUND_PAYLOAD_MAX_BYTES + 1, 0x61));
    await expectPayloadFailure(lint, {
      text: "",
      payloadPath: over,
      workspaceTmpRoot: tmpRoot,
      stagingRoot: staging,
    });
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - readSource accepts an empty file", async () => {
  const { root, tmpRoot, staging } = stagingWorkspace();
  try {
    const file = join(staging, "empty.md");
    fs.writeFileSync(file, "");
    const source = await createOutboundLint({ builtIns: [], extraChecks: [], daemonCwd: root })
      .readSource({
        text: "posted",
        payloadPath: file,
        workspaceTmpRoot: tmpRoot,
        stagingRoot: staging,
      });
    assertEquals("failure" in source, false);
    if (!("failure" in source)) assertEquals(source.raw, "");
  } finally {
    removePathSync(root);
  }
});

// --- text-only fallback ---

test("outbound lint - fallback writes a private 0600 .md file in a 0700 dir and removes it", async () => {
  const root = makeFixtureRoot();
  try {
    const copy = join(root, "copy.md");
    const fileMode = join(root, "file-mode");
    const dirMode = join(root, "dir-mode");
    const dirPath = join(root, "dir-path");
    const check = writeCheck(
      root,
      "capture.sh",
      `/bin/cat "$1" > '${copy}'\n` +
        `/usr/bin/stat -c '%a' "$1" > '${fileMode}'\n` +
        `/usr/bin/stat -c '%a' "$(/usr/bin/dirname "$1")" > '${dirMode}'\n` +
        `/usr/bin/dirname "$1" > '${dirPath}'`,
    );

    const result = await createOutboundLint({ builtIns: [], extraChecks: [check], daemonCwd: root })
      .run({ raw: "fallback text" });

    assertEquals(result.ok, true);
    assertEquals(read(copy), "fallback text");
    assertEquals(read(fileMode).trim(), "600");
    assertEquals(read(dirMode).trim(), "700");
    assertEquals(exists(read(dirPath).trim()), false);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - fallback directory is removed after a rejection", async () => {
  const root = makeFixtureRoot();
  try {
    const dirPath = join(root, "dir-path");
    const check = writeCheck(
      root,
      "reject.sh",
      `/usr/bin/dirname "$1" > '${dirPath}'\nexit 1`,
    );
    const result = await createOutboundLint({ builtIns: [], extraChecks: [check], daemonCwd: root })
      .run({ raw: "x" });
    assertEquals(result.ok, false);
    assertEquals(exists(read(dirPath).trim()), false);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - fallback directory is removed after an unavailable check", async () => {
  const root = makeFixtureRoot();
  try {
    const dirPath = join(root, "dir-path");
    const ok = writeCheck(root, "capture.sh", `/usr/bin/dirname "$1" > '${dirPath}'`);
    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [ok, join(root, "missing.sh")],
      daemonCwd: root,
    }).run({
      raw: "x",
    });
    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
    assertEquals(exists(read(dirPath).trim()), false);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - fallback setup failure is unavailable", async () => {
  const root = makeFixtureRoot();
  const previousTmp = process.env["TMPDIR"];
  try {
    const blocker = join(root, "not-a-directory");
    fs.writeFileSync(blocker, "x");
    process.env["TMPDIR"] = join(blocker, "nested");
    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [writeCheck(root, "zero.sh", "exit 0")],
      daemonCwd: root,
    }).run({
      raw: "x",
    });
    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
  } finally {
    if (previousTmp === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = previousTmp;
    removePathSync(root);
  }
});

test("outbound lint - keeps distinct opaque fallback lines and marks any omitted", async () => {
  const root = makeFixtureRoot();
  try {
    const first = writeCheck(
      root,
      "first.sh",
      `/usr/bin/printf 'first opaque\nfirst opaque second\n'\nexit 1`,
    );
    const second = writeCheck(root, "second.sh", `/usr/bin/printf 'first opaque\n'\nexit 1`);

    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [first, second],
      daemonCwd: root,
    }).run({ raw: "x" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    assertEquals(data.truncated, false);
    assertEquals(
      data.diagnostic,
      "[first.sh]\nfirst opaque\nfirst opaque second\n[second.sh]\nfirst opaque",
    );
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - reserves every primary header before detail", async () => {
  const root = makeFixtureRoot();
  try {
    const payload = join(root, "payload.md");
    fs.writeFileSync(payload, "draft");
    const first = writeCheck(
      root,
      "first.sh",
      `/usr/bin/printf '%s:1:1: ERROR [first/rule] %s\n' "${payload}" "$(/usr/bin/printf 'd%.0s' $(/usr/bin/seq 1 900))"\nexit 1`,
    );
    const second = writeCheck(
      root,
      "second.sh",
      `/usr/bin/printf '%s:2:2: ERROR [second/rule] short\n' "${payload}"\nexit 1`,
    );

    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [first, second],
      daemonCwd: root,
    }).run({
      raw: "x",
      path: payload,
    });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    const diagnostic = data.diagnostic as string;
    assertEquals(diagnostic.includes("[first.sh] L1:1 first/rule"), true);
    assertEquals(diagnostic.includes("[second.sh] L2:2 second/rule"), true);
    assertEquals(data.truncated, true);
    assertEquals(
      Buffer.byteLength(`${JSON.stringify(result.result)}\n`, "utf8") <= 768,
      true,
    );
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - converter review can be acknowledged without waiving hard findings", async () => {
  const root = makeFixtureRoot();
  try {
    const payload = join(root, "reply.md");
    const converter = resolve("skills/chinese-traditional-conversion/scripts/convert.py");
    const style = writeCheck(root, "style.sh", `if /usr/bin/grep -q '—' "$1"; then exit 1; fi`);
    const lint = createOutboundLint({
      builtIns: [],
      extraChecks: [converter, style],
      daemonCwd: root,
    });
    const run = (raw: string, acceptReview = false) => {
      fs.writeFileSync(payload, raw);
      return lint.run({ raw, path: payload }, acceptReview);
    };

    const first = await run("這次補不了了");
    if (first.ok) throw new Error("Expected a review rejection");
    const data = first.result.data as Record<string, unknown>;
    assertEquals(String(data.diagnostic).includes("--accept-review"), true);
    assertEquals(String(data.diagnostic).includes(payload), false);
    assertEquals(serializedBytes(data) <= 768, true);
    assertEquals((await run("這次補不了了", true)).ok, true);
    assertEquals((await run("這次補不了了 —", true)).ok, false);
    const mixed = await run("這次補不了了，頭发", true);
    if (mixed.ok) throw new Error("Expected a must-fix rejection");
    const diagnostic = String((mixed.result.data as Record<string, unknown>).diagnostic);
    assertEquals(diagnostic.includes("must-fix"), true);
    assertEquals(diagnostic.includes("L1:") && !diagnostic.includes("--accept-review"), true);
    assertEquals((await run("這次補不了了，`发`", true)).ok, false);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - clips a control-byte fix without dropping a later header", async () => {
  const root = makeFixtureRoot();
  try {
    const payload = join(root, "payload.md");
    fs.writeFileSync(payload, "draft");
    const fix = `FIX${"\x01".repeat(160)}${'"\\\\'.repeat(80)}`;
    const first = writeCheck(
      root,
      "first.sh",
      `/usr/bin/printf '%s:1:1: ERROR [first/rule] detail [fix→%s]\\n' "${payload}" '${fix}'\nexit 1`,
    );
    const second = writeCheck(
      root,
      "second.sh",
      `/usr/bin/printf '%s:2:2: ERROR [second/rule] short\\n' "${payload}"\nexit 1`,
    );

    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [first, second],
      daemonCwd: root,
    }).run({
      raw: "x",
      path: payload,
    });

    assertEquals(result.ok, false);
    if (result.ok) return;
    const data = result.result.data as Record<string, unknown>;
    const diagnostic = data.diagnostic as string;
    assertEquals(diagnostic.includes("[first.sh] L1:1 first/rule"), true);
    assertEquals(diagnostic.includes("[second.sh] L2:2 second/rule"), true);
    assertEquals(diagnostic.includes("(fix: FIX"), true);
    assertEquals(diagnostic.includes(fix), false);
    assertEquals(diagnostic.includes(payload), false);
    assertEquals(data.truncated, true);
    assertEquals(
      Buffer.byteLength(`${JSON.stringify(result.result)}\n`, "utf8") <= 768,
      true,
    );
  } finally {
    removePathSync(root);
  }
});

// --- protected built-in resolution ---

const PROTECTED_ASSETS = [
  "char_map.json",
  "ambiguous_chars.json",
  "term_map.json",
  "naer_terms.json",
].map((name) => `${OUTBOUND_LINT_PROTECTED_ROOT}/chinese-traditional-conversion/assets/${name}`);
const PROTECTED_FILES = new Set([
  ...OUTBOUND_LINT_RESERVED_EXTRAS.slice(3),
  ...PROTECTED_ASSETS,
]);

interface ProtectedFixtureOptions {
  uid?: number;
  missing?: ReadonlySet<string>;
  denied?: ReadonlySet<string>;
  override?: (path: string) => ProtectedComponentMeta | undefined;
}

function protectedFixtureFs(
  options: ProtectedFixtureOptions = {},
): ProtectedPackageFs & { readonly seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    lstat(path: string): ProtectedComponentMeta {
      seen.push(path);
      if (options.missing?.has(path)) throw new Error(`missing ${path}`);
      const overridden = options.override?.(path);
      if (overridden !== undefined) return overridden;
      const file = PROTECTED_FILES.has(path);
      return { kind: file ? "file" : "directory", uid: 0, mode: file ? 0o444 : 0o755 };
    },
    access(path: string): void {
      if (options.denied?.has(path)) throw new Error(`denied ${path}`);
    },
    uid(): number | undefined {
      return options.uid ?? 1001;
    },
  };
}

function builtinDescriptor(label: string, script: string): OutboundLintBuiltin {
  return {
    label,
    command: "/bin/sh",
    args: (payloadPath) => [script, payloadPath],
    env: { PATH: "/usr/bin:/bin" },
  };
}

test("outbound lint - protected built-in predicate rejects unsafe components", () => {
  const uid = 1001;
  const directory: ProtectedComponentMeta = { kind: "directory", uid: 0, mode: 0o755 };
  const file: ProtectedComponentMeta = { kind: "file", uid: 0, mode: 0o444 };

  assertEquals(isSafeProtectedComponent(directory, "directory", uid), true);
  assertEquals(isSafeProtectedComponent(file, "file", uid), true);
  assertEquals(isSafeProtectedComponent({ ...directory, uid: 1 }, "directory", uid), false);
  assertEquals(isSafeProtectedComponent({ ...file, mode: 0o464 }, "file", uid), false);
  assertEquals(isSafeProtectedComponent({ ...directory, mode: 0o775 }, "directory", uid), false);
  assertEquals(
    isSafeProtectedComponent({ kind: "symlink", uid: 0, mode: 0o777 }, "file", uid),
    false,
  );
  assertEquals(isSafeProtectedComponent(file, "directory", uid), false);
  assertEquals(isSafeProtectedComponent(file, "file", 0), false);
  assertEquals(isSafeProtectedComponent(file, "file", undefined), false);
});

test("outbound lint - protected built-in resolution walks parents before children", () => {
  const fs = protectedFixtureFs();
  const plan = resolveBuiltinOutboundLintChecks(fs);

  assertEquals(plan === null, false);
  if (plan === null) return;
  assertEquals(plan.map((check) => check.label), [
    "writing-style-guideline",
    "chinese-content-writing-guideline",
    "chinese-traditional-conversion",
  ]);
  assertEquals(plan[0].command, "/usr/bin/bash");
  assertEquals(plan[0].args("/staged/draft.md", false), [
    `${OUTBOUND_LINT_PROTECTED_ROOT}/writing-style-guideline/scripts/lint.sh`,
    "/staged/draft.md",
  ]);
  assertEquals(plan[2].command, "/usr/bin/python3");
  assertEquals(plan[2].args("/staged/draft.md", false), [
    "-I",
    `${OUTBOUND_LINT_PROTECTED_ROOT}/chinese-traditional-conversion/scripts/convert.py`,
    "--check",
    "--lint-report",
    "/staged/draft.md",
  ]);
  assertEquals(plan[2].args("/staged/draft.md", true).includes("--accept-review"), true);
  assertEquals(plan.every((check) => check.env["PATH"] === "/usr/bin:/bin"), true);
  assertEquals(fs.seen.indexOf("/") < fs.seen.indexOf("/opt"), true);
  assertEquals(fs.seen.indexOf("/opt") < fs.seen.indexOf("/opt/air"), true);
  assertEquals(
    fs.seen.indexOf("/opt/air") <
      fs.seen.indexOf(`${OUTBOUND_LINT_PROTECTED_ROOT}/writing-style-guideline/scripts/lint.sh`),
    true,
  );
});

test("outbound lint - protected built-in resolution fails closed", () => {
  const converter =
    `${OUTBOUND_LINT_PROTECTED_ROOT}/chinese-traditional-conversion/scripts/convert.py`;
  const cases: Array<[string, ProtectedPackageFs]> = [
    ["missing input", protectedFixtureFs({ missing: new Set([converter]) })],
    [
      "symlink",
      protectedFixtureFs({
        override: (path) =>
          path === converter ? { kind: "symlink", uid: 0, mode: 0o777 } : undefined,
      }),
    ],
    [
      "writable ancestor",
      protectedFixtureFs({
        override: (path) =>
          path === "/opt/air" ? { kind: "directory", uid: 0, mode: 0o775 } : undefined,
      }),
    ],
    [
      "wrong owner",
      protectedFixtureFs({
        override: (path) =>
          path === converter ? { kind: "file", uid: 1000, mode: 0o444 } : undefined,
      }),
    ],
    ["uid 0 runtime", protectedFixtureFs({ uid: 0 })],
    ["unreadable file", protectedFixtureFs({ denied: new Set([converter]) })],
  ];

  for (const [name, fs] of cases) {
    assertEquals(resolveBuiltinOutboundLintChecks(fs), null, name);
  }
});

// --- two-stage execution ---

test("outbound lint - built-ins settle sequentially and extras start together", async () => {
  const root = makeFixtureRoot();
  try {
    const first = writeCheck(
      root,
      "builtin-first.sh",
      `: > '${join(root, "first-ran")}'\n/usr/bin/sleep 0.05`,
    );
    const second = writeCheck(
      root,
      "builtin-second.sh",
      `[ -f '${join(root, "first-ran")}' ] || exit 9\n` +
        `: > '${join(root, "second-ran")}'\n/usr/bin/sleep 0.05`,
    );
    const third = writeCheck(
      root,
      "builtin-third.sh",
      `[ -f '${join(root, "second-ran")}' ] || exit 9\n` +
        `: > '${join(root, "third-ran")}'\n` +
        `# A helper inherits the pipe, so the next stage waits for drain too.\n` +
        `/usr/bin/sleep 0.2 &\nexit 0`,
    );
    const extraMarkers = [0, 1, 2].map((index) => join(root, `extra-${index}`));
    const barrier = extraMarkers.map((marker) => `[ -f '${marker}' ]`).join(" && ");
    const extras = extraMarkers.map((marker, index) =>
      writeCheck(
        root,
        `extra-${index}.sh`,
        `[ -f '${join(root, "third-ran")}' ] || exit 8\n` +
          `: > '${marker}'\n` +
          `while :; do ${barrier} && break; /usr/bin/sleep 0.01; done`,
      )
    );

    const result = await createOutboundLint({
      builtIns: [
        builtinDescriptor("first-builtin", first),
        builtinDescriptor("second-builtin", second),
        builtinDescriptor("third-builtin", third),
      ],
      extraChecks: extras,
      daemonCwd: root,
      deadlineMs: 2_000,
    }).run({ raw: "x" });

    assertEquals(result.ok, true);
    assertEquals(extraMarkers.every((marker) => exists(marker)), true);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - filled scratch dir defaults to 0700", async () => {
  const root = makeFixtureRoot();
  try {
    const modeFile = join(root, "dir-mode");
    const script = writeCheck(
      root,
      "mode.sh",
      `/usr/bin/stat -c '%a' "$TMPDIR" > '${modeFile}'`,
    );
    const result = await createOutboundLint({
      builtIns: [builtinDescriptor("mode-builtin", script)],
      extraChecks: [],
      daemonCwd: root,
      deadlineMs: 2_000,
    }).run({ raw: "x" });

    assertEquals(result.ok, true);
    assertEquals(read(modeFile).trim(), "700");
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - rejection continues later built-ins, then extras, first failure wins", async () => {
  const root = makeFixtureRoot();
  try {
    const payload = join(root, "payload.md");
    fs.writeFileSync(payload, "draft");
    const first = writeCheck(
      root,
      "reject-first.sh",
      `/usr/bin/printf '%s:1:1: ERROR [first/rule] first finding\\n' "$1"\nexit 1`,
    );
    const second = writeCheck(
      root,
      "reject-second.sh",
      `/usr/bin/printf '%s:2:2: ERROR [second/rule] second finding\\n' "$1"\nexit 3`,
    );
    const third = writeCheck(
      root,
      "reject-third.sh",
      `: > '${join(root, "third-after-rejection")}'\nexit 0`,
    );
    const extra = writeCheck(
      root,
      "reject-extra.sh",
      `[ -f '${join(root, "third-after-rejection")}' ] || exit 9\n` +
        `/usr/bin/printf '%s:3:3: ERROR [extra/rule] extra finding\\n' "$1"\nexit 4`,
    );

    const result = await createOutboundLint({
      builtIns: [
        builtinDescriptor("first-builtin", first),
        builtinDescriptor("second-builtin", second),
        builtinDescriptor("third-builtin", third),
      ],
      extraChecks: [extra],
      daemonCwd: root,
      deadlineMs: 2_000,
    }).run({ raw: "x", path: payload });

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_REJECTED);
    const data = result.result.data as Record<string, unknown>;
    assertEquals(data.exitCode, 1);
    const diagnostic = String(data.diagnostic);
    assertEquals(diagnostic.includes("[first-builtin] L1:1 first/rule: first finding"), true);
    assertEquals(diagnostic.includes("[second-builtin] L2:2 second/rule: second finding"), true);
    assertEquals(diagnostic.includes("[reject-extra.sh] L3:3 extra/rule: extra finding"), true);
    assertEquals(diagnostic.includes("[third-builtin]"), false);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - a later unavailable outranks an earlier rejection and keeps running", async () => {
  const root = makeFixtureRoot();
  try {
    const first = writeCheck(root, "reject.sh", "exit 1");
    const third = writeCheck(
      root,
      "after-unavailable.sh",
      `: > '${join(root, "ran-after-unavailable")}'\nexit 0`,
    );
    const result = await createOutboundLint({
      builtIns: [
        builtinDescriptor("rejecting-builtin", first),
        {
          label: "missing-builtin",
          command: join(root, "missing-interpreter"),
          args: () => [],
          env: { PATH: "/usr/bin:/bin" },
        },
        builtinDescriptor("last-builtin", third),
      ],
      extraChecks: [],
      daemonCwd: root,
      deadlineMs: 2_000,
    }).run({ raw: "x" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
    assertEquals("data" in result.result, false);
    assertEquals(exists(join(root, "ran-after-unavailable")), true);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - an unavailable plan launches no extras and carries no data", async () => {
  const root = makeFixtureRoot();
  try {
    const sentinel = join(root, "extra-ran");
    const extra = writeCheck(root, "extra.sh", `: > '${sentinel}'`);
    const result = await createOutboundLint({
      builtIns: null,
      extraChecks: [extra],
      daemonCwd: root,
    }).run({ raw: "valid draft" });

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
    assertEquals("data" in result.result, false);
    assertEquals(exists(sentinel), false);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - deadline kills a built-in helper group and removes scratch", async () => {
  const root = makeFixtureRoot();
  try {
    const helperPid = join(root, "helper.pid");
    const scratchPath = join(root, "scratch-path");
    const script = writeCheck(
      root,
      "fork-builtin.sh",
      `echo "$TMPDIR" > '${scratchPath}'\n` +
        `/usr/bin/sleep 30 & echo $! > '${helperPid}'\nexit 0`,
    );
    const started = Date.now();
    const result = await createOutboundLint({
      builtIns: [builtinDescriptor("fork-builtin", script)],
      extraChecks: [],
      daemonCwd: root,
      deadlineMs: 600,
    }).run({ raw: "x" });
    const elapsed = Date.now() - started;

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
    assertEquals(elapsed >= 500 && elapsed < 3_000, true, `elapsed=${elapsed}`);
    const pid = Number(read(helperPid).trim());
    let alive = true;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
        break;
      }
      await Bun.sleep(10);
    }
    assertEquals(alive, false, `helper ${pid} survived the group kill`);
    assertEquals(exists(read(scratchPath).trim()), false);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - deadline crossing during extras still settles unavailable", async () => {
  const root = makeFixtureRoot();
  try {
    const extraPid = join(root, "extra.pid");
    const slowBuiltin = writeCheck(root, "slow-builtin.sh", "/usr/bin/sleep 0.3");
    const hangingExtra = writeCheck(
      root,
      "hanging-extra.sh",
      `echo $$ > '${extraPid}'\n/usr/bin/sleep 30`,
    );
    const started = Date.now();
    const result = await createOutboundLint({
      builtIns: [builtinDescriptor("slow-builtin", slowBuiltin)],
      extraChecks: [hangingExtra],
      daemonCwd: root,
      deadlineMs: 600,
    }).run({ raw: "x" });
    const elapsed = Date.now() - started;

    assertEquals(result.ok, false);
    if (result.ok) return;
    assertEquals(result.result.code, OUTBOUND_LINT_UNAVAILABLE);
    assertEquals(elapsed >= 500 && elapsed < 3_000, true, `elapsed=${elapsed}`);
    const pid = Number(read(extraPid).trim());
    let alive = true;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
        break;
      }
      await Bun.sleep(10);
    }
    assertEquals(alive, false, `extra ${pid} survived the deadline`);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - both stages share one text-only 0600 payload and 0700 scratch", async () => {
  const root = makeFixtureRoot();
  try {
    const builtinPath = join(root, "builtin-path");
    const builtinMode = join(root, "builtin-mode");
    const extraPath = join(root, "extra-path");
    const extraMode = join(root, "extra-mode");
    const dirPath = join(root, "scratch-dir");
    const builtin = writeCheck(
      root,
      "capture-builtin.sh",
      `echo "$1" > '${builtinPath}'\n/usr/bin/stat -c '%a' "$1" > '${builtinMode}'\n` +
        `echo "$TMPDIR" > '${dirPath}'`,
    );
    const extra = writeCheck(
      root,
      "capture-extra.sh",
      `echo "$1" > '${extraPath}'\n/usr/bin/stat -c '%a' "$1" > '${extraMode}'`,
    );

    const result = await createOutboundLint({
      builtIns: [builtinDescriptor("capture-builtin", builtin)],
      extraChecks: [extra],
      daemonCwd: root,
      deadlineMs: 2_000,
    }).run({ raw: "shared bytes" });

    assertEquals(result.ok, true);
    assertEquals(read(builtinPath).trim(), read(extraPath).trim());
    assertEquals(read(builtinMode).trim(), "600");
    assertEquals(read(extraMode).trim(), "600");
    assertEquals(exists(read(dirPath).trim()), false);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - exact reserved extra spellings never launch", async () => {
  const root = makeFixtureRoot();
  try {
    const first = writeCheck(root, "custom-a.sh", `: > '${join(root, "a-ran")}'`);
    const second = writeCheck(root, "custom-b.sh", `: > '${join(root, "b-ran")}'`);
    const legacyStyle = OUTBOUND_LINT_RESERVED_EXTRAS[0];
    const protectedStyle = OUTBOUND_LINT_RESERVED_EXTRAS[3];
    const result = await createOutboundLint({
      builtIns: [],
      extraChecks: [
        legacyStyle,
        first,
        protectedStyle,
        legacyStyle,
        second,
        OUTBOUND_LINT_RESERVED_EXTRAS[5],
        OUTBOUND_LINT_RESERVED_EXTRAS[2],
        OUTBOUND_LINT_RESERVED_EXTRAS[4],
      ],
      daemonCwd: root,
      deadlineMs: 2_000,
    }).run({ raw: "x" });

    assertEquals(result.ok, true);
    assertEquals(exists(join(root, "a-ran")), true);
    assertEquals(exists(join(root, "b-ran")), true);
  } finally {
    removePathSync(root);
  }
});

// --- strict UTF-8 ---

test("outbound lint - invalid UTF-8 fails before a checker and leaves its sentinel untouched", async () => {
  const { root, tmpRoot, staging } = stagingWorkspace();
  try {
    const payload = join(staging, "invalid.md");
    fs.writeFileSync(payload, Buffer.from([0xc3, 0x28]));
    const sentinel = join(root, "checker-ran");
    const check = writeCheck(root, "sentinel.sh", `: > '${sentinel}'`);
    const lint = createOutboundLint({ builtIns: [], extraChecks: [check], daemonCwd: root });
    const source = await lint.readSource({
      text: "",
      payloadPath: payload,
      workspaceTmpRoot: tmpRoot,
      stagingRoot: staging,
    });

    assertEquals("failure" in source, true);
    if (!("failure" in source)) return;
    assertEquals(source.failure.code, OUTBOUND_PAYLOAD_INVALID);
    assertEquals(exists(sentinel), false);
    assertEquals("data" in source.failure, false);
  } finally {
    removePathSync(root);
  }
});

test("outbound lint - valid UTF-8 retains staged bytes including a BOM", async () => {
  const { root, tmpRoot, staging } = stagingWorkspace();
  try {
    const payload = join(staging, "bom.md");
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("加值内容")]);
    fs.writeFileSync(payload, bytes);
    const copy = join(root, "copied.md");
    const check = writeCheck(root, "copy.sh", `/bin/cat "$1" > '${copy}'`);
    const lint = createOutboundLint({ builtIns: [], extraChecks: [check], daemonCwd: root });
    const source = await lint.readSource({
      text: "",
      payloadPath: payload,
      workspaceTmpRoot: tmpRoot,
      stagingRoot: staging,
    });

    assertEquals("failure" in source, false);
    if ("failure" in source) return;
    assertEquals(source.raw, "\uFEFF加值内容");
    const result = await lint.run(source);
    assertEquals(result.ok, true);
    assertEquals(fs.readFileSync(copy), bytes);
  } finally {
    removePathSync(root);
  }
});
