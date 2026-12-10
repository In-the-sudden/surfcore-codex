import { servePanelLauncher } from './panel-launcher.mjs';
import { isEntryPoint } from './entrypoint.mjs';

export async function runPanelWorker({ pipe, updates, openBrowser, panelOptions, onReady } = {}) {
  try {
    return await servePanelLauncher(pipe, openBrowser, { updates, panelOptions, onReady });
  } catch (error) {
    if (onReady) throw error;
    // Concurrent requests can start workers before the first one claims the pipe.
    if (error.code !== 'EADDRINUSE') process.exitCode = 1;
  }
}

if (isEntryPoint(import.meta)) await runPanelWorker();
