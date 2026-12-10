'use strict';

(() => {
  const { api, status } = window.surfcorePanel;
  const $ = (id) => document.getElementById(id);
  const section = document.querySelector('[data-view="system"]');
  const tab = document.querySelector('[data-subpanel="system:updates"]');
  let view, action = false, revision = 0;

  function render(next) {
    view = next;
    $('update-installed').textContent = view.installed;
    $('update-available').textContent = view.available || (view.checked ? '暂无新版本' : '—');
    $('update-auto').checked = view.auto;
    $('update-auto').disabled = !view.managed || action;
    $('update-check').disabled = !view.managed || action || view.busy;
    $('update-stage').disabled = !view.managed || action || view.busy || !view.available ||
      (view.pending?.source === 'manual' && view.pending.version === view.available);
    const pendingLabel = view.pending?.source === 'auto' ? '自动' : '手动';
    $('update-state').textContent = view.reason || [
      view.busy && '正在检查或下载更新…',
      view.pending && (pendingLabel + '暂存 ' + view.pending.version + '，等待下次启动。'),
      view.error,
    ].filter(Boolean).join(' ');
    const rollbackReason = { interrupted: '启动被中断', unhealthy: '启动失败', verification: '校验失败' };
    $('update-rollback').textContent = view.rollback
      ? view.rollback.version + ' ' + rollbackReason[view.rollback.reason] + '，已恢复此前版本。'
      : '';
  }

  async function refresh() {
    if (section.hidden || tab.hidden || action) return;
    const request = ++revision;
    try {
      const next = await api('update');
      if (request === revision) render(next);
    } catch (error) {
      if (request === revision) $('update-state').textContent = error.message;
    }
  }

  async function change(path, data) {
    if (!view?.managed || action) return;
    revision++;
    action = true;
    render(view);
    try {
      view = await api('update/' + path, 'POST', data);
    } catch (error) {
      status(error.message, true);
      view = await api('update').catch(() => view);
    } finally {
      action = false;
      render(view);
    }
  }

  $('update-auto').onchange = (event) => change('auto', { enabled: event.target.checked });
  $('update-check').onclick = () => change('check', {});
  $('update-stage').onclick = () => change('stage', { version: view?.available });
  const observer = new MutationObserver(refresh);
  for (const element of [section, tab]) observer.observe(element, { attributeFilter: ['hidden'] });
  setInterval(refresh, 5_000);
  void refresh();
})();
