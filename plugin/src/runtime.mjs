import { runCli } from './cli.mjs';
import { serveMcp } from './mcp.mjs';
import { openSurfcorePanel, panelPipeFor } from './panel-launcher.mjs';
import { runPanelWorker } from './panel-worker.mjs';

export async function startRuntime(mode, args, { bootstrap, scope, updates, mcp, consolePanel, workerPanel, onReady }) {
  const pipe = panelPipeFor(scope);
  const openPanel = () => {
    if (!bootstrap) throw new Error('启动自检期间无法打开浏览器。');
    return openSurfcorePanel({ pipe, worker: bootstrap, workerArgs: ['panel-worker'] });
  };
  switch (mode) {
    case 'mcp': return serveMcp({ ...mcp, openPanel, onReady });
    case 'cli': return runCli(args, { ...consolePanel, openPanel, updates, onReady });
    case 'panel-worker': return runPanelWorker({ pipe, updates, ...workerPanel, onReady });
    default: throw new Error('运行时入口无效。');
  }
}
