import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { dataDirectory } from './role-storage.mjs';

function loadLocalEnvironment() {
  let contents;
  try {
    contents = readFileSync(join(dataDirectory, '.env'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const line of contents.split(/\r?\n/)) {
    const match = /^(SURFCORE_[A-Z0-9_]+)\s*=\s*(.*)$/.exec(line.trim());
    if (!match) continue;
    const [, key, value] = match;
    if (!process.env[key]) process.env[key] = value.replace(/^(['"])(.*)\1$/, '$2');
  }
}

loadLocalEnvironment();

export function getVoiceRoot() {
  return resolve(process.env.SURFCORE_VOICE_ROOT || join(dataDirectory, 'voice'));
}

export const voiceRoot = getVoiceRoot();

export function snowLumaDirectory() {
  return resolve(process.env.SURFCORE_SNOWLUMA_DIR || join(dataDirectory, 'SnowLuma'));
}

export function ffmpegBinary() {
  return process.env.SURFCORE_FFMPEG || 'ffmpeg';
}

export function qqMusicExecutable() {
  return process.env.SURFCORE_QQ_MUSIC_EXE || '';
}

export function qqMusicConverter() {
  return process.env.SURFCORE_QQ_MUSIC_CONVERTER || '';
}

export function asrRoot() {
  return resolve(process.env.SURFCORE_ASR_ROOT || join(getVoiceRoot(), 'whisper'));
}
