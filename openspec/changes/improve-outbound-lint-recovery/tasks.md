# Tasks

## 1. Stock Adapter and Verdict (1.5h)

- [ ] 1.1 Add `scripts/outbound-lint/traditional-chinese.py` and the exact-path `classifyCheckerExit` in `src/skills/outbound-lint.ts`, following Design 1. Keep the converter unmodified. Add `stock traditional checker` tests in `tests/skills/outbound-lint.test.ts`: use a temp layout with the real converter and mandatory tables, compare adapter versus real `--check` for clean, review-only, protected and must-fix input, and verify input bytes after each call. Test invalid arguments, missing input/table, invalid UTF-8, and a synthetic converter exception in a separate fixture, without editing the bundled source. Directly test the pure classifier with the exact stock path (`0`, `1`, `2`, `3`, and an unexpected status), a different path with the same basename, and the raw converter path. Exercise generic nonzeros and unchanged precedence through the runner. Run `bun test tests/skills/outbound-lint.test.ts -t 'stock traditional checker|first failing configured check|unavailable check outranks'`; the override stays scoped to the exact stock path and checker failures never pass.
- [ ] 1.2 Install the adapter and converter dependency with the ownership and modes from Design 1 in `Containerfile`. Replace the converter entry and explain its verdict in `helm/values.yaml`, `config.example.yaml`, and `docs/reference/config-schema.md`. Record the change in `CHANGELOG.md`. No loader or chart rendering change. Against an already built candidate stock image, run the probe below without overriding the image user. It must exit zero after checking every installed file and directory, both verdict outcomes, and unavailable precedence. Do not build an image for the focused gate.

  ```sh
  podman run --rm --network none --entrypoint bun "$AIR_IMAGE" -e '
    import assert from "node:assert/strict";
    import { accessSync, constants, mkdtempSync, statSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import { createOutboundLint } from "/app/src/skills/outbound-lint.ts";
    const root = "/opt/air/outbound-lint";
    const p = join(root, "traditional-chinese");
    assert.notEqual(process.getuid(), 0);
    for (const path of ["/opt", "/opt/air"]) {
      assert.throws(() => accessSync(path, constants.W_OK));
    }
    for (const [path, mode] of [
      [root, 0o755],
      ...["converter", "converter/scripts", "converter/assets"].map(s => [join(root, s), 0o755]),
      [p, 0o555],
      [join(root, "converter/scripts/convert.py"), 0o444],
      ...["char_map.json", "ambiguous_chars.json", "term_map.json"].map(s => [join(root, "converter/assets", s), 0o444]),
    ]) {
      const stat = statSync(path);
      assert.equal(stat.uid, 0);
      assert.equal(stat.gid, 0);
      assert.equal(stat.mode & 0o777, mode);
      assert.throws(() => accessSync(path, constants.W_OK));
    }
    const path = join(mkdtempSync(join(tmpdir(), "lint-stock-")), "draft.md");
    const runner = createOutboundLint([p], "/app");
    for (const raw of ["An example.", "\u9762", "\x60\u53d1\x60"]) {
      writeFileSync(path, raw);
      assert.deepEqual(await runner.run({path, raw}), {ok: true});
    }
    const raw = "\u53d1";
    writeFileSync(path, raw);
    const blocked = await runner.run({path, raw});
    assert.equal(blocked.result?.code, "SKILL_OUTBOUND_LINT_REJECTED");
    assert.equal(blocked.result?.data?.exitCode, 2);
    writeFileSync(path, Buffer.from([0xff]));
    const unavailable = await createOutboundLint(["/usr/bin/false", p], "/app").run({path, raw: ""});
    assert.equal(unavailable.result?.code, "SKILL_OUTBOUND_LINT_UNAVAILABLE");
    assert.equal(unavailable.result?.data, undefined);
  '
  ```

## 2. Compact Diagnostics and OMP Boundary (2.5h, after 1.1)

- [ ] 2.1 Emit concise structured must-fix records in the owned adapter and change `CapturedStream`/`buildDiagnostic` in `src/skills/outbound-lint.ts` per Design 2. In `tests/skills/outbound-lint.test.ts`, replace the old 4,096-byte aggregate-budget assertions with complete serialized result checks. Preserve raw dedupe, silent-failure omission, stream coverage, and unavailable semantics. Use noisy pass/reject fixtures. Put a recognized blocker after the rejecting stream's raw capture cap with a real absolute path assembled from legal segments including `:` and exceeding the suffix scanner buffer. Split both the path prefix and finding across chunks. Cover ANSI SGR, CRLF, a final unterminated finding, and UTF-8/escape-heavy detail. Assert compact pathless location and useful fix in the prioritized finding, bounded fallback for opaque output, and stable first rejecting exit code. Run `bun test tests/skills/outbound-lint.test.ts -t 'diagnostic|merges both streams|stock traditional checker|first failing configured check'`; the serialized line including the suffix and LF must fit in 1,024 bytes.
- [ ] 2.2 Add `native OMP outbound lint diagnostic` to `tests/integration/omp-native-runtime/native-runtime.integration.test.ts`. Reuse `withNativeFixture`, `legAgentConfig`, a one-step native-YOLO `bash` call (native execute dispatch), and `startScriptedProvider`. Stage a synthetic draft at `legPathsFor(...).payload`. Set the fixture config's `agent.sharedProcess` to `{ enabled: false, jwtDir: join(fixture.root, "outbound-lint-jwt") }`. Use `createSkillJwt` with a fixture secret and the `sub`, `channel`, and `jti` claims to provision `${agentConfig.env.SKILL_JWT_DIR}/${SKILL_SESSION_ID}.jwt`. Run the real `send-reply.ts` via `bun run --no-env-file --no-install` and pass `--api-url` for a fixture loopback server. Its request ledger must record one call with the Bearer token, session ID, and staged path. Return HTTP `400` with the runner result from the noisy checkers in 2.1 and append `statusCode: 400` in the existing field order. Choose synthetic output that exercises the ceiling (`data.truncated: true`, 950–1,024 bytes including LF) and puts the short rule/location/fix before the clipped detail. Keep checker text and draft bytes out of the shell command. Use the provider's first tool-result block for model visibility and extend `observeAcpClient` to record the result of `classifyOutboundLintToolUpdate` on the matching real failed update. Require the first model-visible result to contain the code and finding without artifact access. Separately assert metadata-only ERROR logging with the ACP component fixture in `tests/acp/client.test.ts` and no diagnostic sentinel in the Skill API audit in `tests/skill-api/server.test.ts`. The native leg retains its FATAL logger. Do not add runtime config or classifier heuristics. Run `bun test tests/acp/client.test.ts tests/skill-api/server.test.ts tests/skills/scripts.test.ts -t 'lint|Lint|posts messageFilePath'`; with pinned OMP 18.6.1 and native harness prerequisites ready, run `OMP_NATIVE_ACCEPTANCE=1 bun test --timeout=120000 tests/integration/omp-native-runtime/native-runtime.integration.test.ts -t 'native OMP outbound lint diagnostic'`. A skipped leg or fixture-only render is not native acceptance.

## 3. Safe Text Correction (3h, after 1.1)

- [ ] 3.1 Add the session latches and confirmed reaction receipt in `src/skill-api/session-registry.ts`, the binding and receipt publication in `src/skill-api/server.ts` (`SkillAPIServer.executeSkillRequest`), and the dispatch callback in `src/skills/types.ts` (`SkillContext`) and `src/skills/reply-handler.ts` (`ReplyHandler.handleSendReply`). Follow Design 3. Add `outbound lint correction` component cases in `tests/skill-api/server.test.ts`: successful reaction marks only the owning session; rejection records trusted evidence without changing delivery counters; unavailable and unrelated skills do not; an adapter attempt that fails or remains in flight is distinguishable from lint rejection; fenced, replaced, or second concurrent send attempts do not reach the adapter while armed. Keep both existing late-rejection/confirmed-success orders. Run `bun test tests/skill-api/server.test.ts -t 'lint rejection|late rejection|rejection settling|outbound lint correction'`.
- [ ] 3.2 Add the special cause and literal recipe to `RetryPromptContext`/`getRetryPromptStrategy` in `src/acp/agent-factory.ts`. In `src/core/session-orchestrator.ts`, apply Design 3 to the two `processMessageInternal` loops, their call sites immediately before `sendRetryPrompt`, and success/failure receipts. Keep ordinary/email prompts and permission enrichment unchanged. Extend `tests/acp/agent-factory.test.ts` and the real Skill API/orchestrator harness in `tests/integration/omp-skill-handoff/handoff.integration.test.ts` with a real lint runner and a checker that rejects a synthetic draft marker. Cover both spawn shapes with one same-session correction and one text dispatch, then test no retry for intentional reaction-only, corrected inline, file delivery including partial success, prior or in-flight dispatch, and fenced synthetic `end_turn`. In per-spawn, overlap two sessions on one channel: a sibling reaction cannot arm recovery or count as delivery for the rejecting session, and a sibling text receipt cannot suppress that session's own eligible recovery. Exercise both spawn shapes' failure paths when the corrective prompt throws after an ambiguous adapter attempt, asserting a real reaction receipt and no fallback. Cover the ordinary retry ending with a new rejection and only its reaction: no extra prompt, unsuccessful result, actual reaction and no fallback. Count prompts and adapter calls with fixture ledgers; check that quotas and anchors are unchanged by rejection, and that prompt literals exclude request-supplied filenames, checker text and draft bytes. Run `bun test tests/acp/agent-factory.test.ts -t 'getRetryPromptStrategy'` and `bun test tests/integration/omp-skill-handoff/handoff.integration.test.ts -t 'outbound lint recovery|reaction-only|reply.+reaction'`. Keep crash-replay and email-specific regression behavior unchanged.

## 4. Reaction Help and Guidance (1h, independent of 1–3)

- [ ] 4.1 Implement the early `--help` branch in `skills/react-message/scripts/react-message.ts`. In `tests/skills/scripts.test.ts`, use the existing child-process and loopback API ledgers with session identity and pointer variables absent. Assert successful help, usage flags and zero HTTP calls; keep the operational missing-session and pointer regressions. Run `bun test tests/skills/scripts.test.ts tests/skills/skill-args.test.ts -t 'react-message|reaction CLI'`.
- [ ] 4.2 Edit the non-email response and final side-effect instructions of `prompts/system_reply.md` and `skills/react-message/SKILL.md` only as described under Prompt Guidance Review. If a renderer test currently pins the replaced instruction sentence, assert the supported `react-message` reference in that branch with email absence instead of pinning the new sentence. Run `bun test tests/core/prompt-staging-literals.test.ts tests/core/email-tool-guidance.test.ts -t 'prompt skills root - (normal message|reply recipe)|prompt - (email|non-email) reply'`. Review the Discord and email renderings as specified in the design and record the review outcome in the implementation handoff.
