const MIN_REFRESH_SECONDS = 20;
const IDLE_MATCH_SYNC_MS = 5 * 60 * 1000;
const RANK_SYNC_MS = 5 * 60 * 1000;
const BETWEEN_PLAYER_DELAY_MS = 1200;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createRuntimeState(player) {
  return {
    playerId: player.id,
    primed: false,
    polling: false,
    inGame: false,
    currentGameId: null,
    gameStartedAt: null,
    champion: null,
    spectatorEncryptionKey: null,
    spectatorPlatformId: null,
    participantPuuids: [],
    coTrackedPlayers: [],
    rankInfo: null,
    lastMatchId: null,
    lastResult: null,
    pendingEndedContext: null,
    lastNotifiedLiveGameKey: null,
    lastNotifiedEndMatchId: null,
    lastChecked: null,
    lastRankSyncAt: 0,
    lastIdleMatchSyncAt: 0,
    error: null,
  };
}

function createLiveGameKey(gameId, startedAt) {
  const gid = gameId === null || gameId === undefined ? '' : String(gameId);
  if (gid) return gid;
  const started = String(startedAt || '');
  if (started) return started;
  return null;
}

function playerDisplayName(player) {
  const alias = String(player?.alias || '').trim();
  if (alias) return alias;
  const displayName = String(player?.displayName || '').trim();
  if (displayName) return displayName;
  const gameName = String(player?.gameName || '').trim();
  const tagLine = String(player?.tagLine || '').trim();
  if (gameName && tagLine) return `${gameName}#${tagLine}`;
  return gameName || 'Player';
}

function createTracker({
  riotApi,
  onStatusUpdate,
  onNotification,
  onPlayerIdentityResolved,
  logger = console,
}) {
  let refreshRateSeconds = 60;
  let players = [];
  const states = new Map();
  let loopTimer = null;
  let running = false;

  function getState(playerId) {
    return states.get(playerId) || null;
  }

  function ensurePlayerState(player) {
    const existing = states.get(player.id);
    if (existing) return existing;
    const next = createRuntimeState(player);
    states.set(player.id, next);
    return next;
  }

  function emitStatus(player, state, statusOverride = null, extra = {}) {
    if (typeof onStatusUpdate !== 'function') return;
    const status = statusOverride || (state.inGame ? 'in-game' : 'idle');
    onStatusUpdate(player.id, status, {
      displayName: player.displayName,
      alias: player.alias,
      gameName: player.gameName,
      tagLine: player.tagLine,
      platform: player.platform,
      summonerName: player.summonerName,
      rankInfo: state.rankInfo,
      champion: state.champion,
      currentGameId: state.currentGameId,
      gameStartedAt: state.gameStartedAt,
      spectatorEncryptionKey: state.spectatorEncryptionKey,
      spectatorPlatformId: state.spectatorPlatformId,
      coTrackedPlayers: state.coTrackedPlayers,
      lastChecked: state.lastChecked,
      latestMatch: state.lastResult,
      error: state.error,
      ...extra,
    });
  }

  function clearLiveState(state) {
    state.inGame = false;
    state.currentGameId = null;
    state.gameStartedAt = null;
    state.champion = null;
    state.spectatorEncryptionKey = null;
    state.spectatorPlatformId = null;
    state.participantPuuids = [];
    state.coTrackedPlayers = [];
  }

  function getCoTrackedPlayers(player, participantPuuids) {
    const puuidSet = new Set(
      (Array.isArray(participantPuuids) ? participantPuuids : [])
        .map((puuid) => String(puuid || '').trim())
        .filter(Boolean),
    );
    if (!puuidSet.size) return [];
    return players
      .filter((p) => Number(p.id) !== Number(player.id))
      .filter((p) => {
        const pPuuid = String(p?.puuid || '').trim();
        return pPuuid && puuidSet.has(pPuuid);
      })
      .map((p) => playerDisplayName(p))
      .filter(Boolean)
      .sort((a, b) => a.localeCompare(b));
  }

  function applyActiveGameState(player, state, active) {
    state.inGame = true;
    state.currentGameId = active?.gameId || null;
    state.gameStartedAt = active?.startedAt || null;
    state.champion = active?.championName || 'Unknown';
    state.spectatorEncryptionKey = active?.encryptionKey || null;
    state.spectatorPlatformId = active?.platformId || null;
    state.participantPuuids = Array.isArray(active?.participantPuuids) ? active.participantPuuids : [];
    state.coTrackedPlayers = getCoTrackedPlayers(player, state.participantPuuids);
  }

  async function refreshRankInfo(player, state, { force = false } = {}) {
    const now = Date.now();
    if (!force && state.lastRankSyncAt && now - state.lastRankSyncAt < RANK_SYNC_MS) return;
    try {
      state.rankInfo = await riotApi.getRankInfo({
        platform: player.platform,
        puuid: player.puuid,
        summonerId: player.summonerId,
      });
      state.lastRankSyncAt = now;
    } catch (err) {
      logger.warn('[RiotTracker] rank info update failed:', err?.message || err);
    }
  }

  async function refreshSupplementalInfo(player, state, options = {}) {
    const force = Boolean(options.force);
    await refreshRankInfo(player, state, { force });
  }

  function notifyGameStarted(player, state, { force = false } = {}) {
    if (typeof onNotification !== 'function') return;
    const liveKey = createLiveGameKey(state.currentGameId, state.gameStartedAt);
    const isDuplicate = liveKey
      ? state.lastNotifiedLiveGameKey === liveKey
      : state.lastNotifiedLiveGameKey === 'unknown-live';
    if (isDuplicate && !force) return;

    state.lastNotifiedLiveGameKey = liveKey || (force ? `forced-${Date.now()}` : 'unknown-live');
    onNotification('game-started', {
      playerId: player.id,
      displayName: playerDisplayName(player),
      gameName: player.gameName,
      tagLine: player.tagLine,
      platform: player.platform,
      champion: state.champion,
      gameId: state.currentGameId,
      gameStartedAt: state.gameStartedAt,
      coTrackedPlayers: state.coTrackedPlayers,
      timestamp: new Date().toISOString(),
    });
  }

  function notifyGameEnded(player, state, match, { streamerMode = false } = {}) {
    if (typeof onNotification !== 'function' || !match) return;
    const matchId = String(match.matchId || '').trim();
    if (matchId && state.lastNotifiedEndMatchId === matchId) return;

    if (matchId) state.lastNotifiedEndMatchId = matchId;
    onNotification('game-ended', {
      playerId: player.id,
      displayName: playerDisplayName(player),
      gameName: player.gameName,
      tagLine: player.tagLine,
      platform: player.platform,
      streamerMode: Boolean(streamerMode),
      match,
      timestamp: new Date().toISOString(),
    });
  }

  async function fetchMatchSummary(player, matchId) {
    if (!matchId) return null;
    return riotApi.getMatchSummary({
      regional: player.regional,
      matchId,
      puuid: player.puuid,
    });
  }

  function hasMissingIdentity(player) {
    const puuid = String(player?.puuid || '').trim();
    const regional = String(player?.regional || '').trim();
    return !puuid || !regional;
  }

  async function ensurePlayerIdentity(player, state) {
    if (!hasMissingIdentity(player)) return true;
    if (!player?.gameName || !player?.tagLine || !player?.platform) {
      state.error = 'Missing Riot ID fields (gameName/tagLine/platform). Remove and add this player again.';
      state.lastChecked = new Date().toISOString();
      emitStatus(player, state, state.inGame ? 'in-game' : 'idle');
      return false;
    }

    try {
      const resolved = await riotApi.resolveSummonerByRiotId({
        gameName: player.gameName,
        tagLine: player.tagLine,
        platform: player.platform,
      });

      player.gameName = resolved.gameName;
      player.tagLine = resolved.tagLine;
      player.displayName = `${resolved.gameName}#${resolved.tagLine}`;
      player.platform = resolved.platform;
      player.regional = resolved.regional;
      player.puuid = resolved.puuid;
      player.summonerId = resolved.summonerId;
      player.summonerName = resolved.summonerName;

      if (typeof onPlayerIdentityResolved === 'function') {
        onPlayerIdentityResolved({ ...player });
      }
      return true;
    } catch (err) {
      state.error = err.message || 'Failed to resolve Riot ID';
      state.lastChecked = new Date().toISOString();
      emitStatus(player, state, state.inGame ? 'in-game' : 'idle');
      return false;
    }
  }

  function setPlayers(nextPlayers) {
    players = Array.isArray(nextPlayers) ? nextPlayers.map((p) => ({ ...p })) : [];

    const keepIds = new Set(players.map((p) => p.id));
    for (const existingId of Array.from(states.keys())) {
      if (!keepIds.has(existingId)) states.delete(existingId);
    }

    for (const player of players) {
      ensurePlayerState(player);
    }
  }

  function setRefreshRate(seconds) {
    refreshRateSeconds = Math.max(MIN_REFRESH_SECONDS, Number(seconds || 60));
    if (running) {
      scheduleNextPoll(500);
    }
  }

  function scheduleNextPoll(ms = refreshRateSeconds * 1000) {
    if (loopTimer) clearTimeout(loopTimer);
    if (!running) return;
    loopTimer = setTimeout(async () => {
      await pollAllPlayers();
      scheduleNextPoll(refreshRateSeconds * 1000);
    }, ms);
  }

  async function primePlayer(player, options = {}) {
    const state = ensurePlayerState(player);
    state.polling = true;
    try {
      const latestMatchId = await riotApi.getLatestMatchId({
        regional: player.regional,
        puuid: player.puuid,
      });
      state.lastMatchId = latestMatchId || null;

      const active = await riotApi.getActiveGame({
        platform: player.platform,
        puuid: player.puuid,
      });

      state.lastChecked = new Date().toISOString();
      state.error = null;
      state.primed = true;
      state.pendingEndedContext = null;

      if (active.inGame) {
        applyActiveGameState(player, state, active);
        await refreshSupplementalInfo(player, state, { force: Boolean(options.forceStatRefresh) });
        emitStatus(player, state, 'in-game');
        notifyGameStarted(player, state, { force: Boolean(options.forceLiveNotification) });
      } else {
        clearLiveState(state);
        if (latestMatchId) {
          try {
            state.lastResult = await fetchMatchSummary(player, latestMatchId);
          } catch {
            // Keep polling even if summary fetch fails once.
          }
        }
        state.lastIdleMatchSyncAt = Date.now();
        await refreshSupplementalInfo(player, state, { force: true });
        emitStatus(player, state, 'idle');
      }
    } catch (err) {
      state.error = err.message;
      state.lastChecked = new Date().toISOString();
      emitStatus(player, state, state.inGame ? 'in-game' : 'idle');
    } finally {
      state.polling = false;
    }
  }

  async function refreshIdleMatchBaseline(player, state) {
    const now = Date.now();
    const waitingEndedMatch = Boolean(state.pendingEndedContext);
    if (!waitingEndedMatch && state.lastIdleMatchSyncAt && now - state.lastIdleMatchSyncAt < IDLE_MATCH_SYNC_MS) {
      return null;
    }

    state.lastIdleMatchSyncAt = now;
    const latestMatchId = await riotApi.getLatestMatchId({
      regional: player.regional,
      puuid: player.puuid,
    });

    if (latestMatchId && latestMatchId !== state.lastMatchId) {
      const summary = await fetchMatchSummary(player, latestMatchId);
      state.lastMatchId = latestMatchId;
      state.lastResult = summary;
      return summary;
    }
    return null;
  }

  async function resolveEndedMatch(player, state) {
    const latestMatchId = await riotApi.getLatestMatchId({
      regional: player.regional,
      puuid: player.puuid,
    });

    if (!latestMatchId || latestMatchId === state.lastMatchId) {
      return null;
    }

    const summary = await fetchMatchSummary(player, latestMatchId);

    state.lastMatchId = latestMatchId;
    state.lastResult = summary;
    return summary;
  }

  async function pollPlayer(player, options = {}) {
    const state = ensurePlayerState(player);
    if (state.polling) return;

    const ready = await ensurePlayerIdentity(player, state);
    if (!ready) return;

    if (!state.primed) {
      await primePlayer(player, options);
      return;
    }

    state.polling = true;
    try {
      const active = await riotApi.getActiveGame({
        platform: player.platform,
        puuid: player.puuid,
      });

      state.lastChecked = new Date().toISOString();
      state.error = null;
      await refreshSupplementalInfo(player, state, { force: Boolean(options.forceStatRefresh) });

      if (active.inGame) {
        const previousLiveKey = createLiveGameKey(state.currentGameId, state.gameStartedAt);
        applyActiveGameState(player, state, active);
        state.pendingEndedContext = null;

        emitStatus(player, state, 'in-game');

        const nextLiveKey = createLiveGameKey(state.currentGameId, state.gameStartedAt);
        const gameChanged = previousLiveKey !== nextLiveKey;
        const forceLiveNotification = Boolean(options.forceLiveNotification);
        if (gameChanged || forceLiveNotification) {
          notifyGameStarted(player, state, { force: forceLiveNotification });
        }
        return;
      }

      if (state.inGame) {
        state.pendingEndedContext = {
          gameId: state.currentGameId,
          champion: state.champion,
          startedAt: state.gameStartedAt,
          detectedAt: new Date().toISOString(),
        };

        const endedSummary = await resolveEndedMatch(player, state);
        clearLiveState(state);

        if (endedSummary) {
          const match = {
            ...endedSummary,
            champion: endedSummary.champion || state.pendingEndedContext?.champion || 'Unknown',
          };
          state.lastResult = match;
          state.pendingEndedContext = null;
          notifyGameEnded(player, state, match, { streamerMode: false });
        }

        emitStatus(player, state, 'idle', {
          latestMatch: state.lastResult,
        });
        return;
      }

      clearLiveState(state);

      const refreshedMatch = await refreshIdleMatchBaseline(player, state);
      if (state.pendingEndedContext && refreshedMatch) {
        const match = {
          ...refreshedMatch,
          champion: refreshedMatch.champion || state.pendingEndedContext?.champion || 'Unknown',
        };
        state.lastResult = match;
        state.pendingEndedContext = null;
        notifyGameEnded(player, state, match, { streamerMode: false });
      } else if (refreshedMatch) {
        // If we did not observe an active game but latest match changed, treat it as streamer-mode hidden live.
        notifyGameEnded(player, state, refreshedMatch, { streamerMode: true });
      }

      emitStatus(player, state, 'idle', {
        latestMatch: state.lastResult,
      });
    } catch (err) {
      state.error = err.message;
      state.lastChecked = new Date().toISOString();
      emitStatus(player, state, state.inGame ? 'in-game' : 'idle');
    } finally {
      state.polling = false;
    }
  }

  async function pollAllPlayers(options = {}) {
    for (let i = 0; i < players.length; i += 1) {
      const player = players[i];
      await pollPlayer(player, options);
      if (i < players.length - 1) {
        await sleep(BETWEEN_PLAYER_DELAY_MS);
      }
    }
  }

  async function refreshPlayerNow(playerId) {
    const player = players.find((p) => p.id === playerId);
    if (!player) return { success: false, error: 'Player not found' };
    await pollPlayer(player, { forceLiveNotification: true, forceStatRefresh: true });
    return { success: true };
  }

  async function refreshAllNow() {
    await pollAllPlayers({ forceLiveNotification: true });
    return { success: true };
  }

  function getRuntimeSnapshot() {
    const result = {};
    for (const [playerId, state] of states.entries()) {
      result[playerId] = {
        primed: state.primed,
        inGame: state.inGame,
        currentGameId: state.currentGameId,
        gameStartedAt: state.gameStartedAt,
        champion: state.champion,
        spectatorEncryptionKey: state.spectatorEncryptionKey,
        spectatorPlatformId: state.spectatorPlatformId,
        coTrackedPlayers: state.coTrackedPlayers,
        rankInfo: state.rankInfo,
        lastMatchId: state.lastMatchId,
        lastResult: state.lastResult,
        lastChecked: state.lastChecked,
        error: state.error,
      };
    }
    return result;
  }

  function invalidateAll() {
    for (const state of states.values()) {
      state.primed = false;
      state.error = null;
      clearLiveState(state);
      state.pendingEndedContext = null;
      state.lastNotifiedLiveGameKey = null;
      state.lastNotifiedEndMatchId = null;
      state.lastRankSyncAt = 0;
      state.lastIdleMatchSyncAt = 0;
    }
  }

  function start() {
    if (running) return;
    running = true;
    scheduleNextPoll(1200);
    logger.log(`[RiotTracker] started with ${players.length} players @ ${refreshRateSeconds}s`);
  }

  function stop() {
    running = false;
    if (loopTimer) clearTimeout(loopTimer);
    loopTimer = null;
  }

  return {
    setPlayers,
    setRefreshRate,
    start,
    stop,
    refreshPlayerNow,
    refreshAllNow,
    getRuntimeSnapshot,
    invalidateAll,
  };
}

module.exports = {
  createTracker,
};
