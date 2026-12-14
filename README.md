# dYm

**[English](README.md) | [中文](README_CN.md)**

> Cross-Platform Media Acquisition & Multimodal AI Video Analysis Workbench (`Electron` + `React 19` + `TypeScript`)

[![Release](https://img.shields.io/github/v/release/Everless321/dYm?color=2ea043&label=Release)](https://github.com/Everless321/dYm/releases)
[![CI](https://github.com/Everless321/dYm/actions/workflows/ci.yml/badge.svg)](https://github.com/Everless321/dYm/actions/workflows/ci.yml)
[![Build](https://github.com/Everless321/dYm/actions/workflows/build.yml/badge.svg)](https://github.com/Everless321/dYm/actions/workflows/build.yml)
[![Electron](https://img.shields.io/badge/Electron-39.x-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-19.x-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)

**dYm** is a local-first desktop media workbench and remote fleet system that unifies **multi-platform watermark-free media acquisition** (**Douyin**, **Bilibili**, and **Kuaishou**), a **map-reduce multimodal Vision LLM + Speech-to-Text (ASR) analysis pipeline**, **S3-compatible object storage tiering**, a **built-in LAN media server & standalone Next.js fleet admin console**, and an **event-driven JavaScript scripting engine**.

[**Official Docs & Scripting Reference**](https://dym.everless.app) · [**Releases & Nightly Builds**](https://github.com/Everless321/dYm/releases) · [**Contributing**](CONTRIBUTING.md) · [**Security Policy**](SECURITY.md) · [**Telegram**](https://t.me/+a02Yk5OY4gk1N2I1)

---

## Visual Overview

<p align="center">
  <img src="docs/public/screenshots/dashboard.png" alt="dYm Overview Dashboard" width="96%" />
</p>

<table>
  <tr>
    <td width="50%">
      <img src="docs/public/screenshots/browse.png" alt="Media Browser & AI Faceted Filtering" />
      <p align="center"><sub><b>Desktop Media Browser</b> — Faceted AI tag, rating & keyword search</sub></p>
    </td>
    <td width="50%">
      <img src="docs/public/screenshots/users.png" alt="Multi-Platform Creator Sync & Scheduling" />
      <p align="center"><sub><b>Creator Management</b> — Scheduled cron sync across Douyin, Bilibili & Kuaishou</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/public/screenshots/tags-edit.png" alt="AI Taxonomy & Tag Governance" />
      <p align="center"><sub><b>Taxonomy Governance</b> — Open & closed tag modes with alias normalization</sub></p>
    </td>
    <td width="50%">
      <img src="docs/public/screenshots/web-browse.png" alt="Built-in LAN Web Media Browser" />
      <p align="center"><sub><b>LAN & Mobile Web Console</b> — Byte-range streaming player on port 38595</sub></p>
    </td>
  </tr>
</table>

---

## System Architecture

```mermaid
flowchart TB
  subgraph UI["Clients & Control Surfaces"]
    Renderer["Desktop UI (React 19 + Radix/shadcn + CodeMirror 6 + xgplayer)"]
    LANWeb["Built-in LAN Web Player (:38595, RFC 7233 Byte-Range)"]
    NextPanel["Standalone Next.js 15 Fleet Admin Panel (:38600 / Docker)"]
  end

  subgraph Main["Electron Main Process (Node.js + SQLite)"]
    IPC["Typed Preload IPC Bridge & Sanitized *View DTOs"]
    Acquire["Multi-Platform Acquisition (polydl Douyin + Bilibili WBI + Kuaishou + dym-pool)"]
    Device["Hardware-Consistent DeviceProfile & SafeStorage Keychain"]
    AIPipeline["Map-Reduce Multimodal AI Pipeline (7 Vision Protocols + 3 ASR Protocols)"]
    Storage["S3-Compatible Object Storage Sync (SigV4, Grace-Day Pruning & 20 GB LRU Cache)"]
    Scripts["vm-Isolated JS Scripting Engine & Lifecycle Hooks"]
    DB[("Local SQLite (better-sqlite3)")]
  end

  Renderer <--> IPC
  IPC --> Acquire
  IPC --> AIPipeline
  IPC --> Storage
  IPC --> Scripts
  Acquire --> Device
  Acquire --> DB
  AIPipeline --> DB
  Storage <--> DB
  Scripts <--> DB
  LANWeb --> DB
  NextPanel <-->|"Outbound WebSocket (/agent) + RPC"| Main
```

---

## Core Capabilities

### 1. Map-Reduce Multimodal AI Video & Audio Analysis (`src/main/services/ai/`)

Understand thousands of short-form clips, image carousels, and multi-hour videos without manual review:

- **Adaptive Map-Reduce Pipeline (`pipeline.ts`, `plan.ts`)**:
  1. **Probe**: Inspects container duration and audio streams via bundled `ffprobe`.
  2. **Plan**: Short videos ($\le 60\text{s}$) and Douyin image carousels (`aweme_type = 68`) execute in a single pass; long videos are partitioned into configurable time windows (e.g., `90s` segments, with uniform sampling up to `maxMinutes` and optional mosaic frame grids for 10+ minute videos).
  3. **Transcribe & Extract**: Each window runs audio speech-to-text (with automatic `maxClipSeconds` slicing and cached transcript reuse across re-analysis runs) alongside scene-deduplicated keyframe extraction.
  4. **Segment & Reduce**: Multi-segment understandings are synthesized into a unified **Schema v2** JSON record with timestamped chapters, token accounting (`tokensIn`/`tokensOut`), and graceful vision-only fallback if transient ASR errors occur.
- **7 Supported Vision LLM Protocols (`src/shared/ai.ts`)**:
  - **OpenAI Responses API** (`/responses` — OpenAI `gpt-5.5-mini` / reasoning models with configurable `reasoning_effort`: `none` to `high`)
  - **OpenAI-Compatible Chat Completions** (`/chat/completions` — xAI Grok, DeepSeek, local **Ollama** `qwen2.5vl`, **LM Studio**)
  - **ChatGPT Subscription (`codex`)** — Browser OAuth login or one-click credential import from local Codex CLI
  - **Anthropic Messages API** — Claude models
  - **Google Gemini** — Native `generateContent` multimodal endpoint
  - **OpenCode Zen / Go** — Automatic per-model protocol routing with local OpenCode CLI key import
  - **SuperGrok Subscription (`grok`)** — Browser OAuth flow
- **3 Speech-to-Text (ASR) Protocols & 8 Presets (`src/main/services/ai/asr/`)**:
  - OpenAI `/audio/transcriptions` (OpenAI `gpt-4o-mini-transcribe` / `whisper-1`, Groq `whisper-large-v3-turbo`, Mistral `voxtral-mini-latest`, SiliconFlow `SenseVoiceSmall`, Zhipu `GLM-ASR`, StepFun `StepAudio`), OpenAI Chat Inline Audio (Alibaba DashScope `qwen3-asr-flash`), and Google Gemini Audio.
- **Structured Schema v2 Output (`src/shared/analysis.ts`)**:

| Field                           | Description                                                                                                                                          |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `summary` & `content`           | Concise 2–3 sentence overview plus a chronological narrative of visual actions and spoken dialogue                                                   |
| `tags`                          | Faceted, confidence-scored atomic tags (`{ name, facet, confidence }`) supporting **Open** discovery or **Closed** alias-mapped taxonomy enforcement |
| `category`                      | Hierarchical `{ primary, secondary }` classification                                                                                                 |
| `chapters`                      | Timestamped `{ start, end, title, summary, tags }` markers for instant long-video navigation                                                         |
| `subjects` & `setting`          | Structured people count, appearance/outfit attributes, indoor/outdoor location, place, and time of day                                               |
| `onScreenText` & `speechTopics` | OCR text extracted from frames alongside spoken topic clusters                                                                                       |
| `rating` & `flags`              | Overall `1–10` score with custom dimensions (`quality`, `appeal`), reasons, and boolean flags (`isAd`, `isRepost`, `hasWatermark`, `noSpeech`)       |

### 2. Multi-Platform Acquisition & Fingerprint Consistency

- **Douyin (`src/main/services/douyin/` + [`polydl`](https://www.npmjs.com/package/polydl))**:
  - Watermark-free video & photo-carousel downloads, creator feed cron sync, `list + ack` favorites synchronization (with automatic retry cap), and original-quality **FLV livestream recording**, remuxing, and Webcast danmaku capture.
  - **Hardware-Consistent `DeviceProfile` (`device.ts`)**: Binds a deterministic machine-derived profile (real Chromium major version, OS, screen geometry, CPU cores, `deviceMemory`, timezone) across Electron login windows, Sec-CH-UA client hints, in-page signature calls, and `polydl` API/CDN requests so session cookies never trigger environment-mismatch risk controls.
- **Bilibili (`src/main/services/bilibili/`)**:
  - Automatic **WBI** request signing (`wbi.ts`), creator space & BV parsing, multi-stream DASH video/audio selection, and lossless FFmpeg stream merging.
- **Kuaishou (`src/main/services/kuaishou/`)**:
  - Creator profile sync, risk-guard detection (`guard.ts`), and concurrent media downloading.
- **`dym-pool` Shared Download Pool (`src/main/services/pool/`)**:
  - Optional credit-based community cache lookup and contribution over Chromium's proxy-aware `net.fetch`.

### 3. S3-Compatible Cloud Tiering & LRU Media Cache (`src/main/services/storage/`)

- **Zero-Lock-In S3 Sync**: Connects to Cloudflare R2, AWS S3, MinIO, Backblaze B2, or any S3-compatible bucket using a lightweight custom **AWS SigV4** signer (`sigv4.ts`) and optional HTTP upload relay.
- **Verified Upload Queue & Smart Pruning**: Background worker verifies remote object sizes via `HEAD` before marking posts `synced`. Configurable `localPolicy` keeps either full local copies (`keep`) or automatically prunes local video binaries to cover thumbnails after `graceDays` (`covers`, default 3 days).
- **Transparent On-Demand Retrieval**: Cloud-only posts stream directly via presigned URLs (with HTTP `Range` seeking) and hydrate seamlessly into a bounded local LRU disk cache (`cacheGb`, default 20 GB) whenever needed by AI re-analysis or custom scripts.

### 4. Built-in LAN Web Player & Standalone Next.js Fleet Panel

- **LAN Media Browser (`src/main/services/web/server.ts`)**: Starts an instant HTTP feed & RFC 7233 `206 Partial Content` video player (default port `38595`) for browsing, tag/rating filtering, and triggering creator sync from any phone, tablet, or browser on your local network.
- **Remote Fleet Admin Panel (`src/panel/` & `panel/`)**: Desktop instances connect outbound via WebSocket (`/agent`) using revocable per-node keys—eliminating NAT/port-forwarding requirements on desktop machines. Run the lightweight embedded gateway or deploy the standalone **Next.js 15** management server (`panel/Dockerfile`, default port `38600`) with `HttpOnly` session auth, CSRF header guards, SSE live telemetry, and remote RPC control.

### 5. Event-Driven JavaScript Scripting Engine (`src/main/services/scripts/`)

- **In-App CodeMirror 6 IDE**: Create, edit, run, and inspect persistent JSONL logs (`<userData>/script-logs/`) directly inside dYm without restarting the app.
- **Lifecycle Hooks & Cron**: Attach scripts to `post.downloaded`, `post.analyzed`, `user.added`, or `live.converted` events (with one-click last-event replay), or schedule recurring jobs.
- **Capability-Scoped `ScriptApi`**: Evaluates scripts inside `vm.createContext` (`exports.meta` + `exports.run(api, event)`) with cooperative `AbortSignal` cancellation, database/download/Douyin helpers, and an explicit opt-in gate (`scripts_allow_shell`, disabled by default) for external CLI processes.
- Full API reference & cookbook: **[https://dym.everless.app](https://dym.everless.app)**.

---

## Tech Stack

| Layer                 | Technologies                                                                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Desktop Runtime**   | Electron 39, `electron-vite` 5, `electron-builder` 26, `electron-updater`                                                                            |
| **Desktop Frontend**  | React 19, TypeScript 5.9, Tailwind CSS 4, Radix UI / shadcn, Recharts, CodeMirror 6, xgplayer                                                        |
| **Fleet Admin Panel** | Next.js 15, React 19, `ws` WebSocket RPC Hub, Docker (`node:22-bookworm-slim`)                                                                       |
| **Storage & Media**   | `better-sqlite3` (local DB), static bundled `ffmpeg` / `ffprobe` (`scripts/download-ffmpeg.mjs`), custom S3 SigV4                                    |
| **Acquisition Core**  | [`polydl`](https://github.com/Everless321/PolyDL) (`^0.6.0`), native Bilibili WBI & Kuaishou adapters                                                |
| **Quality & Docs**    | Vitest 3 (26 test suites with Node 24 `node:sqlite`), ESLint 9, VitePress (`docs/`), GitHub Actions CI + Nightly Release + OpenAI Codex Issue Triage |

---

## Getting Started

### Option 1: Pre-built Installers

Download the latest stable release (`v3.4.0`) or rolling `nightly` pre-release from [**GitHub Releases**](https://github.com/Everless321/dYm/releases):

- **macOS**: Apple Silicon (`arm64`) and Intel (`x64`) `.dmg` / `.zip`
- **Windows**: `x64` NSIS Setup `.exe`
- **Linux**: `x64` `.AppImage` and `.deb`

> **macOS Gatekeeper Note**: Unsigned community builds may prompt _"dYm.app is damaged and can't be opened"_. Clear the quarantine attribute once after moving to `/Applications`:
>
> ```bash
> sudo xattr -cr /Applications/dYm.app/
> ```

### Option 2: Run from Source

Requires **Node.js 24+** and **npm 11+**:

```bash
git clone https://github.com/Everless321/dYm.git
cd dYm
npm ci
npm run dev
```

`npm run dev` automatically downloads platform static `ffmpeg`/`ffprobe` binaries into `resources/ffmpeg/` before starting Electron with hot reload.

---

## Development, Testing & Packaging

### Common Commands

```bash
npm run dev            # Fetch bundled FFmpeg + launch Electron in dev mode
npm run lint           # Run ESLint across TypeScript & React sources
npm run typecheck      # Run tsc --noEmit for both Node/Main and Web/Renderer configs
npm test               # Run all 26 Vitest unit & integration test suites
npm run format         # Format codebase with Prettier

# Documentation site (https://dym.everless.app)
npm run docs:dev       # Start local VitePress docs server
npm run docs:build     # Build static documentation site

# Standalone Next.js Fleet Admin Panel (default http://0.0.0.0:38600)
npm ci --prefix panel
npm run panel:build    # Build production Next.js admin server
npm run panel          # Launch standalone panel server
```

### Desktop Packaging

```bash
npm run build:mac      # Package macOS installer (.dmg / .zip)
npm run build:win      # Fetch Windows amd64 FFmpeg + package NSIS installer (.exe)
npm run build:linux    # Fetch Linux FFmpeg + package AppImage & .deb
npm run build:unpack   # Compile and pack unpacked app directory under dist/
```

### Docker Deployment (Standalone Fleet Admin Panel)

```bash
docker build -f panel/Dockerfile -t dym-panel .
docker run -d \
  --name dym-panel \
  -p 38600:38600 \
  -v dym-panel-data:/root/.dym-panel \
  -e PANEL_ADMIN_TOKEN="replace-with-strong-secret" \
  dym-panel
```

---

## Security & Data Privacy

- **Local-First Ownership**: All creator records, transcripts, AI tags, and job histories live in your local SQLite database (`<userData>/dym.db`).
- **OS Keychain Secret Sealing**: AI API keys, OAuth tokens, and S3 credentials are encrypted at rest via Electron `safeStorage` (`src/main/services/ai/secret.ts`) and never sent back to renderer views in plaintext.
- **Navigation & Deep-Link Guards**: Custom protocol redirects (`bytedance:`, `snssdk:`, `aweme:`) are blocked across all Electron `WebContents`.
- Please review [**SECURITY.md**](SECURITY.md) before exposing the LAN Web Browser or Remote Admin Panel across networks, enabling `api.shell` in custom scripts, or reporting a vulnerability.

---

## Contributing & License

Contributions, bug reports, and platform adapter improvements are welcome! See [**CONTRIBUTING.md**](CONTRIBUTING.md) for workspace setup and testing guidelines.

Licensed under the [**GNU General Public License v3.0 (GPL-3.0)**](LICENSE).

## Disclaimer

This software is provided strictly for personal learning, media archiving, and academic research. Users are solely responsible for complying with applicable local laws and third-party platform terms of service. All copyrights in downloaded media remain with their respective original creators.
