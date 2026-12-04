# Playback test: can the phone play speech that is still being generated?

Step 0 of `code_tasks/discussions_and_listen.md`. The question was how Part 2 plays an answer:

- **Path A, stream**: the speech URL goes straight to the player, which starts on the first bytes;
- **Path B, download**: the app downloads the whole file, then plays it from disk.

The throwaway code is on the `spike/tts-stream-playback` branches, not merged:

- `krashen-backend` `scripts/spike_tts_stream_server.py`, with the raw logs in `scripts/spike_logs/`;
- `krashen-mobile` `app/spike-tts.tsx`.

## Decision (2026-12-04)

**Path A, stream, on both platforms.** Sergey asked for the quickest route to testing the real feature. Streaming was the recommendation he was given.

**iOS:** streaming was chosen although the decision rule was not met.

- **The rule:** audio within 2.5 s of the tap in at least 9 plays of 10.
- **`/live.mp3` missed it:** 5 of 10, median 2.5 s. `/paced.mp3` met it (9 of 10).
- **Download-first starts later and was less reliable:**
  - it started at 4.3–4.7 s on `/paced.mp3`, whose generation ends at 4 s;
  - real generation of a one-paragraph answer ends at 4.4–6.0 s, so for real it would start at about 5–6.5 s;
  - 1 of 5 downloaded plays stopped halfway.
- **Streaming had no failures:** no stalls, and every play reached its end.

**Android: not run yet** (deferred by Sergey). Streaming for now. Part 2's device checks on the Android phone confirm it; the spec's step 3 can still be run.

The choice sits in one function in `hooks/use-answer-speech.ts`, so switching a platform to download-first is a one-line change.

## Results

The answer was 81 words of English quoting Spanish, read by `gpt-4o-mini-tts` (voice coral, the backend spec's instruction sentence): 35.2 s of audio, 128 kbps.

- **Routes:**
  - `/live.mp3` generates it fresh, chunked, with no `Content-Length`;
  - `/paced.mp3` sends the saved file chunked: nothing for 1.0 s, then spread over 3 s;
  - `/whole.mp3` sends the saved file with `Content-Length` and `Range` support;
  - B downloads `/paced.mp3`, then plays the local file.
- **Tap to audible** is from the tap to the first status with `playing` true and `currentTime > 0`.

| Platform, network | Route | Plays | Tap to audible: median (min–max) | ≤ 2.5 s | Stalls > 0.5 s | Played to the end |
|---|---|---|---|---|---|---|
| iOS simulator (iPhone 17 Pro, iOS 26.2), localhost | live | 5 | 1.88 s (1.66–2.28) | 5/5 | 0 | 5/5 |
| | paced | 5 | 1.56 s (1.52–1.60) | 5/5 | 0 | 5/5 |
| | whole | 5 | 0.23 s (0.22–0.24) | 5/5 | 0 | 5/5 |
| | B: download | 5 | 4.16 s (4.15–4.17) | 0/5 | 0 | 5/5 |
| **iPhone 15 (iOS 27.2.1), Wi-Fi, Cloudflare tunnel** | **live** | 10 | **2.52 s (2.34–4.84)** | **5/10** | 0 | 10/10 |
| | paced | 10 | 2.05 s (1.98–2.59) | 9/10 | 0 | 10/10 |
| | whole | 5 | 0.47 s (0.40–0.73) | 5/5 | 0 | 5/5 |
| | B: download | 5 | 4.36 s (4.30–4.71) | 0/5 | 0 | 4/5 |
| Android (Samsung) | — | not run | | | | |

## Observations

- **AVPlayer makes two requests per streamed play.**
  - The first carries `Range: bytes=0-1`. It gets the chunked `200`, reads a few KB, and closes.
  - The second has no `Range` and reads to the end.
  - With the real endpoint, the second request arrives while generation is still running, so it is served by `tail()`. This is why the backend generates once per answer and doesn't tie the job to a request.
- **Every request from the app carried the `Authorization` header.** None was refused.
- **Cloudflare streams chunked audio without buffering.** Through the tunnel, the first byte came at 1.1 s, and a request cut at 2.5 s had received about half the file.
- **iOS waits longer on the real stream than on the paced file.**
  - The extra half second against `/paced.mp3` comes from real TTS's variable first byte (0.5–1.6 s) and the extra round trip of the probe request.
  - The slowest play (4.8 s) was the first of the run. On the simulator, one early play also waited for the whole stream (`toMinimizeStalls`). Watch for it in Part 2.
- **The download that stopped:** the local file had loaded and played to 18.1 s, then the player reported `paused` without a tap. That looks like an audio interruption on the phone, not something download-first does.
- **expo-audio quirks:**
  - On iOS a streamed play has no duration (NaN), so `currentTime` at `didJustFinish` is NaN; use the last polled position.
  - iOS reports `didJustFinish` only in the event, while Android keeps it in the polled status.
  - There is no error event: iOS reports `playbackState: "failed"`.
- **The audio-session checks (step 4) were not run** (deferred by Sergey):
  - pause and resume mid-speech;
  - locking the screen during speech;
  - the lock screen still showing the episode;
  - the episode playing normally afterwards.

  Part 2's device checks cover the same ground on the real feature. If the episode or its lock screen misbehaves after speech pauses or ends, the likely fix is `keepAudioSessionActive: true` on the speech player: expo-audio's default releases the iOS session 0.1 s after a pause.
