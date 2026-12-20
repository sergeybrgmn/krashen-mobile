# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Krashen is an interactive podcast learning app built with React Native / Expo (SDK 54). Users browse podcasts, listen to episodes with real-time transcript display, tap words for explanations/translations, and ask spoken questions that get AI-generated answers.


## Commands

```bash
npx expo start          # Start dev server (or: npm start)
npx expo start --ios    # Start on iOS simulator (or: npm run ios)
npx expo start --web    # Start web version (or: npm run web)
npm run lint            # ESLint via expo lint
```

No test framework is configured yet.

## Architecture

### Routing & Navigation

Uses **expo-router** with file-based routing. The `app/` directory defines routes:

- `app/_layout.tsx` — Root layout (Stack navigator with ThemeProvider)
- `app/(tabs)/_layout.tsx` — Tab navigator (Home, Explore tabs)
- `app/(tabs)/index.tsx` — Home screen
- `app/(tabs)/explore.tsx` — Explore screen
- `app/modal.tsx` — Modal screen

### Target App Structure (from spec)

Three screens to be built:
1. **Home** — Podcast browsing, language filter, episode selection
2. **Player** — Audio playback, transcript, voice questions, word explanations
3. **About** — Static markdown help page

### Key Conventions

- **Path alias**: `@/*` maps to project root (configured in `tsconfig.json`)
- **TypeScript**: Strict mode enabled, extends `expo/tsconfig.base`
- **Component naming**: kebab-case filenames (e.g., `themed-text.tsx`, `haptic-tab.tsx`)
- **Theme system**: `constants/theme.ts` exports `Colors` (light/dark) and `Fonts` (platform-specific font families)
- **Hooks**: Custom hooks in `hooks/` — `use-color-scheme`, `use-theme-color`
- **New Architecture**: Enabled (`newArchEnabled: true` in app.json)
- **React Compiler**: Enabled (`reactCompiler: true` experiment in app.json)
- **Typed Routes**: Enabled (`typedRoutes: true` experiment in app.json)

### Backend API

Base URL configurable via `EXPO_PUBLIC_API_BASE_URL` (default: `https://pregunta.app`).

Fallback route: on match days Spanish ISPs block krashen.app's Cloudflare addresses, so while the primary is unreachable every API call goes to a relay that forwards `/api/*` unchanged: `EXPO_PUBLIC_API_FALLBACK_BASE_URL`, by default `https://alt.krashen.app` when the primary is exactly `https://krashen.app`, otherwise none (no relay, no probes). `services/api-route.ts` decides the route by probing `GET /api/health` (at launch, on return to the foreground after 5 min, after a network-level failure, every 10 min while on the relay) and owns the base: build URLs from `apiBase()` and send through `apiFetch()`, never from a constant. Requests never wait for a probe unless they already failed. See `code_tasks/api_fallback.md`.

Endpoints:

| Method | Path | Auth |
|--------|------|------|
| GET | `/api/podcasts` | No |
| GET | `/api/podcast/{id}/episodes` | No |
| GET | `/api/episode/{id}/data?target_language={lang}` | No |
| GET | `/api/episode/{id}/questions` | Bearer JWT (Clerk) — no longer used by the app; kept for installed builds |
| GET | `/api/episode/{id}/conversations` | Bearer JWT (Clerk) — the discussions in an episode, for History; see `code_tasks/discussions_and_listen.md` |
| POST | `/api/ask` | Bearer JWT (Clerk) — no longer used by the app; kept for installed builds |
| POST | `/api/ask/stream` | Bearer JWT (Clerk) — the answer as server-sent events, see `code_tasks/streaming_answers.md`; with `conversation_id` the question is a follow-up |
| GET | `/api/questions/{id}/speech` | Bearer JWT (Clerk), Pro only — an answer read aloud (MP3), played by `hooks/use-answer-speech.ts` with the header on the player's own requests; shown only when `/api/me` says `speech_enabled: true`. See `code_tasks/discussions_and_listen.md` |
| POST | `/api/episode/{id}/audio-sync` | Bearer JWT (Clerk) — how the copy of the audio the player pinned lines up with the transcript (shift steps); any error or non-`aligned` status means no shift. See `code_tasks/transcript_sync.md`, `services/audio-sync.ts` |
| POST | `/api/demo/episode/{id}/audio-sync` | No — the same for guests, demo episodes only |
| GET/PUT | `/api/episode/{id}/progress` | Bearer JWT (Clerk) — playback progress; `transcript_position` (additive) is the position in transcript time |
| POST | `/api/imports/podcasts` | Bearer JWT (Clerk), Pro — open a show found in Apple's directory (`apple_id`); the first page of its episodes. See `code_tasks/user_imports.md` |
| GET | `/api/imports/podcasts/{id}/episodes` | Bearer JWT (Clerk), Pro — every episode of a show, with what adding each costs |
| GET | `/api/imports/quote` | Bearer JWT (Clerk), Pro — the price (minutes) and the wait of adding one episode |
| GET/POST | `/api/imports` | Bearer JWT (Clerk) — the caller's imports (polled by `hooks/use-imports.tsx`) / add an episode |
| POST | `/api/imports/{id}/dismiss` | Bearer JWT (Clerk) — hide an import from the list |
| PUT/DELETE | `/api/me/push-token` | Bearer JWT (Clerk) — register this device's Expo push token / drop it on sign-out (`services/push.ts`) |

### Auth

Clerk via `@clerk/clerk-expo`. Key: `EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY`. Auth is required upfront before accessing any app content.

### Target Design

Dark mode only. Primary accent: `#06b6d4` (cyan). Secondary accent: `#f97316` (orange). See spec section 9 for full color palette and component sizing.
