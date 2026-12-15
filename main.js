const {
  app,
  BrowserWindow,
  ipcMain,
  Notification,
  shell,
  Tray,
  Menu,
  nativeImage,
} = require('electron');
const path = require('path');
const Store = require('electron-store');
const axios = require('axios');
const { createRiotApiClient } = require('./src/riot-api');
const { createTracker } = require('./src/tracker');
const { PLATFORMS, normalizePlatform, getRegionalByPlatform } = require('./src/regions');

const store = new Store({ name: 'riot-api-pro-tracker' });
const THEME_OPTIONS = [
  { id: 'navy', label: 'Navy (Default)' },
  { id: 'emerald', label: 'Emerald' },
  { id: 'rose', label: 'Rose' },
  { id: 'amber', label: 'Amber' },
  { id: 'graphite', label: 'Graphite' },
];
const THEME_IDS = new Set(THEME_OPTIONS.map((item) => item.id));
const MENU_BAR_MODES = new Set(['always', 'in-game-only']);

let mainWindow = null;
let statusTray = null;
const liveStatusByPlayerId = new Map();

function normalizeStoredPlayers(players) {
  const base = Array.isArray(players) ? players : [];
  const normalized = base.map((player, index) => {
    const rawOrder = Number(player?.order);
    const order = Number.isFinite(rawOrder) ? rawOrder : index;
    const playerName = String(player?.playerName || '').trim();
    const alias = String(player?.alias || '').trim() || playerName;
    return {
      ...player,
      order,
      playerName,
      alias,
    };
  });

  normalized.sort((a, b) => {
    const ao = Number.isFinite(Number(a.order)) ? Number(a.order) : Number.MAX_SAFE_INTEGER;
    const bo = Number.isFinite(Number(b.order)) ? Number(b.order) : Number.MAX_SAFE_INTEGER;
    if (ao !== bo) return ao - bo;
    return Number(a.id || 0) - Number(b.id || 0);
  });

  return normalized.map((player, index) => ({
    ...player,
    order: index,
  }));
}

function getStoredPlayers() {
  const raw = store.get('players', []);
  return normalizeStoredPlayers(raw);
}

function setStoredPlayers(players) {
  store.set('players', normalizeStoredPlayers(players));
}

function patchStoredPlayerIdentity(resolvedPlayer) {
  const players = getStoredPlayers();
  const idx = players.findIndex((p) => Number(p.id) === Number(resolvedPlayer.id));
  if (idx === -1) return;
  players[idx] = {
    ...players[idx],
    gameName: resolvedPlayer.gameName,
    tagLine: resolvedPlayer.tagLine,
    displayName: resolvedPlayer.displayName,
    platform: resolvedPlayer.platform,
    regional: resolvedPlayer.regional,
    puuid: resolvedPlayer.puuid,
    summonerId: resolvedPlayer.summonerId,
    summonerName: resolvedPlayer.summonerName,
  };
  setStoredPlayers(players);
}

function parseRiotIdText(text) {
  const raw = String(text || '').trim();
  if (!raw) return { gameName: '', tagLine: '' };
  const idx = raw.lastIndexOf('#');
  if (idx <= 0 || idx === raw.length - 1) return { gameName: raw, tagLine: '' };
  return {
    gameName: raw.slice(0, idx).trim(),
    tagLine: raw.slice(idx + 1).trim().replace(/^#/, ''),
  };
}

function normalizeStoredPlayerShape(player, index = 0) {
  const fromPrimary = {
    gameName: String(player?.gameName || '').trim(),
    tagLine: String(player?.tagLine || '').trim().replace(/^#/, ''),
  };
  const fromDisplay = parseRiotIdText(player?.displayName);
  const fromSummoner = parseRiotIdText(player?.summonerName);
  const fromGameId = parseRiotIdText(player?.gameId);

  const gameName = fromPrimary.gameName || fromDisplay.gameName || fromSummoner.gameName || fromGameId.gameName;
  const tagLine = fromPrimary.tagLine || fromDisplay.tagLine || fromSummoner.tagLine || fromGameId.tagLine;

  let platform = String(player?.platform || player?.region || 'kr').trim().toLowerCase();
  try {
    platform = normalizePlatform(platform);
  } catch {
    platform = 'kr';
  }

  const resolvedRegional = String(player?.regional || '').trim() || getRegionalByPlatform(platform);
  const baseId = Number(player?.id);
  const id = Number.isFinite(baseId) ? baseId : (Date.now() + index + 1);
  const rawOrder = Number(player?.order);
  const order = Number.isFinite(rawOrder) ? rawOrder : index;
  const playerName = String(player?.playerName || '').trim();
  const alias = String(player?.alias || '').trim() || playerName;

  return {
    ...player,
    id,
    order,
    playerName,
    alias,
    gameName,
    tagLine,
    displayName: gameName && tagLine ? `${gameName}#${tagLine}` : String(player?.displayName || '').trim(),
    platform,
    regional: resolvedRegional,
    puuid: player?.puuid || null,
    summonerId: player?.summonerId || player?.encryptedSummonerId || null,
    summonerName: player?.summonerName || gameName || null,
    addedAt: player?.addedAt || new Date().toISOString(),
  };
}

async function migrateStoredPlayers({ forceResolveMissing = false } = {}) {
  const rawPlayers = getStoredPlayers();
  const hasApiKey = Boolean(String(store.get('riotApiKey', '') || '').trim());
  const nextPlayers = [];

  for (let i = 0; i < rawPlayers.length; i += 1) {
    let normalized = normalizeStoredPlayerShape(rawPlayers[i], i);
    const missingIdentity =
      !normalized.puuid ||
      !normalized.regional;

    const shouldResolve =
      hasApiKey &&
      normalized.gameName &&
      normalized.tagLine &&
      normalized.platform &&
      (missingIdentity || forceResolveMissing);

    if (shouldResolve) {
      try {
        const resolved = await riotApi.resolveSummonerByRiotId({
          gameName: normalized.gameName,
          tagLine: normalized.tagLine,
          platform: normalized.platform,
        });

        normalized = {
          ...normalized,
          gameName: resolved.gameName,
          tagLine: resolved.tagLine,
          displayName: `${resolved.gameName}#${resolved.tagLine}`,
          platform: resolved.platform,
          regional: resolved.regional,
          puuid: resolved.puuid,
          summonerId: resolved.summonerId,
          summonerName: resolved.summonerName,
        };
      } catch (err) {
        // Keep existing data and let tracker show the live error to the user.
      }
    }

    nextPlayers.push(normalized);
  }

  setStoredPlayers(nextPlayers);
  return nextPlayers;
}

function getRefreshRate() {
  const raw = Number(store.get('refreshRate', 60));
  if (!Number.isFinite(raw)) return 60;
  return Math.max(20, Math.min(3600, Math.floor(raw)));
}

function getTheme() {
  const raw = String(store.get('theme', 'navy') || '').trim().toLowerCase();
  return THEME_IDS.has(raw) ? raw : 'navy';
}

function getMenuBarMode() {
  const raw = String(store.get('menuBarMode', 'always') || '').trim().toLowerCase();
  return MENU_BAR_MODES.has(raw) ? raw : 'always';
}

function getNtfyTopic() {
  return String(store.get('ntfyTopic', '') || '').trim();
}

function getNtfyEnabled() {
  return Boolean(store.get('ntfyEnabled', false));
}

function createMenuBarIcon() {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 18 18">
      <rect width="18" height="18" fill="transparent"/>
      <text x="4.5" y="14.4" font-size="14" font-family="Helvetica, Arial, sans-serif" font-weight="700" fill="#000">L</text>
    </svg>
  `.trim();
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
  const icon = nativeImage.createFromDataURL(dataUrl).resize({ width: 18, height: 18 });
  if (process.platform === 'darwin') icon.setTemplateImage(true);
  return icon;
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (!mainWindow.isVisible()) mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

function getLiveTrayPlayers() {
  return [...liveStatusByPlayerId.values()].sort((a, b) =>
    String(a.displayName || '').localeCompare(String(b.displayName || '')));
}

function refreshStatusTrayMenu(livePlayers) {
  if (!statusTray) return;
  const players = Array.isArray(livePlayers) ? livePlayers : [];
  const menuTemplate = [
    {
      label: players.length ? `Live Players (${players.length})` : 'Live Players (0)',
      enabled: false,
    },
  ];

  if (players.length > 0) {
    menuTemplate.push({ type: 'separator' });
    for (const player of players) {
      menuTemplate.push({
        label: `${player.displayName} · ${player.champion || 'Unknown'}`,
        enabled: false,
      });
    }
  } else {
    menuTemplate.push({ label: 'No players in game', enabled: false });
  }

  menuTemplate.push(
    { type: 'separator' },
    { label: 'Open Pro-Tracker', click: showMainWindow },
    {
      label: 'Hide Window',
      click: () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        mainWindow.hide();
      },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  );

  statusTray.setContextMenu(Menu.buildFromTemplate(menuTemplate));
}

function shouldShowStatusTray() {
  if (process.platform !== 'darwin') return false;
  if (getMenuBarMode() === 'always') return true;
  return liveStatusByPlayerId.size > 0;
}

function syncLiveStatusWithPlayers(players = getStoredPlayers()) {
  const validIds = new Set((Array.isArray(players) ? players : []).map((player) => Number(player.id)));
  for (const playerId of [...liveStatusByPlayerId.keys()]) {
    if (!validIds.has(Number(playerId))) {
      liveStatusByPlayerId.delete(playerId);
    }
  }
}

function updateStatusTray() {
  if (process.platform !== 'darwin') return;

  if (!shouldShowStatusTray()) {
    if (statusTray) {
      statusTray.destroy();
      statusTray = null;
    }
    return;
  }

  if (!statusTray) {
    statusTray = new Tray(createMenuBarIcon());
    statusTray.setIgnoreDoubleClickEvents(true);
    statusTray.on('click', showMainWindow);
  }

  const livePlayers = getLiveTrayPlayers();
  const liveCount = livePlayers.length;
  statusTray.setTitle(liveCount > 0 ? ` ${liveCount}` : '');
  statusTray.setToolTip(liveCount > 0 ? `Pro-Tracker: ${liveCount} in game` : 'Pro-Tracker');
  refreshStatusTrayMenu(livePlayers);
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function formatLocalDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'N/A';
  return d.toLocaleString();
}

function buildOpggUrl({ platform, gameName, tagLine, displayName }) {
  const parsed = parseRiotIdText(displayName);
  const cleanGameName = String(gameName || parsed.gameName || '').trim();
  const cleanTagLine = String(tagLine || parsed.tagLine || '').trim().replace(/^#/, '');
  if (!cleanGameName || !cleanTagLine) return '';

  let normalizedPlatform = 'kr';
  try {
    normalizedPlatform = normalizePlatform(platform || 'kr');
  } catch {
    normalizedPlatform = 'kr';
  }

  return `https://www.op.gg/summoners/${encodeURIComponent(normalizedPlatform)}/${encodeURIComponent(cleanGameName)}-${encodeURIComponent(cleanTagLine)}`;
}

function buildOpggUrlFromTrackedPlayerId(playerId) {
  const normalizedId = Number(playerId);
  if (!Number.isFinite(normalizedId)) return '';
  const trackedPlayer = getStoredPlayers().find((player) => Number(player.id) === normalizedId);
  if (!trackedPlayer) return '';
  return buildOpggUrl(trackedPlayer);
}

function sendDesktopNotification(type, data) {
  if (!Notification.isSupported()) return;

  let title = 'Riot API Tracker';
  let body = '';
  let targetUrl = buildOpggUrl(data || {});
  if (!targetUrl) {
    targetUrl = buildOpggUrlFromTrackedPlayerId(data?.playerId);
  }

  if (type === 'game-started') {
    const coTracked = Array.isArray(data.coTrackedPlayers) ? data.coTrackedPlayers : [];
    title = `🔴 ${data.displayName || 'Player'} IN GAME`;
    body = [
      `Champion: ${data.champion || 'Unknown'}`,
      `Started: ${formatLocalDateTime(data.gameStartedAt || data.timestamp)}`,
      coTracked.length ? `With tracked: ${coTracked.join(', ')}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  } else if (type === 'game-ended') {
    const match = data.match || {};
    const result = match.result || (match.win ? 'WIN' : 'LOSS');
    if (data.streamerMode) {
      title = `${data.displayName || 'Player'} Game Ended (STREAMER MODE)`;
      body = `Result: ${result}`;
    } else {
      title = `${data.displayName || 'Player'} Game Ended (${result})`;
      body = [
        `Champion: ${match.champion || 'Unknown'}`,
        `Line: ${match.line || match.position || 'N/A'}`,
        `Result: ${result}`,
        `K/D/A: ${match.kda || 'N/A'}`,
        `Ended: ${formatLocalDateTime(match.endedAt || data.timestamp)}`,
      ].join('\n');
    }
  }

  const n = new Notification({
    title,
    body,
    silent: false,
  });

  n.on('click', () => {
    if (targetUrl) {
      shell.openExternal(targetUrl).catch(() => {});
    }
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (!mainWindow.isVisible()) mainWindow.show();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  n.show();
}

async function sendPhoneNotification(type, data) {
  if (!getNtfyEnabled()) return;
  const topic = getNtfyTopic();
  if (!topic) return;

  let title = 'Pro-Tracker';
  let body = '';
  const targetUrl = buildOpggUrl(data || {}) || buildOpggUrlFromTrackedPlayerId(data?.playerId);

  if (type === 'game-started') {
    const coTracked = Array.isArray(data.coTrackedPlayers) ? data.coTrackedPlayers : [];
    title = `🔴 ${data.displayName || 'Player'} IN GAME`;
    body = [
      `Champion: ${data.champion || 'Unknown'}`,
      `Started: ${formatLocalDateTime(data.gameStartedAt || data.timestamp)}`,
      coTracked.length ? `With tracked: ${coTracked.join(', ')}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  } else if (type === 'game-ended') {
    const match = data.match || {};
    const result = match.result || (match.win ? 'WIN' : 'LOSS');
    if (data.streamerMode) {
      title = `${data.displayName || 'Player'} Game Ended`;
      body = `Result: ${result}`;
    } else {
      title = `${data.displayName || 'Player'} Game Ended (${result})`;
      body = [
        `Champion: ${match.champion || 'Unknown'}`,
        `Line: ${match.line || match.position || 'N/A'}`,
        `K/D/A: ${match.kda || 'N/A'}`,
        `Ended: ${formatLocalDateTime(match.endedAt || data.timestamp)}`,
      ].join('\n');
    }
  }

  const payload = { topic, title, message: body };
  if (targetUrl) payload.click = targetUrl;

  try {
    await axios.post('https://ntfy.sh/', payload, {
      headers: { 'Content-Type': 'application/json' },
    });
  } catch {
    // Silently fail - phone notification is best-effort
  }
}

const riotApi = createRiotApiClient({
  getApiKey: () => String(store.get('riotApiKey', '') || '').trim(),
});

function applyPlayersToTracker(players = getStoredPlayers()) {
  tracker.setPlayers(players);
  syncLiveStatusWithPlayers(players);
  updateStatusTray();
}

const tracker = createTracker({
  riotApi,
  logger: console,
  onPlayerIdentityResolved: (resolvedPlayer) => {
    patchStoredPlayerIdentity(resolvedPlayer);
  },
  onStatusUpdate: (playerId, status, extra) => {
    const normalizedPlayerId = Number(playerId);
    if (status === 'in-game') {
      const displayName = String(extra?.alias || extra?.displayName || '').trim() || `Player ${normalizedPlayerId}`;
      liveStatusByPlayerId.set(normalizedPlayerId, {
        playerId: normalizedPlayerId,
        displayName,
        champion: String(extra?.champion || 'Unknown'),
        gameStartedAt: extra?.gameStartedAt || null,
      });
    } else {
      liveStatusByPlayerId.delete(normalizedPlayerId);
    }

    updateStatusTray();

    sendToRenderer('status-update', {
      playerId,
      status,
      extra,
      timestamp: new Date().toISOString(),
    });
  },
  onNotification: (type, data) => {
    const payload = { type, data, timestamp: new Date().toISOString() };
    sendToRenderer('notification', payload);
    sendDesktopNotification(type, data);
    sendPhoneNotification(type, data);
  },
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 640,
    minHeight: 520,
    title: 'Pro-Tracker (API-based)',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    backgroundColor: '#0b1220',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    show: false,
  });

  mainWindow.loadFile(path.join(__dirname, 'src/index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function playersWithRuntime() {
  const players = getStoredPlayers();
  const runtime = tracker.getRuntimeSnapshot();
  return players.map((p) => ({
    ...p,
    runtime: runtime[p.id] || null,
  }));
}

app.whenReady().then(async () => {
  createWindow();
  updateStatusTray();

  await migrateStoredPlayers();
  applyPlayersToTracker(getStoredPlayers());
  tracker.setRefreshRate(getRefreshRate());
  tracker.start();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  tracker.stop();
  if (statusTray) {
    statusTray.destroy();
    statusTray = null;
  }
});

ipcMain.handle('get-config', () => {
  return {
    riotApiKey: String(store.get('riotApiKey', '') || ''),
    refreshRate: getRefreshRate(),
    theme: getTheme(),
    menuBarMode: getMenuBarMode(),
    ntfyTopic: getNtfyTopic(),
    ntfyEnabled: getNtfyEnabled(),
  };
});

function sanitizeNtfyTopic(raw) {
  let t = String(raw || '').trim();
  // Strip full URL prefixes so users can paste either the URL or just the topic name
  t = t.replace(/^https?:\/\/ntfy\.sh\//i, '');
  t = t.replace(/^ntfy\.sh\//i, '');
  return t.trim();
}

ipcMain.handle('set-ntfy-config', (event, { topic, enabled }) => {
  store.set('ntfyTopic', sanitizeNtfyTopic(topic));
  store.set('ntfyEnabled', Boolean(enabled));
  return { success: true, ntfyTopic: getNtfyTopic(), ntfyEnabled: getNtfyEnabled() };
});

ipcMain.handle('send-test-ntfy', async (event, rawTopic) => {
  // Use the passed-in live input value first, fall back to stored value
  const topic = sanitizeNtfyTopic(rawTopic) || getNtfyTopic();
  if (!topic) return { success: false, error: 'Topic을 입력해주세요.' };
  try {
    await axios.post('https://ntfy.sh/', {
      topic,
      title: 'Pro-Tracker 테스트 알림',
      message: '핸드폰 알림이 정상적으로 작동하고 있습니다! ✅',
    }, {
      headers: { 'Content-Type': 'application/json' },
    });
    return { success: true, topic };
  } catch (err) {
    const status = err?.response?.status;
    const msg = status ? `ntfy 서버 오류: HTTP ${status}` : (err.message || 'ntfy 전송 실패');
    return { success: false, error: msg };
  }
});

ipcMain.handle('get-platforms', () => {
  return PLATFORMS;
});

ipcMain.handle('get-theme-options', () => {
  return THEME_OPTIONS;
});

ipcMain.handle('set-riot-api-key', async (event, key) => {
  const nextKey = String(key || '').trim();
  store.set('riotApiKey', nextKey);
  await migrateStoredPlayers({ forceResolveMissing: true });
  applyPlayersToTracker(getStoredPlayers());
  tracker.invalidateAll();
  await tracker.refreshAllNow();
  return { success: true };
});

ipcMain.handle('set-refresh-rate', (event, seconds) => {
  const nextRate = Math.max(20, Math.min(3600, Number(seconds || 60)));
  store.set('refreshRate', nextRate);
  tracker.setRefreshRate(nextRate);
  return { success: true, rate: nextRate };
});

ipcMain.handle('set-theme', (event, themeId) => {
  const normalized = String(themeId || '').trim().toLowerCase();
  const nextTheme = THEME_IDS.has(normalized) ? normalized : 'navy';
  store.set('theme', nextTheme);
  return { success: true, theme: nextTheme };
});

ipcMain.handle('set-menu-bar-mode', (event, mode) => {
  const normalized = String(mode || '').trim().toLowerCase();
  const nextMode = MENU_BAR_MODES.has(normalized) ? normalized : 'always';
  store.set('menuBarMode', nextMode);
  updateStatusTray();
  return { success: true, menuBarMode: nextMode };
});

ipcMain.handle('get-players', () => {
  return playersWithRuntime();
});

ipcMain.handle('add-player', async (event, payload) => {
  try {
    const apiKey = String(store.get('riotApiKey', '') || '').trim();
    if (!apiKey) {
      return { success: false, error: 'Set Riot API key first in Settings.' };
    }

    const playerName = String(payload?.playerName || '').trim();
    const gameName = String(payload?.gameName || '').trim();
    const tagLine = String(payload?.tagLine || '').trim().replace(/^#/, '');
    const platform = normalizePlatform(payload?.platform || 'kr');

    if (!playerName || !gameName || !tagLine) {
      return { success: false, error: 'playerName, gameName and tagLine are required.' };
    }

    const players = getStoredPlayers();
    const duplicate = players.find(
      (p) =>
        p.platform === platform &&
        String(p.gameName).toLowerCase() === gameName.toLowerCase() &&
        String(p.tagLine).toLowerCase() === tagLine.toLowerCase(),
    );

    if (duplicate) {
      return { success: false, error: 'This Riot ID is already tracked on that platform.' };
    }

    const resolved = await riotApi.resolveSummonerByRiotId({
      gameName,
      tagLine,
      platform,
    });

    const player = {
      id: Date.now(),
      order: players.length,
      playerName,
      alias: playerName,
      gameName: resolved.gameName,
      tagLine: resolved.tagLine,
      displayName: `${resolved.gameName}#${resolved.tagLine}`,
      platform: resolved.platform,
      regional: resolved.regional,
      puuid: resolved.puuid,
      summonerId: resolved.summonerId,
      summonerName: resolved.summonerName,
      addedAt: new Date().toISOString(),
    };

    players.push(player);
    setStoredPlayers(players);
    applyPlayersToTracker(getStoredPlayers());
    await tracker.refreshPlayerNow(player.id);

    return { success: true, player };
  } catch (err) {
    return { success: false, error: err.message || 'Failed to add player' };
  }
});

ipcMain.handle('remove-player', (event, playerId) => {
  const id = Number(playerId);
  const players = getStoredPlayers().filter((p) => p.id !== id);
  setStoredPlayers(players);
  applyPlayersToTracker(getStoredPlayers());
  return { success: true };
});

ipcMain.handle('set-player-alias', (event, playerId, aliasText) => {
  const id = Number(playerId);
  if (!Number.isFinite(id)) return { success: false, error: 'Invalid player id.' };
  const alias = String(aliasText || '').trim();
  const players = getStoredPlayers();
  const idx = players.findIndex((p) => Number(p.id) === id);
  if (idx === -1) return { success: false, error: 'Player not found.' };

  players[idx] = {
    ...players[idx],
    playerName: alias,
    alias,
  };
  setStoredPlayers(players);
  applyPlayersToTracker(getStoredPlayers());
  return { success: true, alias };
});

ipcMain.handle('set-player-order', (event, orderedIds) => {
  const players = getStoredPlayers();
  if (players.length === 0) return { success: true };

  const incoming = Array.isArray(orderedIds) ? orderedIds : [];
  const validIds = new Set(players.map((p) => Number(p.id)));
  const seen = new Set();
  const mergedOrder = [];

  for (const rawId of incoming) {
    const id = Number(rawId);
    if (!Number.isFinite(id)) continue;
    if (!validIds.has(id) || seen.has(id)) continue;
    seen.add(id);
    mergedOrder.push(id);
  }

  for (const player of players) {
    const id = Number(player.id);
    if (seen.has(id)) continue;
    seen.add(id);
    mergedOrder.push(id);
  }

  const byId = new Map(players.map((player) => [Number(player.id), player]));
  const nextPlayers = mergedOrder.map((id, index) => ({
    ...byId.get(id),
    order: index,
  }));

  setStoredPlayers(nextPlayers);
  applyPlayersToTracker(getStoredPlayers());
  return { success: true };
});

ipcMain.handle('manual-refresh', async (event, playerId) => {
  try {
    const id = Number(playerId);
    const res = await tracker.refreshPlayerNow(id);
    return res;
  } catch (err) {
    return { success: false, error: err.message || 'Refresh failed' };
  }
});

ipcMain.handle('refresh-all', async () => {
  try {
    return await tracker.refreshAllNow();
  } catch (err) {
    return { success: false, error: err.message || 'Refresh failed' };
  }
});

ipcMain.handle('open-riot-dev-portal', async () => {
  await shell.openExternal('https://developer.riotgames.com/apis');
  return { success: true };
});

ipcMain.handle('open-opgg', async (event, targetUrl) => {
  try {
    const raw = String(targetUrl || '').trim();
    if (!raw) return { success: false, error: 'URL is required.' };
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.hostname !== 'www.op.gg') {
      return { success: false, error: 'Only https://www.op.gg links are allowed.' };
    }
    await shell.openExternal(parsed.toString());
    return { success: true };
  } catch (err) {
    return { success: false, error: err.message || 'Failed to open OP.GG link.' };
  }
});
