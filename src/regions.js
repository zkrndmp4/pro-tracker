const PLATFORM_TO_REGIONAL = {
  br1: 'americas',
  la1: 'americas',
  la2: 'americas',
  na1: 'americas',
  oc1: 'americas',
  kr: 'asia',
  jp1: 'asia',
  eun1: 'europe',
  euw1: 'europe',
  tr1: 'europe',
  ru: 'europe',
  me1: 'europe',
  sg2: 'sea',
  tw2: 'sea',
  vn2: 'sea',
  th2: 'sea',
  ph2: 'sea',
};

const PLATFORMS = Object.keys(PLATFORM_TO_REGIONAL);

function normalizePlatform(platform) {
  const normalized = String(platform || '').trim().toLowerCase();
  if (!PLATFORM_TO_REGIONAL[normalized]) {
    throw new Error(`Unsupported platform: ${platform}`);
  }
  return normalized;
}

function getRegionalByPlatform(platform) {
  const normalized = normalizePlatform(platform);
  return PLATFORM_TO_REGIONAL[normalized];
}

module.exports = {
  PLATFORMS,
  normalizePlatform,
  getRegionalByPlatform,
};
