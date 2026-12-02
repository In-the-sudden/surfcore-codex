import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

const directory = mkdtempSync(join(tmpdir(), 'surfcore-test-installation-'));
process.env.SURFCORE_DATA_DIR = directory;
after(() => rm(directory, { recursive: true, force: true }));
