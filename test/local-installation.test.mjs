import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const moduleUrl = new URL('../plugin/src/local-installation.mjs', import.meta.url).href;

test('local installation loads SurfCore paths from the data directory and honors env overrides', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'surfcore-installation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, '.env'), [
    '',
    '  # SURFCORE_ASR_ROOT=ignored',
    'SURFCORE_VOICE_ROOT = "local voice"',
    "SURFCORE_FFMPEG='local ffmpeg'",
    'SURFCORE_QQ_MUSIC_EXE=local-music.exe',
    'SURFCORE_QQ_MUSIC_CONVERTER=local=converter.exe',
    'SURFCORE_BROKEN',
    'SURFCORE_BAD-KEY=ignored',
    'TEST_NON_SURFCORE_KEY=ignored',
  ].join('\r\n'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^SURFCORE_|^TEST_NON_SURFCORE_KEY$/i.test(name)));
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import * as paths from ${JSON.stringify(moduleUrl)};
    const asr = paths.asrRoot();
    process.env.SURFCORE_VOICE_ROOT = 'new voice';
    console.log(JSON.stringify({ voice: paths.voiceRoot, updatedVoice: paths.getVoiceRoot(),
      asr, updatedAsr: paths.asrRoot(), ffmpeg: paths.ffmpegBinary(), snow: paths.snowLumaDirectory(),
      music: paths.qqMusicExecutable(), converter: paths.qqMusicConverter(),
      ignored: ['SURFCORE_BROKEN', 'SURFCORE_BAD-KEY', 'TEST_NON_SURFCORE_KEY'].every((key) => !(key in process.env)),
    }));
  `], { cwd: directory, env: { ...env, SURFCORE_DATA_DIR: directory, SURFCORE_FFMPEG: 'override' } });
  assert.deepEqual(JSON.parse(stdout), {
    voice: join(directory, 'local voice'), updatedVoice: join(directory, 'new voice'),
    asr: join(directory, 'local voice', 'whisper'), updatedAsr: join(directory, 'new voice', 'whisper'),
    ffmpeg: 'override', snow: join(directory, 'SnowLuma'), music: 'local-music.exe',
    converter: 'local=converter.exe', ignored: true,
  });
});
