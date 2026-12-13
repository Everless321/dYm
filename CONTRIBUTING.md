# Contributing to dYm

Thank you for your interest in contributing to **dYm**! Whether you are fixing a platform protocol edge case, improving the multimodal AI analysis pipeline, adding tests, or refining documentation, contributions in both English and Chinese are welcome.

By participating in this repository, you agree to abide by our [Code of Conduct](CODE_OF_CONDUCT.md). For security-sensitive issues, please follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

---

## Development Environment

### Prerequisites

- **Node.js 24+** and **npm 11+**
  - Node 24+ is required both for `package-lock.json` compatibility (npm 11) and for Node's built-in `node:sqlite` (`DatabaseSync`), which powers Vitest database unit tests without conflicting with Electron's native `better-sqlite3` ABI.
- **Git**
- **Platform build toolchain** (only needed if compiling native modules for Electron packaging on macOS/Windows/Linux).

### Local Setup

```bash
git clone https://github.com/Everless321/dYm.git
cd dYm
npm ci
npm run dev
```

`npm run dev` automatically normalizes UTF-8 console encoding (`scripts/console-utf8.mjs`), fetches the platform-appropriate static `ffmpeg` and `ffprobe` binaries into `resources/ffmpeg/` (`npm run ffmpeg:fetch`), and launches `electron-vite dev` with HMR.

---

## Architecture & Workspace Layout

```text
dYm/
├── src/
│   ├── main/                 # Electron main process (Node.js + SQLite + services)
│   │   ├── database/         # SQLite schemas, migrations, analysis jobs, storage queue
│   │   ├── ipc/              # Typed ipcMain handlers exposed to preload
│   │   ├── services/
│   │   │   ├── ai/           # Vision LLM & ASR map-reduce pipeline, OAuth/API clients, safeStorage
│   │   │   ├── bilibili/     # Bilibili WBI signing, stream selection & FFmpeg muxing
│   │   │   ├── douyin/       # Douyin client, DeviceProfile fingerprint sync, cookie & risk guards
│   │   │   ├── kuaishou/     # Kuaishou creator feed & download adapter
│   │   │   ├── download/     # Task queue, creator syncer, favorites list+ack sync
│   │   │   ├── live/         # FLV livestream recorder, remuxer & danmaku recorder
│   │   │   ├── panel/        # Outbound WebSocket node agent for Remote Admin Panel
│   │   │   ├── pool/         # dym-pool shared download pool client
│   │   │   ├── scripts/      # vm-isolated CommonJS scripting engine & lifecycle hooks
│   │   │   ├── storage/      # S3-compatible SigV4 client, background uploader, LRU cache & pruning
│   │   │   └── web/          # Built-in LAN HTTP media feed & byte-range player (port 38595)
│   │   └── utils/            # Custom protocol guards, FFmpeg resolver, concurrency helpers
│   ├── preload/              # Restricted window.api bridge between main and renderer
│   ├── renderer/             # React 19 + Tailwind CSS 4 + Radix UI / shadcn desktop UI
│   ├── panel/                # Embedded/reusable Panel HTTP + WebSocket hub (/agent) & RPC router
│   └── shared/               # Process-agnostic TypeScript types & defaults (ai, analysis, panel, storage)
├── panel/                    # Standalone Dockerizable Next.js 15 Fleet Admin Panel (port 38600)
├── docs/                     # VitePress documentation site deployed to https://dym.everless.app
└── scripts/                  # Static FFmpeg downloader & developer utilities
```

### Key Architectural Boundaries

1. **Cross-Process Type Contracts (`src/shared/`)**: Shared types, protocol definitions, and default settings belong in `src/shared/` so `main`, `preload`, `renderer`, and `panel` never drift out of sync.
2. **Never Leak Raw Secrets to Renderer**: Main-process services encrypt secrets via `sealSecret()` / `openSecret()` (`src/main/services/ai/secret.ts`) and return sanitized `*View` DTOs (e.g., `AiProviderView`, `AsrProviderView`, `StorageConfigView`) containing boolean `hasCredential` flags rather than raw API keys or tokens.
3. **Database Unit Testing (`node:sqlite` Adapter)**: `better-sqlite3` is compiled against Electron's ABI during `postinstall`. Unit tests under Vitest run in standard Node.js and mock `./connection` with an thin `node:sqlite` `DatabaseSync` adapter (see `src/main/database/storage.test.ts`) so real SQL schemas and queries run against an in-memory SQLite engine.

---

## Verification Commands

Before submitting a Pull Request, run the verification suite matching `.github/workflows/ci.yml`:

```bash
# 1. Typecheck both Electron/Node (tsconfig.node.json) and Renderer (tsconfig.web.json) & build bundles
npm run typecheck
npm run build

# 2. Run all 26 Vitest unit & integration test suites (170+ tests)
npm test

# 3. Lint modified files with ESLint
npx eslint src/path/to/modified-file.ts

# 4. Verify VitePress documentation builds cleanly (if touching docs/)
npm run docs:build

# 5. Verify standalone Next.js Admin Panel builds cleanly (if touching src/panel/ or panel/)
npm ci --prefix panel && npm run panel:build
```

### Optional S3 Object Storage E2E Tests

`src/main/services/storage/client.e2e.test.ts` is skipped by default during `npm test` so CI and offline contributors do not need cloud credentials. To run it against a real Cloudflare R2 / S3 / MinIO test bucket (writes only under `_dym-selftest/` and cleans up automatically):

```bash
STORAGE_E2E_ENV=/path/to/r2.env npx vitest run src/main/services/storage/client.e2e.test.ts
```

---

## Pull Request Guidelines

- **Focused Changes**: Keep each PR scoped to one logical bug fix or feature. Avoid mixing unrelated formatting churn with behavioral changes.
- **Formatting**: Run `npm run format` (Prettier — single quotes, no semicolons, 100-column print width as configured in `.prettierrc.yaml`).
- **Tests**: Bug fixes in protocol parsing, signing (`wbi.ts`, `sigv4.ts`), storage state machines, or panel RPC should include a focused Vitest regression test alongside the module (`*.test.ts`).
- **Commit Style**: Follow Conventional Commits (`feat(ai): ...`, `fix(storage): ...`, `docs: ...`, `test(bilibili): ...`). Both English and concise Chinese commit messages are accepted in project history.
- **Licensing**: By submitting a contribution, you agree that your work will be licensed under the repository's [GNU General Public License v3.0](LICENSE).
