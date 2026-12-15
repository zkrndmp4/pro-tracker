# Riot API Pro Tracker

Electron app that tracks LoL players with Riot official APIs (no OP.GG scraping).

## Features

- Add/remove players by Riot ID (`gameName#tagLine`) + platform
- Track live status via `spectator-v5`
- Detect game end via `match-v5` and show result (win/loss, champion, KDA)
- Desktop notifications for:
  - game start
  - game end
- Riot API key is entered and saved from the Settings UI

## Run

```bash
cd /Users/nkyungmi/Documents/tracker/riot-api-tracker
npm install
npm start
```

## Riot API key

1. Get a key from Riot Developer Portal.
2. Open app Settings and paste key in `Riot API Key`.
3. Click `Save API Key`.

Note:
- Development keys may expire frequently (often every 24 hours).
- If key is expired, status updates will show error until a new key is saved.

## Supported platform codes

`br1, eun1, euw1, jp1, kr, la1, la2, na1, oc1, ru, tr1, me1, sg2, tw2, vn2, th2, ph2`
