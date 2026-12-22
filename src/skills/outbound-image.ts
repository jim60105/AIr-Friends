// src/skills/outbound-image.ts
//
// Lossless WebP conversion for images sent to Discord and Misskey.
//
// The encoder parameters and the metadata copy rules mirror
// https://github.com/jim60105/sd-image-format-converter
// (`format-converter.sh` and `copy-info.sh`), so Stable Diffusion generation
// data survives the conversion and stays readable by stable-diffusion-webui
// and Civitai.
//
// Conversion is best effort: whatever goes wrong, the original file is sent.

import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { createLogger } from "@utils/logger.ts";
import { makeTempDir } from "../utils/fs-compat.ts";
import type { SendFilePayload } from "../types/platform.ts";

const logger = createLogger("OutboundImage");

/**
 * Shared deadline for one batch. The skill script gives up after 30 s, and the
 * platform upload still has to fit in what is left.
 */
const BATCH_DEADLINE_MS = 15_000;
const MAX_CONCURRENCY = 4;
const MAX_TOOL_OUTPUT_BYTES = 1024 * 1024;

/**
 * Lossless WebP is usually larger than a JPEG or AVIF source. Growth past
 * Discord's 10 MiB default upload limit would turn a deliverable file into a
 * rejected one, so such a result is discarded.
 */
const MAX_GROWN_BYTES = 10 * 1024 * 1024;

const CONVERTIBLE_EXTENSION = /\.(?:png|jpe?g|avif)$/i;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type SourceFormat = "png" | "jpeg" | "avif";

/** Runs one external tool in `cwd`; rejects on a missing tool, failure or timeout. */
export type ImageToolRunner = (
  command: "magick" | "exiftool",
  args: string[],
  options: { cwd: string; timeoutMs: number },
) => Promise<void>;

export interface OutboundImageOptions {
  /** Per-file size limit for a converted file; 0 disables it. */
  maxFileBytes: number;
  /** Size limit for the whole batch after conversion; 0 disables it. */
  maxTotalBytes: number;
  /** Test seams. */
  deadlineMs?: number;
  run?: ImageToolRunner;
}

export const runImageTool: ImageToolRunner = (command, args, { cwd, timeoutMs }) => {
  const pending = Promise.withResolvers<void>();
  execFile(command, args, {
    cwd,
    // No bot secrets, and no per-user ImageMagick configuration: HOME is
    // writable by the agent, and a delegates.xml there could run commands.
    env: { PATH: process.env["PATH"] ?? "", HOME: cwd, TMPDIR: cwd, LANG: "C.UTF-8" },
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: MAX_TOOL_OUTPUT_BYTES,
  }, (error) => error === null ? pending.resolve() : pending.reject(error));
  return pending.promise;
};

/** True for an APNG: its `acTL` chunk always precedes the first `IDAT`. */
function isAnimatedPng(bytes: Buffer): boolean {
  let offset = PNG_SIGNATURE.length;
  while (offset + 8 <= bytes.length) {
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
    offset += 12 + bytes.readUInt32BE(offset);
  }
  return false;
}

/**
 * Detect a convertible still image from its bytes. The decoder is chosen from
 * this result, never from the agent-supplied file name. Animated images are
 * left alone because the conversion would keep only one frame.
 */
function detectFormat(content: Uint8Array): SourceFormat | null {
  const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return isAnimatedPng(bytes) ? null : "png";
  if (bytes.length > 3 && bytes.readUIntBE(0, 3) === 0xffd8ff) return "jpeg";
  if (bytes.toString("latin1", 4, 12) === "ftypavif") return "avif";
  return null;
}

async function convertToWebp(
  content: Uint8Array,
  format: SourceFormat,
  deadlineAt: number,
  run: ImageToolRunner,
): Promise<Uint8Array> {
  const cwd = await makeTempDir({ prefix: "outbound-image-" });
  try {
    const source = join(cwd, `source.${format}`);
    const target = join(cwd, "target.webp");
    await fsp.writeFile(source, content, { flag: "wx", mode: 0o600 });

    const runBeforeDeadline = (command: "magick" | "exiftool", args: string[]) => {
      const timeoutMs = Math.floor(deadlineAt - performance.now());
      // `execFile` reads a timeout of 0 as "no timeout".
      if (timeoutMs <= 0) throw new Error("Image conversion deadline exceeded");
      return run(command, args, { cwd, timeoutMs });
    };

    await runBeforeDeadline("magick", [
      "-quality",
      "100",
      "-define",
      "webp:lossless=true",
      `${format}:${source}`,
      `webp:${target}`,
    ]);
    // An empty `-config` (which must come first) stops ExifTool from executing
    // a user configuration file. A source without generation data exits 0.
    await runBeforeDeadline("exiftool", [
      "-config",
      "",
      "-b",
      "-tagsFromFile",
      source,
      format === "png" ? "-PNG:Parameters>UserComment" : "-UserComment>UserComment",
      "-overwrite_original",
      target,
    ]);

    const converted = await fsp.readFile(target);
    if (converted.length === 0) throw new Error("Image conversion produced an empty file");
    return converted;
  } finally {
    await fsp.rm(cwd, { recursive: true, force: true });
  }
}

/**
 * Convert the PNG, JPEG and AVIF files of a batch to lossless WebP, keeping
 * their order. Every other file, and every image that cannot be converted
 * within the limits, is returned unchanged.
 */
export async function convertOutboundImages(
  files: readonly SendFilePayload[],
  options: OutboundImageOptions,
): Promise<SendFilePayload[]> {
  const run = options.run ?? runImageTool;
  const deadlineAt = performance.now() + (options.deadlineMs ?? BATCH_DEADLINE_MS);
  const converted = new Map<number, Uint8Array>();

  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < files.length) {
      const index = next++;
      const file = files[index];
      if (!CONVERTIBLE_EXTENSION.test(file.fileName)) continue;
      const format = detectFormat(file.content);
      if (format === null) continue;
      try {
        converted.set(index, await convertToWebp(file.content, format, deadlineAt, run));
      } catch (error) {
        logger.warn("Image conversion failed, sending the original {fileName}", {
          fileName: file.fileName,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        });
      }
    }
  };
  const workers = Math.min(MAX_CONCURRENCY, availableParallelism(), files.length);
  await Promise.all(Array.from({ length: workers }, worker));

  const maxFileBytes = options.maxFileBytes > 0
    ? Math.min(options.maxFileBytes, MAX_GROWN_BYTES)
    : MAX_GROWN_BYTES;
  const maxTotalBytes = options.maxTotalBytes > 0 ? options.maxTotalBytes : Infinity;
  let totalBytes = files.reduce((sum, file) => sum + file.content.length, 0);

  // Take the results that shrink first, so the room they free is available to
  // the ones that grow whatever their position in the batch.
  const accepted = new Set<number>();
  for (const grows of [false, true]) {
    for (const [index, file] of files.entries()) {
      const content = converted.get(index);
      if (content === undefined) continue;
      const growth = content.length - file.content.length;
      if (growth > 0 !== grows) continue;
      if (grows && (content.length > maxFileBytes || totalBytes + growth > maxTotalBytes)) {
        logger.info("Converted image exceeds a size limit, sending the original {fileName}", {
          fileName: file.fileName,
          originalBytes: file.content.length,
          convertedBytes: content.length,
        });
        continue;
      }
      totalBytes += growth;
      accepted.add(index);
    }
  }

  return files.map((file, index) => {
    const content = converted.get(index);
    if (content === undefined || !accepted.has(index)) return file;
    return { content, fileName: file.fileName.replace(CONVERTIBLE_EXTENSION, ".webp") };
  });
}
