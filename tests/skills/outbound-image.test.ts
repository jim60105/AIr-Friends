// tests/skills/outbound-image.test.ts

import { assert, assertEquals, assertFalse } from "@std/assert";
import { test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { join } from "node:path";
import {
  convertOutboundImages,
  type ImageToolRunner,
  type OutboundImageOptions,
  runImageTool,
} from "@skills/outbound-image.ts";
import { makeTempDir } from "../../src/utils/fs-compat.ts";

const MIB = 1024 * 1024;

const pngChunk = (type: string, length = 0): Buffer => {
  const chunk = Buffer.alloc(12 + length);
  chunk.writeUInt32BE(length, 0);
  chunk.write(type, 4, "latin1");
  return chunk;
};
const pngOf = (...chunks: Buffer[]): Buffer =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", 13),
    ...chunks,
  ]);
const PNG = pngOf(pngChunk("IDAT", 100));
const APNG = pngOf(pngChunk("acTL", 8), pngChunk("IDAT", 100));
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100)]);
const AVIF = Buffer.concat([Buffer.from("\0\0\0\x20ftypavif", "latin1"), Buffer.alloc(100)]);

interface Call {
  command: string;
  args: string[];
  cwd: string;
}

/** Stands in for both tools; `magick` writes `output` bytes to its target. */
const fakeRunner =
  (calls: Call[], output: (source: Buffer) => Uint8Array): ImageToolRunner =>
  async (command, args, { cwd }) => {
    calls.push({ command, args, cwd });
    if (command !== "magick") return;
    const source = await fsp.readFile(args[4].slice(args[4].indexOf(":") + 1));
    await fsp.writeFile(args[5].slice("webp:".length), output(source));
  };

const convert = (
  files: Array<{ content: Uint8Array; fileName: string }>,
  options: Partial<OutboundImageOptions>,
) => convertOutboundImages(files, { maxFileBytes: 25 * MIB, maxTotalBytes: 50 * MIB, ...options });

test("convertOutboundImages - uses the sd-image-format-converter parameters per source format", async () => {
  const calls: Call[] = [];
  const result = await convert([
    { content: PNG, fileName: "SPOILER_a.b.PNG" },
    { content: JPEG, fileName: "photo.jpeg" },
    { content: AVIF, fileName: "art.avif" },
  ], { run: fakeRunner(calls, () => new Uint8Array([1])) });

  assertEquals(result.map((f) => f.fileName), ["SPOILER_a.b.webp", "photo.webp", "art.webp"]);
  assertEquals(result.map((f) => [...f.content]), [[1], [1], [1]]);

  for (
    const [format, copy] of [
      ["png", "-PNG:Parameters>UserComment"],
      ["jpeg", "-UserComment>UserComment"],
      ["avif", "-UserComment>UserComment"],
    ]
  ) {
    const own = calls.filter((c) => c.args.some((a) => a.endsWith(`source.${format}`)));
    assertEquals(own.map((c) => c.command), ["magick", "exiftool"]);
    const { cwd } = own[0];
    assertEquals(own[0].args, [
      "-quality",
      "100",
      "-define",
      "webp:lossless=true",
      `${format}:${cwd}/source.${format}`,
      `webp:${cwd}/target.webp`,
    ]);
    assertEquals(own[1].args, [
      "-config",
      "",
      "-b",
      "-tagsFromFile",
      `${cwd}/source.${format}`,
      copy,
      "-overwrite_original",
      `${cwd}/target.webp`,
    ]);
    assertFalse(fs.existsSync(cwd), "the scratch directory is removed");
  }
});

test("convertOutboundImages - leaves animated, already-WebP, mislabelled and non-image files alone", async () => {
  const calls: Call[] = [];
  const files = [
    { content: APNG, fileName: "animated.png" },
    { content: Buffer.from("RIFF\0\0\0\0WEBPVP8L", "latin1"), fileName: "a.webp" },
    { content: Buffer.from("GIF89a"), fileName: "a.gif" },
    { content: Buffer.from("<svg/>"), fileName: "fake.png" },
    { content: PNG, fileName: "data.bin" },
    { content: new Uint8Array(), fileName: "empty.jpg" },
  ];
  const result = await convert(files, { run: fakeRunner(calls, () => new Uint8Array([1])) });
  assertEquals(result, files);
  assertEquals(calls, []);
});

test("convertOutboundImages - sends the original when either tool fails", async () => {
  for (const failing of ["magick", "exiftool"]) {
    const calls: Call[] = [];
    const fake = fakeRunner(calls, () => new Uint8Array([1]));
    const files = [{ content: PNG, fileName: "a.png" }];
    const result = await convert(files, {
      run: async (command, args, options) => {
        await fake(command, args, options);
        if (command === failing) throw new Error("tool failed");
      },
    });
    assertEquals(result, files);
    assertFalse(fs.existsSync(calls[0].cwd));
  }
});

test("convertOutboundImages - one failure does not affect the rest of the batch", async () => {
  const fake = fakeRunner([], () => new Uint8Array([1]));
  const result = await convert([
    { content: JPEG, fileName: "bad.jpg" },
    { content: PNG, fileName: "good.png" },
  ], {
    run: (command, args, options) =>
      args.some((a) => a.includes("source.jpeg"))
        ? Promise.reject(new Error("broken"))
        : fake(command, args, options),
  });
  assertEquals(result.map((f) => f.fileName), ["bad.jpg", "good.webp"]);
});

test("convertOutboundImages - starts no tool once the deadline has passed", async () => {
  const calls: Call[] = [];
  const files = [{ content: PNG, fileName: "a.png" }];
  const result = await convert(files, {
    deadlineMs: 0,
    run: fakeRunner(calls, () => new Uint8Array([1])),
  });
  assertEquals(result, files);
  assertEquals(calls, []);
});

test("convertOutboundImages - accepts growth only within the size limits", async () => {
  const files = [{ content: JPEG, fileName: "a.jpg" }];
  const name = async (size: number, options: Partial<OutboundImageOptions> = {}) =>
    (await convert(files, { run: fakeRunner([], () => new Uint8Array(size)), ...options }))[0]
      .fileName;

  assertEquals(await name(5000), "a.webp");
  assertEquals(await name(5000, { maxFileBytes: 4999 }), "a.jpg");
  assertEquals(await name(5000, { maxTotalBytes: 4999 }), "a.jpg");
  assertEquals(await name(5000, { maxFileBytes: 0, maxTotalBytes: 0 }), "a.webp");
  assertEquals(await name(10 * MIB + 1, { maxFileBytes: 0, maxTotalBytes: 0 }), "a.jpg");
});

test("convertOutboundImages - room freed by a shrinking image is usable by an earlier one", async () => {
  const result = await convert([
    { content: JPEG, fileName: "grows.jpg" },
    { content: Buffer.concat([PNG, Buffer.alloc(1000)]), fileName: "shrinks.png" },
  ], {
    maxTotalBytes: 1300,
    run: fakeRunner([], (source) => new Uint8Array(source.length > 1000 ? 10 : 1200)),
  });
  assertEquals(result.map((f) => f.fileName), ["grows.webp", "shrinks.webp"]);
});

test("runImageTool - withholds the bot environment and kills a tool at its timeout", async () => {
  const dir = await makeTempDir();
  const originalPath = process.env["PATH"];
  try {
    const script = join(dir, "magick");
    fs.writeFileSync(script, '#!/bin/sh\nenv > "$1"\n[ "$2" = hang ] && exec sleep 30\nexit 0\n');
    fs.chmodSync(script, 0o755);
    process.env["PATH"] = `${dir}:${originalPath}`;
    process.env["OUTBOUND_IMAGE_TEST_SECRET"] = "leak";

    const out = join(dir, "env.txt");
    await runImageTool("magick", [out], { cwd: dir, timeoutMs: 5000 });
    const env = fs.readFileSync(out, "utf8");
    assertFalse(env.includes("OUTBOUND_IMAGE_TEST_SECRET"));
    assert(env.includes(`HOME=${dir}\n`));

    const startedAt = performance.now();
    const outcome = await runImageTool("magick", [out, "hang"], { cwd: dir, timeoutMs: 200 })
      .then(() => "resolved", () => "rejected");
    assertEquals(outcome, "rejected");
    assert(performance.now() - startedAt < 5000);
  } finally {
    process.env["PATH"] = originalPath;
    delete process.env["OUTBOUND_IMAGE_TEST_SECRET"];
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

/** The real tools, probed under the same reduced environment production uses. */
const realToolsAvailable = await (async () => {
  const dir = await makeTempDir();
  try {
    await runImageTool("magick", ["-version"], { cwd: dir, timeoutMs: 5000 });
    await runImageTool("exiftool", ["-ver"], { cwd: dir, timeoutMs: 5000 });
    return true;
  } catch {
    return false;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
})();

test.skipIf(!realToolsAvailable)(
  "convertOutboundImages - real tools keep pixels and generation data",
  async () => {
    const dir = await makeTempDir();
    try {
      const parameters = "1girl, (銀髮:1.2), café\nNegative prompt: lowres\nSteps: 20, Seed: 1";
      const promptFile = join(dir, "prompt.txt");
      fs.writeFileSync(promptFile, parameters);
      const magick = (...args: string[]) => execFileSync("magick", args, { cwd: dir });
      const exiftool = (...args: string[]) =>
        execFileSync("exiftool", args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });

      // `plasma:` noise makes a lossy result detectable.
      magick("-size", "64x64", "-seed", "1", "plasma:", "-depth", "8", "a.png");
      magick("a.png", "-quality", "90", "b.jpg");
      magick("a.png", "bare.png");
      exiftool("-overwrite_original", `-PNG:Parameters<=${promptFile}`, "a.png");
      exiftool("-overwrite_original", `-UserComment<=${promptFile}`, "b.jpg");

      const names = ["a.png", "b.jpg", "bare.png"];
      const result = await convert(
        names.map((fileName) => ({ content: fs.readFileSync(join(dir, fileName)), fileName })),
        {},
      );
      assertEquals(result.map((f) => f.fileName), ["a.webp", "b.webp", "bare.webp"]);

      for (const [index, file] of result.entries()) {
        const out = join(dir, `out-${index}.webp`);
        fs.writeFileSync(out, file.content);
        assert(Buffer.from(file.content).includes("VP8L"), "lossless bitstream");
        const pixels = (path: string) => magick(path, "-depth", "8", "rgb:-");
        assert(pixels(names[index]).equals(pixels(out)), `${names[index]} pixels`);
        assertEquals(
          exiftool("-b", "-UserComment", out).toString(),
          names[index] === "bare.png" ? "" : parameters,
        );
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  },
);
