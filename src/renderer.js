let players = [];
let notifications = [];
let activeTab = 'dashboard';
let themeOptions = [];
let draggingPlayerId = null;
let draggingContext = null;
const runtimeById = new Map();

document.addEventListener('DOMContentLoaded', async () => {
  bindEvents();
  bindIpc();
  await bootstrap();
});

function bindEvents() {
  document.getElementById('btn-save-api-key').addEventListener('click', saveApiKey);
  document.getElementById('btn-open-riot-dev').addEventListener('click', () => {
    window.riotTracker.openRiotDevPortal();
  });
  document.getElementById('btn-save-refresh-rate').addEventListener('click', saveRefreshRate);
  document.getElementById('btn-save-theme').addEventListener('click', saveTheme);
  document.getElementById('btn-save-menu-bar-mode').addEventListener('click', saveMenuBarMode);
  document.getElementById('btn-save-ntfy').addEventListener('click', saveNtfy);
  document.getElementById('btn-test-ntfy').addEventListener('click', sendTestNtfy);
  document.getElementById('btn-add-player').addEventListener('click', addPlayer);
  document.getElementById('btn-refresh-all').addEventListener('click', refreshAll);

  document.getElementById('btn-clear-notifications').addEventListener('click', () => {
    notifications = [];
    renderNotifications();
  });

  ['input-player-name', 'input-game-name', 'input-tag-line'].forEach((id) => {
    document.getElementById(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter') addPlayer();
    });
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = String(btn.dataset.tab || '').trim();
      if (!target) return;
      setActiveTab(target);
    });
  });

  ['dashboard-live-list', 'dashboard-idle-list', 'manage-players-list'].forEach((listId) => {
    const root = document.getElementById(listId);
    if (!root) return;
    root.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;

      const action = btn.dataset.action;
      const playerId = Number(btn.dataset.id);

      if (action === 'remove') {
        if (!confirm('Remove this player from tracking?')) return;
        await window.riotTracker.removePlayer(playerId);
        await reloadPlayers();
        showToast('Player removed', 'ok');
        return;
      }

      if (action === 'refresh') {
        btn.disabled = true;
        try {
          const res = await window.riotTracker.manualRefresh(playerId);
          if (!res?.success) showToast(res?.error || 'Refresh failed', 'err');
        } finally {
          btn.disabled = false;
        }
        return;
      }

      if (action === 'opgg') {
        const url = String(btn.dataset.url || '').trim();
        if (!url) {
          showToast('OP.GG link is unavailable for this player', 'err');
          return;
        }
        const res = await window.riotTracker.openOpgg(url);
        if (!res?.success) showToast(res?.error || 'Failed to open OP.GG', 'err');
        return;
      }

      if (action === 'spectate') {
        const rt = runtimeById.get(playerId) || {};
        const encKey = rt.spectatorEncryptionKey;
        const gameId = rt.currentGameId;
        const platformId = String(rt.spectatorPlatformId || rt.platform || '').toUpperCase();
        if (!encKey || !gameId || !platformId) {
          showToast('Spectator data unavailable — try refreshing', 'err');
          return;
        }
        const cmd = buildSpectateCommand({ encKey, gameId, platformId });
        navigator.clipboard.writeText(cmd).then(() => {
          showToast('Spectate command copied! Paste in Terminal to watch.', 'ok');
        }).catch(() => {
          showToast('Failed to copy to clipboard', 'err');
        });
        return;
      }

    });
  });

  enableDashboardReorder('dashboard-live-list', 'dashboard-live');
  enableDashboardReorder('dashboard-idle-list', 'dashboard-idle');
}

function setActiveTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.tab === tab);
  });
  document.querySelectorAll('.tab-page').forEach((page) => {
    page.classList.toggle('is-active', page.id === `tab-${tab}`);
  });
}

function enableDashboardReorder(listId, context) {
  const root = document.getElementById(listId);
  if (!root) return;
  root.dataset.reorderContext = context;

  root.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.player-item[draggable="true"]');
    if (!card) return;
    const playerId = Number(card.dataset.playerId);
    if (!Number.isFinite(playerId)) return;
    draggingPlayerId = playerId;
    draggingContext = context;
    card.classList.add('dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(playerId));
    }
  });

  root.addEventListener('dragend', () => {
    draggingPlayerId = null;
    draggingContext = null;
    clearDragStyles(root);
  });

  root.addEventListener('dragover', (e) => {
    if (!draggingPlayerId || draggingContext !== context) return;
    e.preventDefault();
    const target = e.target.closest('.player-item[data-player-id]');
    clearDragStyles(root);
    if (target && !target.classList.contains('dragging')) {
      target.classList.add('drag-over');
    }
  });

  root.addEventListener('dragleave', (e) => {
    const relTarget = e.relatedTarget;
    if (relTarget && root.contains(relTarget)) return;
    clearDragStyles(root);
  });

  root.addEventListener('drop', async (e) => {
    if (!draggingPlayerId || draggingContext !== context) return;
    e.preventDefault();
    const target = e.target.closest('.player-item[data-player-id]');
    if (!target) {
      clearDragStyles(root);
      return;
    }
    const targetId = Number(target.dataset.playerId);
    if (!Number.isFinite(targetId)) {
      clearDragStyles(root);
      return;
    }
    const rect = target.getBoundingClientRect();
    const placeAfter = e.clientY > rect.top + (rect.height / 2);
    await applyDashboardReorder(context, draggingPlayerId, targetId, placeAfter);
    draggingPlayerId = null;
    draggingContext = null;
    clearDragStyles(root);
  });
}

function clearDragStyles(root) {
  if (!root) return;
  root.querySelectorAll('.player-item.dragging').forEach((el) => el.classList.remove('dragging'));
  root.querySelectorAll('.player-item.drag-over').forEach((el) => el.classList.remove('drag-over'));
}

async function applyDashboardReorder(context, sourceId, targetId, placeAfter = false) {
  if (!Number.isFinite(sourceId) || !Number.isFinite(targetId) || sourceId === targetId) return;

  const orderedIds = getOrderedPlayers()
    .map((player) => Number(player.id))
    .filter(Number.isFinite);
  const statusById = new Map(orderedIds.map((id) => [id, (runtimeById.get(id) || {}).status || 'idle']));
  const inGame = (id) => statusById.get(id) === 'in-game';
  const subset = context === 'dashboard-live'
    ? orderedIds.filter((id) => inGame(id))
    : orderedIds.filter((id) => !inGame(id));

  if (!subset.includes(sourceId) || !subset.includes(targetId)) return;

  const nextSubset = subset.filter((id) => id !== sourceId);
  const targetIndex = nextSubset.indexOf(targetId);
  const insertIndex = placeAfter ? targetIndex + 1 : targetIndex;
  nextSubset.splice(insertIndex, 0, sourceId);

  const subsetSet = new Set(subset);
  let idx = 0;
  const nextOrder = orderedIds.map((id) => (subsetSet.has(id) ? nextSubset[idx++] : id));
  if (nextOrder.length === 0) return;

  const orderMap = new Map(nextOrder.map((id, index) => [id, index]));
  players = players.map((player) => ({
    ...player,
    order: orderMap.get(Number(player.id)) ?? player.order,
  }));
  renderPlayers();

  const res = await window.riotTracker.setPlayerOrder(nextOrder);
  if (!res?.success) {
    showToast(res?.error || 'Failed to save player order', 'err');
    await reloadPlayers();
  }
}

function bindIpc() {
  window.riotTracker.onStatusUpdate(({ playerId, status, extra, timestamp }) => {
    const idx = players.findIndex((p) => Number(p.id) === Number(playerId));
    if (idx !== -1) {
      if (extra?.displayName) players[idx].displayName = extra.displayName;
      if (extra?.alias !== undefined) players[idx].alias = String(extra.alias || '').trim();
      if (extra?.gameName) players[idx].gameName = extra.gameName;
      if (extra?.tagLine) players[idx].tagLine = extra.tagLine;
      if (extra?.platform) players[idx].platform = extra.platform;
      if (extra?.summonerName) players[idx].summonerName = extra.summonerName;
    }

    const prev = runtimeById.get(playerId) || {};
    const next = {
      ...prev,
      ...extra,
      status,
      inGame: status === 'in-game',
      lastChecked: extra?.lastChecked || timestamp || prev.lastChecked || null,
    };
    runtimeById.set(playerId, next);
    renderPlayers();
  });

  window.riotTracker.onNotification((payload) => {
    notifications.unshift(payload);
    if (notifications.length > 150) notifications = notifications.slice(0, 150);
    renderNotifications();

    if (payload?.type === 'game-started') {
      showToast(`${payload?.data?.displayName || 'Player'} started game`, 'ok');
    } else if (payload?.type === 'game-ended') {
      const suffix = payload?.data?.streamerMode ? ' (STREAMER MODE)' : '';
      showToast(`${payload?.data?.displayName || 'Player'} game ended${suffix}`, 'warn');
    }
  });
}

async function bootstrap() {
  await loadThemeOptions();
  await loadConfig();
  await loadPlatforms();
  await reloadPlayers();
  renderNotifications();
  setActiveTab(activeTab);
}

async function loadConfig() {
  const cfg = await window.riotTracker.getConfig();
  document.getElementById('api-key-input').value = cfg.riotApiKey || '';
  document.getElementById('refresh-rate-input').value = String(cfg.refreshRate || 60);
  const theme = String(cfg.theme || 'navy');
  const menuBarMode = String(cfg.menuBarMode || 'always');
  const select = document.getElementById('theme-select');
  const menuBarModeSelect = document.getElementById('menu-bar-mode-select');
  if (select) select.value = theme;
  if (menuBarModeSelect) menuBarModeSelect.value = menuBarMode;
  applyTheme(theme);
  document.getElementById('ntfy-topic-input').value = cfg.ntfyTopic || '';
  document.getElementById('ntfy-enabled-checkbox').checked = Boolean(cfg.ntfyEnabled);
}

async function loadThemeOptions() {
  const select = document.getElementById('theme-select');
  if (!select) return;
  try {
    const options = await window.riotTracker.getThemeOptions();
    themeOptions = Array.isArray(options) ? options : [];
  } catch {
    themeOptions = [];
  }

  if (themeOptions.length === 0) {
    themeOptions = [{ id: 'navy', label: 'Navy (Default)' }];
  }

  select.innerHTML = themeOptions
    .map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.label)}</option>`)
    .join('');
}

async function loadPlatforms() {
  const platforms = await window.riotTracker.getPlatforms();
  const select = document.getElementById('input-platform');
  select.innerHTML = platforms
    .map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p.toUpperCase())}</option>`)
    .join('');
  select.value = 'kr';
}

async function reloadPlayers() {
  const list = await window.riotTracker.getPlayers();
  players = list.map((item) => {
    const { runtime, ...base } = item;
    runtimeById.set(base.id, normalizeRuntime(runtime));
    return base;
  });
  renderPlayers();
}

function normalizeRuntime(runtime) {
  const r = runtime || {};
  return {
    ...r,
    status: r.inGame ? 'in-game' : (r.error ? 'error' : 'idle'),
    inGame: Boolean(r.inGame),
    rankInfo: r.rankInfo || null,
    coTrackedPlayers: Array.isArray(r.coTrackedPlayers) ? r.coTrackedPlayers : [],
    spectatorEncryptionKey: r.spectatorEncryptionKey || null,
    spectatorPlatformId: r.spectatorPlatformId || null,
  };
}

async function saveApiKey() {
  const input = document.getElementById('api-key-input');
  const key = input.value.trim();
  const btn = document.getElementById('btn-save-api-key');

  btn.disabled = true;
  try {
    const res = await window.riotTracker.setRiotApiKey(key);
    if (res?.success) {
      showToast('API key saved', 'ok');
      await reloadPlayers();
    } else {
      showToast(res?.error || 'Failed to save API key', 'err');
    }
  } finally {
    btn.disabled = false;
  }
}

async function saveRefreshRate() {
  const input = document.getElementById('refresh-rate-input');
  const value = Number(input.value);
  const btn = document.getElementById('btn-save-refresh-rate');

  btn.disabled = true;
  try {
    const res = await window.riotTracker.setRefreshRate(value);
    if (res?.success) {
      input.value = String(res.rate);
      showToast(`Refresh interval set to ${res.rate}s`, 'ok');
    } else {
      showToast(res?.error || 'Failed to save refresh rate', 'err');
    }
  } finally {
    btn.disabled = false;
  }
}

async function saveTheme() {
  const select = document.getElementById('theme-select');
  const btn = document.getElementById('btn-save-theme');
  const nextTheme = String(select?.value || 'navy').trim().toLowerCase();
  btn.disabled = true;
  try {
    const res = await window.riotTracker.setTheme(nextTheme);
    if (!res?.success) {
      showToast(res?.error || 'Failed to save theme', 'err');
      return;
    }
    applyTheme(res.theme || nextTheme);
    showToast('Theme saved', 'ok');
  } finally {
    btn.disabled = false;
  }
}

async function saveNtfy() {
  const topic = document.getElementById('ntfy-topic-input').value.trim();
  const enabled = document.getElementById('ntfy-enabled-checkbox').checked;
  const btn = document.getElementById('btn-save-ntfy');
  btn.disabled = true;
  try {
    const res = await window.riotTracker.setNtfyConfig({ topic, enabled });
    if (res?.success) {
      // Reflect the sanitized topic back into the input so user sees exactly what was stored
      document.getElementById('ntfy-topic-input').value = res.ntfyTopic || '';
      showToast(`저장됨 (topic: ${res.ntfyTopic || '(없음)'})`, 'ok');
    } else {
      showToast('저장 실패', 'err');
    }
  } finally {
    btn.disabled = false;
  }
}

async function sendTestNtfy() {
  const input = document.getElementById('ntfy-topic-input');
  const currentTopic = input.value.trim();
  const btn = document.getElementById('btn-test-ntfy');
  btn.disabled = true;
  try {
    // Pass the live input value directly — no need to Save first
    const res = await window.riotTracker.sendTestNtfy(currentTopic);
    if (res?.success) {
      showToast(`테스트 알림 전송 완료! (topic: ${res.topic}) 핸드폰을 확인하세요.`, 'ok');
    } else {
      showToast(res?.error || '테스트 알림 전송 실패', 'err');
    }
  } finally {
    btn.disabled = false;
  }
}

async function saveMenuBarMode() {
  const select = document.getElementById('menu-bar-mode-select');
  const btn = document.getElementById('btn-save-menu-bar-mode');
  const nextMode = String(select?.value || 'always').trim().toLowerCase();
  btn.disabled = true;
  try {
    const res = await window.riotTracker.setMenuBarMode(nextMode);
    if (!res?.success) {
      showToast(res?.error || 'Failed to save menu bar mode', 'err');
      return;
    }
    if (select) select.value = String(res.menuBarMode || nextMode);
    showToast('Menu bar mode saved', 'ok');
  } finally {
    btn.disabled = false;
  }
}

async function addPlayer() {
  const errorEl = document.getElementById('add-player-error');
  const btn = document.getElementById('btn-add-player');

  const playerName = document.getElementById('input-player-name').value.trim();
  const gameName = document.getElementById('input-game-name').value.trim();
  const tagLine = document.getElementById('input-tag-line').value.trim();
  const platform = document.getElementById('input-platform').value;

  errorEl.textContent = '';
  if (!playerName || !gameName || !tagLine) {
    errorEl.textContent = 'playerName/gameId/tagLine 입력이 필요합니다.';
    return;
  }

  btn.disabled = true;
  try {
    const res = await window.riotTracker.addPlayer({
      playerName,
      gameName,
      tagLine,
      platform,
    });
    if (!res?.success) {
      errorEl.textContent = res?.error || 'Failed to add player';
      return;
    }

    document.getElementById('input-player-name').value = '';
    document.getElementById('input-game-name').value = '';
    document.getElementById('input-tag-line').value = '';
    await reloadPlayers();
    showToast(`${res.player.alias || res.player.displayName} added`, 'ok');
  } finally {
    btn.disabled = false;
  }
}

async function refreshAll() {
  const btn = document.getElementById('btn-refresh-all');
  btn.disabled = true;
  try {
    const res = await window.riotTracker.refreshAll();
    if (!res?.success) {
      showToast(res?.error || 'Refresh failed', 'err');
    } else {
      showToast('Manual refresh completed', 'ok');
    }
  } finally {
    btn.disabled = false;
  }
}

function renderPlayers() {
  const dashboardLiveRoot = document.getElementById('dashboard-live-list');
  const dashboardIdleRoot = document.getElementById('dashboard-idle-list');
  const manageRoot = document.getElementById('manage-players-list');
  const liveCountEl = document.getElementById('live-players-count');
  const idleCountEl = document.getElementById('idle-players-count');
  const manageCountEl = document.getElementById('manage-players-count');

  const totalPlayers = players.length;
  manageCountEl.textContent = String(totalPlayers);

  if (totalPlayers === 0) {
    liveCountEl.textContent = '0';
    idleCountEl.textContent = '0';
    dashboardLiveRoot.innerHTML = '<div class="empty">No tracked players are in game.</div>';
    dashboardIdleRoot.innerHTML = '<div class="empty">No tracked players are idle.</div>';
    manageRoot.innerHTML = '<div class="empty">No players tracked yet.</div>';
    return;
  }

  const sorted = getOrderedPlayers();

  const livePlayers = sorted.filter((player) => (runtimeById.get(player.id) || {}).status === 'in-game');
  const idlePlayers = sorted.filter((player) => (runtimeById.get(player.id) || {}).status !== 'in-game');
  liveCountEl.textContent = String(livePlayers.length);
  idleCountEl.textContent = String(idlePlayers.length);
  dashboardLiveRoot.innerHTML = livePlayers.length
    ? livePlayers.map((player) => renderPlayerCard(player, { context: 'dashboard-live' })).join('')
    : '<div class="empty">No tracked players are in game.</div>';

  dashboardIdleRoot.innerHTML = idlePlayers.length
    ? idlePlayers.map((player) => renderPlayerCard(player, { context: 'dashboard-idle' })).join('')
    : '<div class="empty">No tracked players are idle.</div>';

  manageRoot.innerHTML = sorted
    .map((player) => renderPlayerCard(player, { context: 'manage' }))
    .join('');
}

function renderPlayerCard(player, { context = 'dashboard' } = {}) {
  const runtime = runtimeById.get(player.id) || {};
  const status = runtime.status || 'idle';
  const isInGame = status === 'in-game';
  const statusClass = isInGame ? 'status-in-game' : status === 'error' ? 'status-error' : 'status-idle';
  const statusText = isInGame ? 'IN GAME' : status === 'error' ? 'ERROR' : 'IDLE';
  const reorderEnabled = context === 'dashboard-live' || context === 'dashboard-idle';
  const itemClass = `player-item${isInGame ? ' player-live' : ''}${reorderEnabled ? ' player-draggable' : ''}`;
  const showRemove = context === 'manage';
  const opggUrl = buildOpggUrl(player);
  const alias = String(player.alias || '').trim();
  const displayLabel = alias || String(player.displayName || '').trim() || 'Unknown Player';
  const rankLabel = formatRankLabel(runtime.rankInfo);
  const checkedText = runtime.lastChecked ? formatTime(runtime.lastChecked) : '';

  const hasSpectateData = isInGame && runtime.spectatorEncryptionKey && runtime.currentGameId;
  const chips = [];

  if (isInGame) {
    chips.push(`<span class="chip">Champion: ${escapeHtml(runtime.champion || 'Unknown')}</span>`);
    chips.push(`<span class="chip">Started: ${escapeHtml(formatTime(runtime.gameStartedAt))}</span>`);
    if (Array.isArray(runtime.coTrackedPlayers) && runtime.coTrackedPlayers.length) {
      chips.push(`<span class="chip">With tracked: ${escapeHtml(runtime.coTrackedPlayers.join(', '))}</span>`);
    }
  } else {
    const recent = runtime.latestMatch || runtime.lastResult || null;
    if (recent) {
      const result = recent.result || (recent.win ? 'WIN' : 'LOSS');
      const resultClass = result === 'WIN'
        ? 'chip-result-win'
        : result === 'LOSS'
          ? 'chip-result-loss'
          : '';
      chips.push(`<span class="chip">Recent Champ: ${escapeHtml(recent.champion || 'Unknown')}</span>`);
      chips.push(`<span class="chip ${resultClass}">Result: ${escapeHtml(result)}</span>`);
      chips.push(`<span class="chip">KDA: ${escapeHtml(recent.kda || '-')}</span>`);
      chips.push(`<span class="chip">KP: ${escapeHtml(formatPercent(recent.killParticipationPct))}</span>`);
      chips.push(`<span class="chip">Lane: ${escapeHtml(formatLaneLabel(recent.line || recent.position || 'UNKNOWN'))}</span>`);
      chips.push(`<span class="chip">Length: ${escapeHtml(formatDuration(recent.durationSec))}</span>`);
      chips.push(`<span class="chip">Ended: ${escapeHtml(formatTime(recent.endedAt))}</span>`);
    }
  }

  if (runtime.error) chips.push(`<span class="chip">Error: ${escapeHtml(runtime.error)}</span>`);

  const removeAction = showRemove
    ? `<button class="btn btn-sm btn-danger" data-action="remove" data-id="${player.id}">Remove</button>`
    : '';
  const dragAttrs = reorderEnabled
    ? `draggable="true" data-reorder-context="${escapeHtml(context)}"`
    : 'draggable="false"';

  return `
    <div class="${itemClass}" data-player-id="${player.id}" ${dragAttrs}>
      <div class="player-head">
        <div>
          <div class="player-name">${escapeHtml(displayLabel)}</div>
          <div class="player-meta">
            summoner: ${escapeHtml(player.summonerName || 'N/A')} · Rank: ${escapeHtml(rankLabel)}
          </div>
        </div>
        <span class="status-pill ${statusClass}">${statusText}</span>
      </div>
      <div class="info-row">${chips.join('')}</div>
      <div class="player-actions">
        <button class="btn btn-sm" data-action="refresh" data-id="${player.id}">Refresh</button>
        <button class="btn btn-sm btn-ghost" data-action="opgg" data-id="${player.id}" data-url="${escapeHtml(opggUrl || '')}">OP.GG</button>
        ${hasSpectateData ? `<button class="btn btn-sm btn-ghost" data-action="spectate" data-id="${player.id}">Spectate (Mac)</button>` : ''}
        ${removeAction}
      </div>
      ${checkedText ? `<div class="checked-at">Checked: ${escapeHtml(checkedText)}</div>` : ''}
    </div>
  `;
}

function renderNotifications() {
  const root = document.getElementById('notifications-list');
  if (notifications.length === 0) {
    root.innerHTML = '<div class="empty">No notifications yet.</div>';
    return;
  }

  root.innerHTML = notifications
    .slice(0, 80)
    .map((n) => {
      const ts = formatTime(n.timestamp);
      if (n.type === 'game-started') {
        const co = Array.isArray(n.data?.coTrackedPlayers) ? n.data.coTrackedPlayers : [];
        return `
          <div class="notification-item">
            <strong>🔴 ${escapeHtml(n.data.displayName)} IN GAME</strong>
            <div>Champion: ${escapeHtml(n.data.champion || 'Unknown')}</div>
            <div>Started: ${escapeHtml(formatTime(n.data.gameStartedAt || n.timestamp))}</div>
            ${co.length ? `<div>With tracked: ${escapeHtml(co.join(', '))}</div>` : ''}
            <div class="ts">${escapeHtml(ts)}</div>
          </div>
        `;
      }

      if (n.type === 'game-ended') {
        const m = n.data.match || {};
        const result = m.result || (m.win ? 'WIN' : 'LOSS');
        if (n.data?.streamerMode) {
          return `
            <div class="notification-item">
              <strong>${escapeHtml(n.data.displayName)} Game Ended (STREAMER MODE)</strong>
              <div>End Result: ${escapeHtml(result)}</div>
              <div class="ts">${escapeHtml(ts)}</div>
            </div>
          `;
        }
        return `
          <div class="notification-item">
            <strong>${escapeHtml(n.data.displayName)} Game Ended</strong>
            <div>${escapeHtml(m.champion || 'Unknown')} · ${escapeHtml(formatLaneLabel(m.line || m.position || 'UNKNOWN'))}</div>
            <div>End Result: ${escapeHtml(result)}</div>
            <div>KDA: ${escapeHtml(m.kda || 'N/A')}</div>
            <div>Ended: ${escapeHtml(formatTime(m.endedAt || n.timestamp))}</div>
            <div class="ts">${escapeHtml(ts)}</div>
          </div>
        `;
      }

      return `
        <div class="notification-item">
          <strong>${escapeHtml(n.type || 'notification')}</strong>
          <div class="ts">${escapeHtml(ts)}</div>
        </div>
      `;
    })
    .join('');
}

function showToast(message, type = 'ok') {
  const root = document.getElementById('toast-root');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 2600);
}

function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString();
}

function formatDuration(sec) {
  const total = Number(sec || 0);
  if (!Number.isFinite(total) || total <= 0) return '-';
  const minutes = Math.floor(total / 60);
  const seconds = Math.floor(total % 60);
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

function formatPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '-';
  return `${num.toFixed(1)}%`;
}

function formatRankLabel(rankInfo) {
  const info = rankInfo || {};
  const tier = String(info.tier || '').trim().toUpperCase();
  if (!tier || tier === 'UNRANKED') return 'UNRANKED';
  const division = String(info.division || '').trim().toUpperCase();
  const lp = Number(info.lp || 0);
  return `${tier}${division ? ` ${division}` : ''} ${lp} LP`;
}

function formatLaneLabel(value) {
  const lane = String(value || '').trim().toUpperCase();
  if (!lane) return 'UNKNOWN';
  if (lane === 'UTILITY') return 'SUPPORT';
  return lane;
}

function getOrderedPlayers() {
  return [...players].sort((a, b) => {
    const ao = Number.isFinite(Number(a.order)) ? Number(a.order) : Number.MAX_SAFE_INTEGER;
    const bo = Number.isFinite(Number(b.order)) ? Number(b.order) : Number.MAX_SAFE_INTEGER;
    if (ao !== bo) return ao - bo;
    return String(a.displayName || '').localeCompare(String(b.displayName || ''));
  });
}

function buildOpggUrl(player) {
  const platform = String(player?.platform || '').trim().toLowerCase();
  const gameName = String(player?.gameName || '').trim();
  const tagLine = String(player?.tagLine || '').trim().replace(/^#/, '');
  if (!platform || !gameName || !tagLine) return '';
  return `https://www.op.gg/summoners/${encodeURIComponent(platform)}/${encodeURIComponent(gameName)}-${encodeURIComponent(tagLine)}`;
}

// Riot's own spectator server (spectator.<platform>.lol.pvp.net:8080) no longer serves a
// game client launched from Terminal, so spectate goes through OP.GG's spectator relay.
// Only the KR host is confirmed; the other subdomains assume OP.GG's region names.
const OPGG_SPECTATOR_REGION = {
  kr: 'kr',
  jp1: 'jp',
  na1: 'na',
  euw1: 'euw',
  eun1: 'eune',
  oc1: 'oce',
  br1: 'br',
  la1: 'lan',
  la2: 'las',
  tr1: 'tr',
  ru: 'ru',
  me1: 'me',
  sg2: 'sg',
  tw2: 'tw',
  vn2: 'vn',
  th2: 'th',
  ph2: 'ph',
};

function buildSpectateCommand({ encKey, gameId, platformId }) {
  const platform = String(platformId).toLowerCase();
  const region = OPGG_SPECTATOR_REGION[platform] || platform;
  const spectatorHost = `${region}.spectator.proxy.op.gg:80`;
  const launch = 'riot_launched=true ./LeagueofLegends.app/Contents/MacOS/LeagueofLegends';
  const args = [
    `"spectator ${spectatorHost} ${encKey} ${gameId} ${platformId}"`,
    '"-UseRads"',
    '"-GameBaseDir=.."',
    `"-SpectatorKey=${encKey}"`,
    `"-TargetPuuid=opgg-live-${gameId}"`,
  ].join(' ');
  return `if test -d /Applications/League\\ of\\ Legends.app/Contents/LoL/Game/ ; then cd /Applications/League\\ of\\ Legends.app/Contents/LoL/Game/ && chmod +x ./LeagueofLegends.app/Contents/MacOS/LeagueofLegends ; else cd /Applications/League\\ of\\ Legends.app/Contents/LoL/RADS/solutions/lol_game_client_sln/releases/ && cd $(ls -1vr -d */ | head -1) && cd deploy && chmod +x ./LeagueofLegends.app/Contents/MacOS/LeagueofLegends ; fi && ${launch} ${args}`;
}

function applyTheme(themeId) {
  const theme = String(themeId || 'navy').trim().toLowerCase();
  document.body.dataset.theme = theme;
}

function escapeHtml(input) {
  return String(input || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
