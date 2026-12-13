# Security Policy

## Supported Versions

Security fixes are applied to the latest stable `3.4.x` release line and the rolling `main` (`nightly`) branch.

| Version                 | Supported          |
| ----------------------- | ------------------ |
| `3.4.x` (latest stable) | :white_check_mark: |
| `main` (`nightly`)      | :white_check_mark: |
| `< 3.4.0`               | :x:                |

---

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub Issues.**

If you discover a vulnerability in `dYm`—such as remote code execution, credential leakage across IPC/HTTP boundaries, path traversal in the media server, authentication bypass in the Web Admin Panel, or sandbox escape affecting untrusted inputs—please report it privately:

1. **Preferred**: Use [GitHub Private Vulnerability Reporting](https://github.com/Everless321/dYm/security/advisories/new) on the repository.
2. **Alternative**: Contact the maintainer at `32999518+Everless321@users.noreply.github.com` with `[SECURITY] dYm` in the subject line.

Please include:

- Affected version / commit SHA and operating system
- Component involved (e.g., `src/panel/server.ts`, `src/main/services/web/server.ts`, `src/main/services/scripts/`)
- Minimal reproduction steps or proof-of-concept
- Potential impact and any suggested remediation

You can expect an initial acknowledgement within **72 hours** and coordinated status updates as a fix is prepared and released.

---

## Security Architecture & Operational Boundaries

Because `dYm` handles platform session cookies, AI/cloud API keys, LAN/remote HTTP services, and user-authored automation scripts, users and contributors should understand its security boundaries:

### 1. At-Rest Credential & Cookie Storage (`src/main/services/ai/secret.ts`)

- **OS Keychain Encryption**: AI provider keys, Codex/Grok OAuth credentials, ASR provider keys, and S3 Secret Access Keys / upload relay tokens are encrypted before being stored in SQLite via Electron's `safeStorage` (`sealSecret` / `openSecret`, backed by macOS Keychain, Windows DPAPI, or Linux Secret Service / KWallet) with an `enc:` prefix.
- **Renderer Isolation**: Renderer IPC endpoints only expose sanitized `*View` objects (`hasCredential: boolean`) and never return plaintext API keys or secret tokens to the UI.
- **Linux Keyring Fallback & Platform Cookies**: On headless Linux setups without an active secret service daemon, `safeStorage` falls back to `plain:` storage. Platform cookies (Douyin / Bilibili / Kuaishou) and local SQLite metadata reside inside your OS user data directory (`app.getPath('userData')`). Treat your `<userData>` folder with the same filesystem permissions as a browser profile, and never share `dym.db` publicly.

### 2. Network Services: Built-in LAN Browser vs. Remote Admin Panel

`dYm` provides two distinct HTTP surfaces with different threat models:

- **Built-in LAN Media Browser (`src/main/services/web/server.ts`, default `0.0.0.0:38595`)**:
  - Designed strictly for **trusted local / home LAN** media playback and feed browsing without login prompts.
  - Media streaming (`/media`) validates decoded paths via `isPathInDownloadRoot()` and static asset resolution enforces directory containment (`resolve(assetRoot)`) to block path traversal.
  - **Do not port-forward or expose port `38595` to the public internet.**
- **Remote Fleet Admin Panel (`src/panel/server.ts` & `panel/server.ts`, default port `38600`)**:
  - Designed for authenticated remote management across one or more desktop `dYm` nodes connected over outbound WebSocket (`/agent`).
  - Uses constant-time token comparison (`secretsEqual`), `HttpOnly; SameSite=Lax` session cookies, a required custom header (`X-Panel-Request`) on mutating `POST` requests to mitigate cross-site request forgery, revocable per-node agent keys, and a strict RPC method allowlist (`isPanelMethod`).
  - Auto-generated admin tokens are written to `~/.dym-panel/admin-token.txt` with `0600` permissions. When deploying `panel/` outside localhost, always terminate **HTTPS/TLS** in front of it (e.g., via Caddy, Nginx, or Cloudflare Tunnel).

### 3. Custom JavaScript Scripting & Shell Gate (`src/main/services/scripts/`)

- **Capability-Scoped Execution**: Scripts in `<userData>/scripts/*.js` are evaluated in a dedicated `vm.createContext` CommonJS wrapper (`loader.ts`) without `require` or direct `process` globals; scripts interact with the application through the injected `run(api, event)` object.
- **Trust Boundary**: Node.js's built-in `vm` module prevents accidental global pollution, **not** determined adversarial sandbox escapes. Furthermore, `api` intentionally grants access to your local `dYm` database, download directory, and configured Douyin requests. **Only run custom `.js` scripts that you wrote or thoroughly audited yourself.**
- **Local Command Execution (`api.shell`)**: Spawning arbitrary local OS processes (`api.shell.run` / `api.shell.exec` in `shell-api.ts`) is **disabled by default** (`scripts_allow_shell !== 'true'`). Enable it in _Settings → System_ only when you explicitly need external CLI workflows (e.g., custom Python/FFmpeg post-processors).

### 4. BrowserWindow Protocol Hardening (`src/main/utils/block-protocols.ts`)

- All Electron `WebContents` attach navigation and popup guards blocking platform deep-link schemes (`bytedance:`, `snssdk:`, `aweme:`) across `will-navigate`, `will-frame-navigate`, and `setWindowOpenHandler`. External browser launches are restricted to `http:`, `https:`, and `mailto:`.

### 5. Local HTTPS Proxy / MITM Compatibility (`src/main/index.ts`)

- Many desktop users run local traffic inspection / proxy tools (such as Surge or Clash with MITM TLS decryption) whose self-signed root CAs are not trusted by Node.js's bundled Undici root store. To prevent `SELF_SIGNED_CERT_IN_CHAIN` failures during platform API calls, the main process sets `NODE_TLS_REJECT_UNAUTHORIZED = '0'` for Node-level `fetch`. Avoid running `dYm` on untrusted public Wi-Fi without a trusted VPN/proxy tunnel.
