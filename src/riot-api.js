const axios = require('axios');
const { getRegionalByPlatform, normalizePlatform } = require('./regions');

let championMapCache = null;
let championMapLoadedAt = 0;
const CHAMPION_CACHE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RECENT_FORM_COUNT = 20;

function normalizeWinRate(wins, losses) {
  const total = Number(wins || 0) + Number(losses || 0);
  if (total <= 0) return null;
  return round((Number(wins || 0) / total) * 100, 1);
}

function queueShortLabel(queueType) {
  if (queueType === 'RANKED_SOLO_5x5') return 'SOLO';
  if (queueType === 'RANKED_FLEX_SR') return 'FLEX';
  return queueType || 'RANKED';
}

function formatRankSummary(entry) {
  if (!entry) return 'UNRANKED';
  return `${entry.queueLabel} ${entry.tier} ${entry.division} ${entry.lp} LP`;
}

function mapRankEntry(entry) {
  if (!entry) return null;
  const wins = Number(entry.wins || 0);
  const losses = Number(entry.losses || 0);
  return {
    queueType: entry.queueType || 'UNKNOWN',
    queueLabel: queueShortLabel(entry.queueType),
    tier: String(entry.tier || 'UNRANKED').toUpperCase(),
    division: String(entry.rank || '').toUpperCase(),
    lp: Number(entry.leaguePoints || 0),
    wins,
    losses,
    winRatePct: normalizeWinRate(wins, losses),
  };
}

function pickBestRankEntry(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const mapped = entries.map(mapRankEntry).filter(Boolean);
  const solo = mapped.find((item) => item.queueType === 'RANKED_SOLO_5x5');
  if (solo) return solo;
  const flex = mapped.find((item) => item.queueType === 'RANKED_FLEX_SR');
  if (flex) return flex;
  return mapped[0] || null;
}

function round(value, digits = 2) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const factor = 10 ** digits;
  return Math.round(num * factor) / factor;
}

function normalizeDurationSec(rawDuration) {
  const raw = Number(rawDuration || 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw > 100000 ? Math.floor(raw / 1000) : Math.floor(raw);
}

function normalizeLane(rawLane) {
  const lane = String(rawLane || '').trim().toUpperCase();
  if (!lane) return 'UNKNOWN';
  if (lane === 'UTILITY') return 'SUPPORT';
  return lane;
}

function toRiotError(err, fallbackMessage) {
  const status = err?.response?.status || null;
  const retryAfterRaw = err?.response?.headers?.['retry-after'];
  const retryAfterSec = retryAfterRaw !== undefined ? Number(retryAfterRaw) : null;
  const bodyStatus = err?.response?.data?.status;
  const message =
    bodyStatus?.message ||
    err?.response?.data?.message ||
    err?.message ||
    fallbackMessage ||
    'Riot API request failed';

  const wrapped = new Error(`${message}${status ? ` (HTTP ${status})` : ''}`);
  wrapped.status = status;
  wrapped.retryAfterSec = Number.isFinite(retryAfterSec) ? retryAfterSec : null;
  wrapped.isRiotApiError = true;
  return wrapped;
}

async function ensureChampionMap() {
  const now = Date.now();
  if (championMapCache && now - championMapLoadedAt < CHAMPION_CACHE_MS) return championMapCache;

  try {
    const versionsRes = await axios.get('https://ddragon.leagueoflegends.com/api/versions.json', {
      timeout: 8000,
    });
    const latestVersion = Array.isArray(versionsRes.data) ? versionsRes.data[0] : null;
    if (!latestVersion) return championMapCache || {};

    const champRes = await axios.get(
      `https://ddragon.leagueoflegends.com/cdn/${latestVersion}/data/en_US/champion.json`,
      { timeout: 8000 },
    );
    const data = champRes?.data?.data || {};
    const nextMap = {};
    for (const champion of Object.values(data)) {
      if (champion && champion.key && champion.name) {
        nextMap[String(champion.key)] = champion.name;
      }
    }

    championMapCache = nextMap;
    championMapLoadedAt = now;
    return championMapCache;
  } catch {
    return championMapCache || {};
  }
}

function createRiotApiClient(options = {}) {
  const getApiKey = typeof options.getApiKey === 'function' ? options.getApiKey : () => '';

  async function request(url) {
    const apiKey = String(getApiKey() || '').trim();
    if (!apiKey) {
      const err = new Error('Riot API key is not set');
      err.status = 401;
      throw err;
    }

    try {
      const res = await axios.get(url, {
        timeout: 12000,
        headers: {
          'X-Riot-Token': apiKey,
          'User-Agent': 'RiotApiProTracker/0.1.0',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept-Charset': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
      });
      return res.data;
    } catch (err) {
      throw toRiotError(err);
    }
  }

  async function resolveSummonerByRiotId({ gameName, tagLine, platform }) {
    const normalizedPlatform = normalizePlatform(platform);
    const regional = getRegionalByPlatform(normalizedPlatform);

    const cleanGameName = String(gameName || '').trim();
    const cleanTagLine = String(tagLine || '').trim();
    if (!cleanGameName || !cleanTagLine) {
      throw new Error('gameName and tagLine are required');
    }

    const account = await request(
      `https://${regional}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(cleanGameName)}/${encodeURIComponent(cleanTagLine)}`,
    );

    const summoner = await request(
      `https://${normalizedPlatform}.api.riotgames.com/lol/summoner/v4/summoners/by-puuid/${encodeURIComponent(account.puuid)}`,
    );

    return {
      gameName: cleanGameName,
      tagLine: cleanTagLine,
      platform: normalizedPlatform,
      regional,
      puuid: account.puuid,
      summonerId: summoner.id || null,
      summonerName: summoner.name || cleanGameName,
      summonerLevel: summoner.summonerLevel,
    };
  }

  async function getActiveGame({ platform, puuid }) {
    const normalizedPlatform = normalizePlatform(platform);
    const targetPuuid = String(puuid || '').trim();
    if (!targetPuuid) {
      const err = new Error('Missing puuid for this player. Re-save API key to repair tracked players.');
      err.status = 400;
      throw err;
    }

    try {
      const data = await request(
        `https://${normalizedPlatform}.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/${encodeURIComponent(targetPuuid)}`,
      );

      const participants = Array.isArray(data.participants) ? data.participants : [];
      const participantPuuids = participants.map((p) => String(p?.puuid || '')).filter(Boolean);
      const self = participants.find((p) => p?.puuid === targetPuuid) || null;
      const championId = self?.championId ?? null;
      const startMs = Number(data.gameStartTime || 0);
      const startedAt = Number.isFinite(startMs) && startMs > 0 ? new Date(startMs).toISOString() : null;

      let championName = null;
      if (championId !== null && championId !== undefined) {
        const map = await ensureChampionMap();
        championName = map[String(championId)] || `Champion #${championId}`;
      }

      return {
        inGame: true,
        gameId: data.gameId || null,
        platformId: data.platformId || null,
        encryptionKey: data.observers?.encryptionKey || null,
        gameStartTime: data.gameStartTime || null,
        startedAt,
        gameLength: data.gameLength || null,
        queueId: data.gameQueueConfigId || null,
        championId,
        championName: championName || 'Unknown',
        participantPuuids,
      };
    } catch (err) {
      if (err.status === 404) {
        return {
          inGame: false,
          gameId: null,
          championId: null,
          championName: null,
          gameStartTime: null,
          startedAt: null,
          gameLength: null,
          queueId: null,
          participantPuuids: [],
        };
      }
      throw err;
    }
  }

  async function getLatestMatchId({ regional, puuid }) {
    const regionalHost = String(regional || '').trim();
    const targetPuuid = String(puuid || '').trim();
    if (!regionalHost || !targetPuuid) {
      const err = new Error('Missing regional/puuid for this player. Re-save API key to repair tracked players.');
      err.status = 400;
      throw err;
    }

    try {
      const ids = await request(
        `https://${regionalHost}.api.riotgames.com/lol/match/v5/matches/by-puuid/${encodeURIComponent(targetPuuid)}/ids?start=0&count=1`,
      );
      if (!Array.isArray(ids) || ids.length === 0) return null;
      return ids[0];
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  async function getRecentWinRate({ regional, puuid, count = DEFAULT_RECENT_FORM_COUNT }) {
    const regionalHost = String(regional || '').trim();
    const targetPuuid = String(puuid || '').trim();
    const requestedCount = Math.max(1, Math.min(50, Number(count || DEFAULT_RECENT_FORM_COUNT)));
    if (!regionalHost || !targetPuuid) {
      const err = new Error('Missing regional/puuid for this player. Re-save API key to repair tracked players.');
      err.status = 400;
      throw err;
    }

    const ids = await request(
      `https://${regionalHost}.api.riotgames.com/lol/match/v5/matches/by-puuid/${encodeURIComponent(targetPuuid)}/ids?start=0&count=${requestedCount}`,
    );
    const matchIds = Array.isArray(ids) ? ids : [];
    if (matchIds.length === 0) {
      return {
        totalGames: 0,
        wins: 0,
        losses: 0,
        winRatePct: null,
        sampleSize: 0,
      };
    }

    let wins = 0;
    let losses = 0;
    let sampled = 0;

    for (const matchId of matchIds) {
      if (!matchId) continue;
      try {
        const data = await request(
          `https://${regionalHost}.api.riotgames.com/lol/match/v5/matches/${encodeURIComponent(matchId)}`,
        );
        const participants = Array.isArray(data?.info?.participants) ? data.info.participants : [];
        const me = participants.find((p) => p?.puuid === targetPuuid);
        if (!me || typeof me.win !== 'boolean') continue;
        sampled += 1;
        if (me.win) wins += 1;
        else losses += 1;
      } catch (err) {
        if (err?.status === 404) continue;
        throw err;
      }
    }

    return {
      totalGames: sampled,
      wins,
      losses,
      winRatePct: normalizeWinRate(wins, losses),
      sampleSize: sampled,
    };
  }

  async function getRankInfo({ platform, puuid, summonerId }) {
    const normalizedPlatform = normalizePlatform(platform);
    const targetPuuid = String(puuid || '').trim();
    const targetSummonerId = String(summonerId || '').trim();
    if (!targetPuuid && !targetSummonerId) {
      return {
        queueType: 'UNRANKED',
        queueLabel: 'UNRANKED',
        tier: 'UNRANKED',
        division: '',
        lp: 0,
        wins: 0,
        losses: 0,
        winRatePct: null,
        summary: 'UNRANKED',
      };
    }

    let entries = [];
    let lastError = null;

    if (targetPuuid) {
      try {
        const res = await request(
          `https://${normalizedPlatform}.api.riotgames.com/lol/league/v4/entries/by-puuid/${encodeURIComponent(targetPuuid)}`,
        );
        if (Array.isArray(res)) entries = res;
      } catch (err) {
        if (err?.status !== 404 && err?.status !== 400) lastError = err;
      }
    }

    if ((!entries || entries.length === 0) && targetSummonerId) {
      try {
        const res = await request(
          `https://${normalizedPlatform}.api.riotgames.com/lol/league/v4/entries/by-summoner/${encodeURIComponent(targetSummonerId)}`,
        );
        if (Array.isArray(res)) entries = res;
      } catch (err) {
        if (err?.status !== 404 && err?.status !== 400) lastError = err;
      }
    }

    if ((!entries || entries.length === 0) && lastError) {
      throw lastError;
    }

    const best = pickBestRankEntry(entries);
    if (!best) {
      return {
        queueType: 'UNRANKED',
        queueLabel: 'UNRANKED',
        tier: 'UNRANKED',
        division: '',
        lp: 0,
        wins: 0,
        losses: 0,
        winRatePct: null,
        summary: 'UNRANKED',
      };
    }

    return {
      ...best,
      summary: formatRankSummary(best),
    };
  }

  async function getMatchSummary({ regional, matchId, puuid }) {
    const regionalHost = String(regional || '').trim();
    const targetPuuid = String(puuid || '').trim();
    if (!regionalHost || !targetPuuid) {
      const err = new Error('Missing regional/puuid for this player. Re-save API key to repair tracked players.');
      err.status = 400;
      throw err;
    }

    const data = await request(
      `https://${regionalHost}.api.riotgames.com/lol/match/v5/matches/${encodeURIComponent(matchId)}`,
    );

    const info = data?.info || {};
    const participants = Array.isArray(info.participants) ? info.participants : [];
    const me = participants.find((p) => p?.puuid === targetPuuid) || null;

    if (!me) {
      throw new Error('Player not found in match payload');
    }

    const kills = Number(me.kills || 0);
    const deaths = Number(me.deaths || 0);
    const assists = Number(me.assists || 0);
    const line = normalizeLane(me.teamPosition || me.individualPosition || 'UNKNOWN');
    const durationSec = normalizeDurationSec(info.gameDuration);
    const durationMin = durationSec > 0 ? durationSec / 60 : 0;
    const totalCs = Number(me.totalMinionsKilled || 0) + Number(me.neutralMinionsKilled || 0);
    const csPerMin = durationMin > 0 ? totalCs / durationMin : 0;
    const teamKills = participants
      .filter((p) => Number(p.teamId || 0) === Number(me.teamId || 0))
      .reduce((sum, p) => sum + Number(p.kills || 0), 0);
    const killParticipationPct = teamKills > 0 ? ((kills + assists) / teamKills) * 100 : 0;
    const kdaRatio = deaths === 0 ? kills + assists : (kills + assists) / deaths;
    const perfScoreRaw = (kdaRatio * 1.8) + (killParticipationPct / 20) + (csPerMin / 2.5) + (me.win ? 1.0 : 0.4);
    const perfScore = Math.max(0, Math.min(10, perfScoreRaw));
    const startMs = Number(info.gameStartTimestamp || 0);
    const endMs = Number(info.gameEndTimestamp || 0);

    return {
      matchId,
      champion: me.championName || 'Unknown',
      result: me.win ? 'WIN' : 'LOSS',
      win: Boolean(me.win),
      kills,
      deaths,
      assists,
      kda: `${kills}/${deaths}/${assists}`,
      kdaRatio: round(kdaRatio, 2),
      position: line,
      line,
      queueId: info.queueId || null,
      gameMode: info.gameMode || null,
      startedAt: Number.isFinite(startMs) && startMs > 0 ? new Date(startMs).toISOString() : null,
      endedAt: Number.isFinite(endMs) && endMs > 0 ? new Date(endMs).toISOString() : null,
      durationSec,
      killParticipationPct: round(killParticipationPct, 1),
      teamKills,
      cs: totalCs,
      csPerMin: round(csPerMin, 1),
      perfScore: round(perfScore, 1),
    };
  }

  return {
    resolveSummonerByRiotId,
    getActiveGame,
    getLatestMatchId,
    getMatchSummary,
    getRankInfo,
    getRecentWinRate,
  };
}

module.exports = {
  createRiotApiClient,
};
