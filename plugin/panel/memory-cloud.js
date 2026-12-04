'use strict';
(() => {
  const $ = (id) => document.getElementById(id);

  const KIND_META = {
    fact: { label: '事实', color: '#8f6be8', glow: 'rgba(143, 107, 232, 0.42)' },
    preference: { label: '偏好', color: '#2bb99a', glow: 'rgba(43, 185, 154, 0.42)' },
    event: { label: '事件', color: '#6b7de8', glow: 'rgba(107, 125, 232, 0.40)' },
    plan: { label: '计划', color: '#e6a23c', glow: 'rgba(230, 162, 60, 0.42)' },
    relation: { label: '关系', color: '#e26a96', glow: 'rgba(226, 106, 150, 0.42)' },
    none: { label: '记录', color: '#9c92b8', glow: 'rgba(156, 146, 184, 0.30)' },
  };

  const EXTRACT_LABEL = {
    manual: '手动 / 手记',
    card: '模型卡片',
    scanned: '已扫描无新事件',
    pending: '待提炼',
  };

  const reduceMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');

  const state = {
    active: false,
    mode: '3d',
    layout: 'cluster',
    range: 'all',
    kindFilter: '',
    showArchived: false,
    raw: null,
    nodes: [],
    edges: [],
    clusters: [],
    highlightedIds: new Set(),
    recallScope: '',
    selectedId: null,
    hoverId: null,
    yaw: 0.45,
    pitch: -0.22,
    zoom: 1,
    vx: 0,
    vy: 0,
    dragging: false,
    moved: false,
    lastX: 0,
    lastY: 0,
    pointerX: 0,
    pointerY: 0,
    rafId: 0,
    lastFrame: 0,
    lastInteract: 0,
    projected: [],
    loading: false,
  };

  function bridge() {
    return window.surfcorePanel || null;
  }

  function hashNum(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) / 4294967296;
  }

  function isDark() {
    return document.documentElement.dataset.mode === 'dark';
  }

  function themePalette() {
    if (isDark()) {
      return {
        bgTop: '#161321',
        bgBot: '#0d0c13',
        grid: 'rgba(195, 166, 246, 0.08)',
        text: '#ece9f8',
        muted: '#9b96b0',
        edgeSource: 'rgba(195, 166, 246, 0.32)',
        edgeLineage: 'rgba(72, 207, 173, 0.42)',
        edgeTag: 'rgba(155, 148, 194, 0.16)',
        edgeActive: 'rgba(246, 204, 102, 0.85)',
        pinHalo: '#fbbf24',
        tipBg: 'rgba(24, 22, 32, 0.94)',
        tipBorder: 'rgba(195, 166, 246, 0.45)',
      };
    }
    return {
      bgTop: '#f6f3fc',
      bgBot: '#eae4f5',
      grid: 'rgba(133, 97, 189, 0.09)',
      text: '#231f2e',
      muted: '#6e6880',
      edgeSource: 'rgba(133, 97, 189, 0.28)',
      edgeLineage: 'rgba(24, 138, 91, 0.34)',
      edgeTag: 'rgba(133, 97, 189, 0.14)',
      edgeActive: 'rgba(218, 132, 16, 0.90)',
      pinHalo: '#e59900',
      tipBg: 'rgba(254, 253, 255, 0.96)',
      tipBorder: 'rgba(133, 97, 189, 0.40)',
    };
  }

  function computePositions() {
    const filtered = state.nodes;
    if (!filtered.length) return;

    if (state.layout === 'ring') {
      const scopes = [...new Set(filtered.map((n) => n.scope))].sort();
      const byScope = new Map(scopes.map((s) => [s, []]));
      for (const n of filtered) byScope.get(n.scope).push(n);
      scopes.forEach((sc, si) => {
        const list = byScope.get(sc).sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));
        const r = 95 + si * 48;
        const yBand = scopes.length === 1 ? 0 : (si / (scopes.length - 1) - 0.5) * 140;
        list.forEach((node, idx) => {
          const angle = (idx / Math.max(1, list.length)) * Math.PI * 2 + si * 0.45;
          node.tx = Math.cos(angle) * r;
          node.tz = Math.sin(angle) * r;
          node.ty = yBand + (hashNum(node.id) - 0.5) * 26;
        });
      });
    } else if (state.layout === 'orbit') {
      const sorted = [...filtered].sort((a, b) => (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0));
      sorted.forEach((node, idx) => {
        const frac = sorted.length === 1 ? 0.5 : idx / (sorted.length - 1);
        const angle = idx * 0.68;
        const r = 70 + (1 - (node.warmth ?? 50) / 100) * 135;
        node.tx = Math.cos(angle) * r;
        node.tz = Math.sin(angle) * r;
        node.ty = (frac - 0.5) * 240;
      });
    } else {
      const clusterKeys = [...new Set(filtered.map((n) => n.clusterKey || 'default'))];
      const anchors = new Map();
      const totalC = clusterKeys.length;
      const golden = Math.PI * (3 - Math.sqrt(5));
      clusterKeys.forEach((key, i) => {
        if (totalC === 1) {
          anchors.set(key, { x: 0, y: 0, z: 0 });
          return;
        }
        const y = 1 - (i / (totalC - 1)) * 2;
        const radius = Math.sqrt(Math.max(0, 1 - y * y));
        const theta = golden * i;
        const spread = totalC <= 4 ? 125 : 155;
        anchors.set(key, { x: Math.cos(theta) * radius * spread, y: y * spread * 0.72, z: Math.sin(theta) * radius * spread });
      });
      const counts = new Map();
      for (const node of filtered) {
        const key = node.clusterKey || 'default';
        const i = counts.get(key) || 0;
        counts.set(key, i + 1);
        const anchor = anchors.get(key);
        const h1 = hashNum(node.id + ':a') * Math.PI * 2;
        const h2 = (hashNum(node.id + ':b') - 0.5) * Math.PI;
        const localR = (26 + (i % 7) * 9) * (1.25 - (node.warmth ?? 50) / 220);
        node.tx = anchor.x + Math.cos(h1) * Math.cos(h2) * localR;
        node.ty = anchor.y + Math.sin(h2) * localR;
        node.tz = anchor.z + Math.sin(h1) * Math.cos(h2) * localR;
      }
    }

    for (const node of filtered) {
      if (typeof node.x !== 'number') {
        node.x = node.tx;
        node.y = node.ty;
        node.z = node.tz;
      }
    }
  }

  function applyFilters() {
    if (!state.raw) {
      state.nodes = [];
      state.edges = [];
      state.clusters = [];
      return;
    }
    const nodes = (state.raw.nodes || []).filter((n) => {
      if (!state.showArchived && n.archived) return false;
      if (state.kindFilter && n.kind !== state.kindFilter) return false;
      return true;
    }).map((n) => {
      const prev = state.nodes.find((old) => old.id === n.id);
      return prev ? { ...n, x: prev.x, y: prev.y, z: prev.z } : { ...n };
    });
    const visibleIds = new Set(nodes.map((n) => n.id));
    state.nodes = nodes;
    state.edges = (state.raw.edges || []).filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target));
    state.clusters = state.raw.clusters || [];
    if (state.selectedId && !visibleIds.has(state.selectedId)) {
      state.selectedId = null;
      renderDrawer();
    }
    computePositions();
    renderStats();
    wakeLoop();
  }

  function renderStats() {
    const statsEl = $('cloud-stats');
    if (!statsEl || !state.raw) return;
    const stats = state.raw.stats || {};
    const recalled = state.highlightedIds.size;
    const parts = [
      '星点 ' + state.nodes.length + ' / 总 ' + (stats.total || 0),
      '连线 ' + state.edges.length,
      '固定 ' + (stats.pinned || 0),
      '归档 ' + (stats.archived || 0),
    ];
    if (recalled) parts.push('本次模拟召回命中 ' + recalled + ' 条');
    statsEl.textContent = parts.join(' · ');
  }

  function nodeLabel(node) {
    return node.title || node.event || node.who || '记忆';
  }

  function projectPoint(x, y, z, cx, cy, cosY, sinY, cosP, sinP, fov) {
    const x1 = x * cosY - z * sinY;
    const z1 = x * sinY + z * cosY;
    const y2 = y * cosP - z1 * sinP;
    const z2 = y * sinP + z1 * cosP;
    const depth = fov + z2 / Math.max(0.45, state.zoom);
    if (depth <= 40) return null;
    const scale = (fov * state.zoom) / depth;
    return { sx: cx + x1 * scale, sy: cy + y2 * scale, scale, z: z2 };
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function renderFrame(now) {
    const canvas = $('memory-cloud-canvas');
    if (!canvas) return false;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    const ctx = canvas.getContext('2d');
    ctx.save();
    ctx.scale(dpr, dpr);

    const width = rect.width;
    const height = rect.height;
    const pal = themePalette();

    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, pal.bgTop);
    grad.addColorStop(1, pal.bgBot);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, width, height);

    const cx = width / 2;
    const cy = height / 2;

    // Subtle cosmic rings
    ctx.strokeStyle = pal.grid;
    ctx.lineWidth = 1;
    for (const r of [90, 165, 240]) {
      ctx.beginPath();
      ctx.ellipse(cx, cy, r * state.zoom, r * 0.42 * state.zoom, 0, 0, Math.PI * 2);
      ctx.stroke();
    }

    let animating = false;
    for (const node of state.nodes) {
      const dx = (node.tx || 0) - node.x;
      const dy = (node.ty || 0) - node.y;
      const dz = (node.tz || 0) - node.z;
      if (Math.abs(dx) > 0.2 || Math.abs(dy) > 0.2 || Math.abs(dz) > 0.2) {
        node.x += dx * 0.16;
        node.y += dy * 0.16;
        node.z += dz * 0.16;
        animating = true;
      } else {
        node.x = node.tx || 0;
        node.y = node.ty || 0;
        node.z = node.tz || 0;
      }
    }

    const cosY = Math.cos(state.yaw), sinY = Math.sin(state.yaw);
    const cosP = Math.cos(state.pitch), sinP = Math.sin(state.pitch);
    const fov = 440;

    const projMap = new Map();
    const list = [];
    for (const node of state.nodes) {
      const p = projectPoint(node.x, node.y, node.z, cx, cy, cosY, sinY, cosP, sinP, fov);
      if (!p) continue;
      const radius = Math.max(3.4, (4.2 + (node.importance || 1) * 1.45 + (node.warmth || 0) / 36) * Math.min(1.45, Math.max(0.55, p.scale)));
      const item = { node, ...p, r: radius };
      projMap.set(node.id, item);
      list.push(item);
    }
    list.sort((a, b) => b.z - a.z);
    state.projected = list;

    const focusId = state.hoverId || state.selectedId;
    const focusNeighbors = new Set();
    if (focusId) {
      focusNeighbors.add(focusId);
      for (const e of state.edges) {
        if (e.source === focusId) focusNeighbors.add(e.target);
        else if (e.target === focusId) focusNeighbors.add(e.source);
      }
    }

    // Draw edges
    for (const edge of state.edges) {
      const a = projMap.get(edge.source), b = projMap.get(edge.target);
      if (!a || !b) continue;
      const isFocus = focusId && (edge.source === focusId || edge.target === focusId);
      const isRecall = state.highlightedIds.has(edge.source) && state.highlightedIds.has(edge.target);
      ctx.save();
      ctx.beginPath();
      if (edge.type === 'lineage') ctx.setLineDash([5, 4]);
      else if (edge.type === 'tag') ctx.setLineDash([2, 4]);
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
      if (isRecall) {
        ctx.strokeStyle = pal.edgeActive;
        ctx.lineWidth = 2.1;
      } else if (isFocus) {
        ctx.strokeStyle = edge.type === 'lineage' ? pal.edgeLineage : pal.edgeActive;
        ctx.lineWidth = 1.9;
      } else {
        ctx.strokeStyle = edge.type === 'source' ? pal.edgeSource : edge.type === 'lineage' ? pal.edgeLineage : pal.edgeTag;
        ctx.lineWidth = edge.type === 'tag' ? 0.8 : 1.15;
      }
      ctx.stroke();
      ctx.restore();
    }

    // Draw nodes
    for (const item of list) {
      const { node, sx, sy, r } = item;
      const meta = KIND_META[node.kind] || KIND_META.none;
      const isSelected = node.id === state.selectedId;
      const isHovered = node.id === state.hoverId;
      const isRecalled = state.highlightedIds.has(node.id);
      const dimmed = (focusId && !focusNeighbors.has(node.id) && !isRecalled) || (state.highlightedIds.size > 0 && !isRecalled && !focusNeighbors.has(node.id));
      const baseAlpha = node.archived ? 0.34 : 0.42 + (node.warmth ?? 50) / 172;
      const alpha = dimmed ? baseAlpha * 0.28 : Math.min(1, baseAlpha);

      ctx.save();
      ctx.globalAlpha = alpha;

      if (isSelected || isHovered || isRecalled || node.pinned || (node.warmth ?? 0) >= 85) {
        ctx.beginPath();
        ctx.arc(sx, sy, r * (isSelected || isRecalled ? 2.1 : 1.65), 0, Math.PI * 2);
        ctx.fillStyle = isRecalled ? 'rgba(251, 191, 36, 0.36)' : meta.glow;
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fillStyle = meta.color;
      ctx.fill();

      if (node.pinned || isSelected || isRecalled) {
        ctx.lineWidth = isSelected ? 2.4 : 1.5;
        ctx.strokeStyle = isRecalled || node.pinned ? pal.pinHalo : pal.text;
        ctx.stroke();
      } else if (node.archived) {
        ctx.setLineDash([2, 2]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = pal.muted;
        ctx.stroke();
      }
      ctx.restore();

      if (isSelected || isHovered || isRecalled || (item.z < -40 && (node.pinned || (node.importance || 1) >= 3) && !dimmed)) {
        ctx.save();
        ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';
        ctx.fillStyle = dimmed ? pal.muted : pal.text;
        ctx.textAlign = 'center';
        ctx.fillText(nodeLabel(node).slice(0, 14), sx, sy - r - 6);
        ctx.restore();
      }
    }

    if (!state.nodes.length) {
      ctx.fillStyle = pal.muted;
      ctx.font = '13px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(state.loading ? '正在汇聚记忆星图…' : '当前筛选条件下暂无记忆星点', cx, cy);
    }

    // Hover tooltip inside canvas (zero inline style needed)
    if (state.hoverId) {
      const hovered = list.find((item) => item.node.id === state.hoverId);
      if (hovered) {
        const n = hovered.node;
        const line1 = (KIND_META[n.kind]?.label || '记录') + ' · ' + n.scope + ' · 温度 ' + (n.warmth ?? 0) + '%';
        const line2 = nodeLabel(n).slice(0, 28);
        ctx.save();
        ctx.font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';
        const boxW = Math.min(260, Math.max(ctx.measureText(line1).width, ctx.measureText(line2).width) + 22);
        const boxH = 44;
        const bx = Math.min(Math.max(10, hovered.sx + 12), width - boxW - 10);
        const by = Math.min(Math.max(10, hovered.sy - boxH - 10), height - boxH - 10);
        drawRoundedRect(ctx, bx, by, boxW, boxH, 9);
        ctx.fillStyle = pal.tipBg;
        ctx.fill();
        ctx.lineWidth = 1;
        ctx.strokeStyle = pal.tipBorder;
        ctx.stroke();
        ctx.fillStyle = pal.muted;
        ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';
        ctx.fillText(line1, bx + 11, by + 16);
        ctx.fillStyle = pal.text;
        ctx.font = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';
        ctx.fillText(line2, bx + 11, by + 34);
        ctx.restore();
      }
    }

    ctx.restore();
    return animating;
  }

  function loop(now) {
    state.rafId = 0;
    if (!state.active || state.mode !== '3d' || document.hidden) return;
    const dt = state.lastFrame ? Math.min(0.05, (now - state.lastFrame) / 1000) : 0.016;
    state.lastFrame = now;

    let keepGoing = false;
    if (!state.dragging) {
      if (Math.abs(state.vx) > 0.0005 || Math.abs(state.vy) > 0.0005) {
        state.yaw += state.vx;
        state.pitch = Math.max(-1.3, Math.min(1.3, state.pitch + state.vy));
        state.vx *= 0.91;
        state.vy *= 0.91;
        keepGoing = true;
      } else if (!reduceMotionQuery.matches && state.nodes.length && now - state.lastInteract < 18_000) {
        state.yaw += dt * 0.14;
        keepGoing = true;
      }
    }

    if (renderFrame(now)) keepGoing = true;
    if (keepGoing) state.rafId = requestAnimationFrame(loop);
  }

  function wakeLoop() {
    state.lastInteract = performance.now();
    if (!state.active || state.mode !== '3d' || document.hidden) return;
    if (!state.rafId) {
      state.lastFrame = 0;
      state.rafId = requestAnimationFrame(loop);
    }
  }

  function hitTest(clientX, clientY) {
    const canvas = $('memory-cloud-canvas');
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const px = clientX - rect.left, py = clientY - rect.top;
    for (let i = state.projected.length - 1; i >= 0; i--) {
      const item = state.projected[i];
      const dx = px - item.sx, dy = py - item.sy;
      if (dx * dx + dy * dy <= Math.max(9, item.r + 4) ** 2) return item.node.id;
    }
    return null;
  }

  function rawMemoryId(node) {
    return node.id.startsWith(node.scope + ':') ? node.id.slice(node.scope.length + 1) : node.id;
  }

  function renderDrawer() {
    const drawer = $('cloud-drawer');
    if (!drawer) return;
    const node = state.nodes.find((n) => n.id === state.selectedId);
    drawer.hidden = !node;
    if (!node) return;

    const kind = KIND_META[node.kind] || KIND_META.none;
    $('cloud-drawer-title').textContent = nodeLabel(node);
    $('cloud-drawer-meta').textContent = [
      node.scope,
      kind.label,
      EXTRACT_LABEL[node.extractionState] || node.extractionState,
      '温度 ' + (node.warmth ?? 0) + '%',
      node.pinned ? '已固定' : node.archived ? '仅存档' : '活跃',
    ].join(' · ');

    const tagsEl = $('cloud-drawer-tags');
    tagsEl.replaceChildren();
    for (const tag of node.tags || []) {
      const span = document.createElement('span');
      span.className = 'tag-chip';
      span.textContent = '#' + tag;
      tagsEl.append(span);
    }

    $('cloud-drawer-who').value = node.who || '';
    $('cloud-drawer-event').value = node.event || '';
    $('cloud-drawer-feeling').value = node.feeling || '';
    $('cloud-drawer-kind').value = node.kind || '';
    $('cloud-drawer-tags-input').value = (node.tags || []).join(', ');
    $('cloud-drawer-importance').value = String(node.importance || 1);

    const pinBtn = $('cloud-drawer-pin');
    pinBtn.textContent = node.pinned ? '取消固定' : '永久固定';
    pinBtn.disabled = node.archived;
    const archBtn = $('cloud-drawer-archive');
    archBtn.textContent = node.archived ? '恢复召回' : '仅存档';
    archBtn.disabled = node.pinned;
  }

  async function refresh() {
    const p = bridge();
    if (!p) return;
    const characterId = p.characterId();
    if (!characterId) return;
    const scope = p.scopeValue() || '';
    const q = $('cloud-search')?.value.trim() || '';
    state.loading = true;
    wakeLoop();
    try {
      const query = new URLSearchParams({ characterId, scope, range: state.range, q });
      const data = await p.api('memory/cloud?' + query);
      state.raw = data;
      state.highlightedIds.clear();
      state.recallScope = '';
      applyFilters();
    } catch (error) {
      p.status('记忆云加载失败：' + error.message, true);
    } finally {
      state.loading = false;
      wakeLoop();
    }
  }

  async function simulateRecall() {
    const p = bridge();
    if (!p) return;
    const scope = p.scopeValue();
    if (!scope || scope === 'shared') {
      p.status('请先在顶部「记录范围」选择一个具体群或私聊，再模拟召回灯光。', true);
      return;
    }
    const result = await p.api('memory/preview?' + new URLSearchParams({ id: p.characterId(), scope }));
    const ids = new Set();
    for (const row of result.recent || []) ids.add(scope + ':' + row.id);
    for (const row of result.shared || []) ids.add('shared:' + row.id);
    for (const item of result.narrative || []) ids.add(item.scope + ':' + item.memoryId);
    for (const c of result.sharedConcepts || []) {
      for (const sid of c.sourceIds || []) ids.add(c.originScope + ':' + sid);
    }
    state.highlightedIds = ids;
    state.recallScope = scope;
    renderStats();
    wakeLoop();
    p.status('已按当前「' + scope + '」实时规则点亮 ' + ids.size + ' 条被召回记忆。');
  }

  function setMode(mode) {
    state.mode = mode === '2d' ? '2d' : '3d';
    const cloudShell = $('memory-cloud-shell');
    const graphBox = $('memory-graph-box');
    if (cloudShell) cloudShell.hidden = state.mode !== '3d';
    if (graphBox) graphBox.hidden = state.mode !== '2d';
    for (const btn of document.querySelectorAll('.cloud-mode-btn')) {
      btn.classList.toggle('is-active', btn.dataset.cloudMode === state.mode);
    }
    if (state.mode === '3d') wakeLoop();
  }

  function initEvents() {
    const canvas = $('memory-cloud-canvas');
    if (!canvas) return;

    for (const btn of document.querySelectorAll('.cloud-mode-btn')) {
      btn.onclick = () => setMode(btn.dataset.cloudMode);
    }
    for (const btn of document.querySelectorAll('.cloud-layout-btn')) {
      btn.onclick = () => {
        state.layout = btn.dataset.layout;
        for (const b of document.querySelectorAll('.cloud-layout-btn')) b.classList.toggle('is-active', b === btn);
        computePositions();
        wakeLoop();
      };
    }
    for (const btn of document.querySelectorAll('.cloud-range-btn')) {
      btn.onclick = () => {
        state.range = btn.dataset.range;
        for (const b of document.querySelectorAll('.cloud-range-btn')) b.classList.toggle('is-active', b === btn);
        void refresh();
      };
    }

    $('cloud-kind')?.addEventListener('change', () => {
      state.kindFilter = $('cloud-kind').value;
      applyFilters();
    });
    $('cloud-show-archived')?.addEventListener('change', () => {
      state.showArchived = $('cloud-show-archived').checked;
      applyFilters();
    });
    let searchTimer;
    $('cloud-search')?.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => void refresh(), 260);
    });
    $('cloud-reset')?.addEventListener('click', () => {
      state.yaw = 0.45; state.pitch = -0.22; state.zoom = 1; state.vx = 0; state.vy = 0;
      state.highlightedIds.clear();
      renderStats();
      wakeLoop();
    });
    $('cloud-fullscreen')?.addEventListener('click', () => {
      const shell = $('memory-cloud-shell');
      if (!shell) return;
      if (document.fullscreenElement === shell) {
        void document.exitFullscreen();
      } else if (shell.requestFullscreen) {
        void shell.requestFullscreen().catch(() => shell.classList.toggle('is-fullscreen'));
      } else {
        shell.classList.toggle('is-fullscreen');
      }
      setTimeout(wakeLoop, 120);
    });
    $('cloud-recall-btn')?.addEventListener('click', () => {
      const p = bridge();
      if (p) p.action($('cloud-recall-btn'), simulateRecall);
    });
    $('cloud-drawer-close')?.addEventListener('click', () => {
      state.selectedId = null;
      renderDrawer();
      wakeLoop();
    });

    const mutateNode = async (btn, work) => {
      const p = bridge();
      const node = state.nodes.find((n) => n.id === state.selectedId);
      if (!p || !node) return;
      await p.action(btn, async () => {
        await work(p, node, rawMemoryId(node));
        await Promise.all([refresh(), p.refreshMemories()]);
      });
    };

    $('cloud-drawer-boost')?.addEventListener('click', () => mutateNode($('cloud-drawer-boost'), (p, node, memoryId) =>
      p.api('memory/weight', 'POST', { characterId: p.characterId(), scope: node.scope, memoryId, action: 'boost' })));
    $('cloud-drawer-pin')?.addEventListener('click', () => mutateNode($('cloud-drawer-pin'), (p, node, memoryId) =>
      p.api('memory/weight', 'POST', { characterId: p.characterId(), scope: node.scope, memoryId, action: 'pin', enabled: !node.pinned })));
    $('cloud-drawer-archive')?.addEventListener('click', () => mutateNode($('cloud-drawer-archive'), (p, node, memoryId) =>
      p.api('memory/archive', 'POST', { characterId: p.characterId(), scope: node.scope, memoryId, archived: !node.archived })));

    $('cloud-card-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      const saveBtn = $('cloud-drawer-save');
      void mutateNode(saveBtn, (p, node, memoryId) => {
        const tags = $('cloud-drawer-tags-input').value.split(/[,，、\s]+/).map((t) => t.trim()).filter(Boolean);
        return p.api('memory/card', 'POST', {
          characterId: p.characterId(),
          scope: node.scope,
          memoryId,
          card: {
            who: $('cloud-drawer-who').value,
            event: $('cloud-drawer-event').value,
            feeling: $('cloud-drawer-feeling').value,
            kind: $('cloud-drawer-kind').value || undefined,
            tags,
            importance: Number($('cloud-drawer-importance').value),
          },
        });
      });
    });

    canvas.addEventListener('pointerdown', (e) => {
      state.dragging = true;
      state.moved = false;
      state.lastX = e.clientX;
      state.lastY = e.clientY;
      state.vx = 0;
      state.vy = 0;
      canvas.setPointerCapture?.(e.pointerId);
      wakeLoop();
    });
    canvas.addEventListener('pointermove', (e) => {
      state.pointerX = e.clientX;
      state.pointerY = e.clientY;
      if (state.dragging) {
        const dx = e.clientX - state.lastX;
        const dy = e.clientY - state.lastY;
        if (Math.abs(dx) + Math.abs(dy) > 3) state.moved = true;
        state.yaw += dx * 0.008;
        state.pitch = Math.max(-1.3, Math.min(1.3, state.pitch + dy * 0.008));
        state.vx = dx * 0.004;
        state.vy = dy * 0.004;
        state.lastX = e.clientX;
        state.lastY = e.clientY;
        wakeLoop();
      } else {
        const hit = hitTest(e.clientX, e.clientY);
        if (hit !== state.hoverId) {
          state.hoverId = hit;
          canvas.classList.toggle('is-hovering', Boolean(hit));
          wakeLoop();
        }
      }
    });
    canvas.addEventListener('pointerup', (e) => {
      if (!state.dragging) return;
      state.dragging = false;
      if (!state.moved) {
        const hit = hitTest(e.clientX, e.clientY);
        state.selectedId = hit;
        renderDrawer();
      }
      wakeLoop();
    });
    canvas.addEventListener('pointerleave', () => {
      state.dragging = false;
      state.hoverId = null;
      canvas.classList.remove('is-hovering');
      wakeLoop();
    });
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      state.zoom = Math.max(0.45, Math.min(2.6, state.zoom * (e.deltaY > 0 ? 0.92 : 1.09)));
      wakeLoop();
    }, { passive: false });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.active) wakeLoop();
    });
    window.addEventListener('resize', () => {
      if (state.active) wakeLoop();
    });
  }

  initEvents();

  window.SurfCoreCloud = {
    activate() {
      state.active = true;
      setMode(state.mode);
      void refresh();
    },
    deactivate() {
      state.active = false;
      if (state.rafId) {
        cancelAnimationFrame(state.rafId);
        state.rafId = 0;
      }
    },
    refresh() {
      if (state.active) return refresh();
    },
  };
})();
