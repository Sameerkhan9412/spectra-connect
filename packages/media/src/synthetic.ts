/**
 * Synthetic media for tests only (6e close-out). Generates tiny clips with the FFmpeg binary from
 * the `ffmpeg-static` dev dependency: a 1-second test pattern and a sine tone, never real content.
 * Not exported from the package index, so production code cannot load it.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type SyntheticKind = 'mp4' | '3gp' | 'ogg' | 'm4a' | 'mp3' | 'webm' | 'wav';

const ARGS: Record<SyntheticKind, string[]> = {
  mp4: [
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=160x120:rate=10:duration=1',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
  ],
  '3gp': [
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=176x144:rate=10:duration=1',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:v',
    'h263',
    '-c:a',
    'aac',
    '-ar',
    '8000',
    '-ac',
    '1',
    '-shortest',
    '-f',
    '3gp',
  ],
  ogg: ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', '-f', 'ogg'],
  m4a: ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', '-f', 'ipod'],
  mp3: ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libmp3lame', '-f', 'mp3'],
  // Accepted by Cloudinary but NOT by WhatsApp: used to prove the two format lists are separate.
  webm: [
    '-f',
    'lavfi',
    '-i',
    'testsrc=size=160x120:rate=10:duration=1',
    '-c:v',
    'libvpx',
    '-f',
    'webm',
  ],
  wav: ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'pcm_s16le', '-f', 'wav'],
};

export function ffmpegPath(): string {
  const require = createRequire(import.meta.url);
  const p = require('ffmpeg-static') as string | null;
  if (!p) throw new Error('ffmpeg-static has no binary for this platform');
  return p;
}

/** A generated clip as bytes. Throws when FFmpeg cannot produce it. */
export function syntheticClip(kind: SyntheticKind): Buffer {
  const dir = mkdtempSync(join(tmpdir(), 'spectra-synth-'));
  const out = join(dir, `clip.${kind}`);
  try {
    const r = spawnSync(ffmpegPath(), ['-y', '-loglevel', 'error', ...ARGS[kind], out], {
      encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(`ffmpeg failed for ${kind}: ${r.stderr.slice(0, 200)}`);
    return readFileSync(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
