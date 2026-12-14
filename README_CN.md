# dYm

**[English](README.md) | [中文](README_CN.md)**

> 跨平台多源媒体采集与多模态 AI 视频分析工作台（`Electron` + `React 19` + `TypeScript`）

[![Release](https://img.shields.io/github/v/release/Everless321/dYm?color=2ea043&label=Release)](https://github.com/Everless321/dYm/releases)
[![CI](https://github.com/Everless321/dYm/actions/workflows/ci.yml/badge.svg)](https://github.com/Everless321/dYm/actions/workflows/ci.yml)
[![Build](https://github.com/Everless321/dYm/actions/workflows/build.yml/badge.svg)](https://github.com/Everless321/dYm/actions/workflows/build.yml)
[![Electron](https://img.shields.io/badge/Electron-39.x-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-19.x-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](LICENSE)

**dYm** 是一款本地优先（Local-First）的桌面媒体管理与多节点协同系统，集成了**多平台无水印下载与直播录制**（**抖音**、**B 站**、**快手**）、**Map-Reduce 多模态视觉大模型 + 语音转写（ASR）分析流水线**、**S3 兼容对象存储云端分层与本地 LRU 缓存**、**内置局域网流媒体网页端与可独立 Docker 部署的 Next.js 远程管理面板**，以及**事件驱动的 JavaScript 自定义脚本引擎**。

[**官方文档与脚本 API**](https://dym.everless.app) · [**版本下载（含每日 Nightly）**](https://github.com/Everless321/dYm/releases) · [**贡献指南**](CONTRIBUTING.md) · [**安全策略**](SECURITY.md) · [**Telegram 群组**](https://t.me/+a02Yk5OY4gk1N2I1) · [**Linux.do**](https://linux.do/u/everless/)

---

## 界面预览

<p align="center">
  <img src="docs/public/screenshots/dashboard.png" alt="dYm 数据概览仪表盘" width="96%" />
</p>

<table>
  <tr>
    <td width="50%">
      <img src="docs/public/screenshots/browse.png" alt="桌面媒体浏览与多维 AI 标签筛选" />
      <p align="center"><sub><b>媒体库浏览</b> — 按分面 AI 标签、质量评分、关键词极速检索</sub></p>
    </td>
    <td width="50%">
      <img src="docs/public/screenshots/users.png" alt="多平台创作者管理与定时同步" />
      <p align="center"><sub><b>创作者管理</b> — 抖音 / B 站 / 快手定时 Cron 同步与监控</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/public/screenshots/tags-edit.png" alt="AI 标签体系治理与别名归一" />
      <p align="center"><sub><b>标签体系治理</b> — 支持开放探索（Open）与受控词表（Closed）模式</sub></p>
    </td>
    <td width="50%">
      <img src="docs/public/screenshots/web-browse.png" alt="内置局域网 Web 浏览与播放器" />
      <p align="center"><sub><b>局域网网页端</b> — 手机/平板免安装流式播放（默认端口 38595）</sub></p>
    </td>
  </tr>
</table>

---

## 系统架构

```mermaid
flowchart TB
  subgraph UI["交互与控制端"]
    Renderer["桌面端界面 (React 19 + Radix/shadcn + CodeMirror 6 + xgplayer)"]
    LANWeb["内置局域网网页播放器 (:38595, RFC 7233 分段流媒体)"]
    NextPanel["独立 Next.js 15 多节点管理面板 (:38600 / Docker)"]
  end

  subgraph Main["Electron 主进程 (Node.js + SQLite)"]
    IPC["类型化 Preload IPC 桥接 & 脱敏 *View DTO"]
    Acquire["多平台采集核心 (polydl 抖音 + B 站 WBI + 快手 + dym-pool 共享池)"]
    Device["真机一致 DeviceProfile 指纹 & safeStorage 钥匙串加密"]
    AIPipeline["Map-Reduce 多模态 AI 流水线 (7 种视觉协议 + 3 种语音转写协议)"]
    Storage["S3 兼容对象存储同步 (SigV4 签名、保留期清理 & 20 GB 本地 LRU 缓存)"]
    Scripts["vm 隔离 JS 脚本引擎 & 生命周期事件钩子"]
    DB[("本地 SQLite (better-sqlite3)")]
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
  NextPanel <-->|"反向 WebSocket (/agent) + RPC"| Main
```

---

## 核心特性

### 1. Map-Reduce 多模态 AI 视频与语音分析（`src/main/services/ai/`）

结合画面抽帧、语音转写与作品文案，自动深度理解短视频、图文作品与长视频：

- **自适应 Map-Reduce 分析流水线（`pipeline.ts`、`plan.ts`）**：
  1. **媒体探测**：通过内置 `ffprobe` 检测时长与音轨信息。
  2. **分段规划**：短视频（$\le 60$ 秒）与抖音图文集（`aweme_type = 68`）单次直出；长视频自动切分为时间窗口（如每段 `90` 秒、超长视频全片均匀采样、10 分钟以上自动启用拼图网格 `mosaic` 节省 Token）。
  3. **转写与场景抽帧**：每段并行执行语音转写（超长音频按 `maxClipSeconds` 自动切片，重分析时自动复用已落库字幕）与场景去重抽帧。
  4. **分段理解与全局汇总**：多段理解结果经 Reduce 汇总为统一的 **Schema v2** 结构化档案，记录时间轴章节与精确 Token 用量（`tokensIn`/`tokensOut`）；若语音转写偶发抖动，自动无感降级为纯画面分析。
- **支持 7 类多模态推理协议（`src/shared/ai.ts`）**：
  - **OpenAI Responses API**（`/responses` — OpenAI 官方 `gpt-5.5-mini` 等推理模型，支持 `none` 至 `high` 推理深度配置）
  - **OpenAI 兼容 Chat Completions**（`/chat/completions` — xAI Grok、DeepSeek、本地 **Ollama** `qwen2.5vl`、**LM Studio**）
  - **ChatGPT 订阅（`codex`）** — 浏览器 OAuth 授权登录，或一键导入本机 Codex CLI 登录态，免 API Key
  - **Anthropic Messages API** — Claude 官方及兼容接口
  - **Google Gemini** — 官方 `generateContent` 接口
  - **OpenCode Zen / Go** — 单一 Key 按模型自动路由协议，支持从本机 OpenCode CLI 一键导入
  - **SuperGrok 订阅（`grok`）** — 浏览器 xAI OAuth 授权登录
- **支持 3 类语音转写（ASR）协议与 8 大预设（`src/main/services/ai/asr/`）**：
  - 内置硅基流动 `SenseVoiceSmall`、阿里百炼 `Qwen3-ASR`、智谱 `GLM-ASR`、阶跃星辰 `StepAudio`、OpenAI `gpt-4o-mini-transcribe` / `whisper-1`、Groq `whisper-large-v3-turbo`、Mistral `voxtral-mini-latest` 及 Google Gemini 音频理解，拥有独立 RPM 限流器。
- **Schema v2 结构化提取字段（`src/shared/analysis.ts`）**：

| 字段                            | 说明                                                                                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `summary` & `content`           | 2–3 句核心摘要 + 按时间顺序展开的数百字画面与口播详述                                                                                   |
| `tags`                          | 带分面与置信度的原子化标签（`{ name, facet, confidence }`），支持 **Open**（自由扩展）与 **Closed**（仅保留标签库及别名）双模式         |
| `category`                      | `{ primary, secondary }` 二级内容分类                                                                                                   |
| `chapters`                      | 长视频时间轴章节 `{ start, end, title, summary, tags }`，支持按段定位跳转                                                               |
| `subjects` & `setting`          | 人物数量、外貌穿搭特征、室内/室外、具体场景地点与时间段                                                                                 |
| `onScreenText` & `speechTopics` | 画面 OCR 文字提取 + 口播/对话核心话题提炼                                                                                               |
| `rating` & `flags`              | `1–10` 综合质量分与多维评分（`quality`、`appeal` 等）+ 识别标记（广告 `isAd`、搬运 `isRepost`、水印 `hasWatermark`、无口播 `noSpeech`） |

### 2. 多平台采集与真机指纹一致性

- **抖音（`src/main/services/douyin/` + [`polydl`](https://www.npmjs.com/package/polydl)）**：
  - 无水印视频/实况图集下载、作者主页定时同步、`list + ack` 确认式收藏夹同步（连续失败 3 次自动熔断），以及内置 FFmpeg **原画 FLV 直播自动录制、转封装与弹幕采集**。
  - **单机一致 `DeviceProfile` 指纹（`device.ts`）**：按宿主机真实 Chromium 内核主版本、系统平台、屏幕分辨率、CPU 核数与内存派生唯一设备指纹，统一贯穿 Electron 登录窗口、Sec-CH-UA 请求头、页内签名与 `polydl` 下载请求，确保 Cookie 获取与使用环境严格一致，降低风控概率。
- **Bilibili（`src/main/services/bilibili/`）**：
  - 原生实现 **WBI** 签名（`wbi.ts`）、UP 主空间与 BV 解析、DASH 音视频流择优下载与 FFmpeg 无损混流。
- **快手（`src/main/services/kuaishou/`）**：
  - 创作者主页解析、风控守卫检测（`guard.ts`）与批量作品下载。
- **`dym-pool` 共享下载池（`src/main/services/pool/`）**：
  - 可选开启共享缓存池查询与贡献，基于 Chromium `net.fetch` 自动遵循系统代理。

### 3. S3 兼容对象存储同步与本地分级缓存（`src/main/services/storage/`）

- **标准 S3 / R2 / MinIO 云端分层**：内置轻量 **AWS SigV4** 签名器（`sigv4.ts`）与可选上传中转，支持 Cloudflare R2、AWS S3、MinIO、Backblaze B2 等任意 S3 兼容存储。
- **校验上云与保留期瘦身**：后台队列上传后通过 `HEAD` 严格核对字节大小；支持保留完整本地文件（`keep`）或在核对通过 `graceDays`（默认 3 天）后自动清理本地原片、仅保留封面（`covers`）。
- **按需透明回源缓存**：纯云端作品支持预签名 `Range` 流式直连播放；当重新执行 AI 分析或脚本读取文件时，自动拉取至本地定额 LRU 缓存池（默认 `20 GB`）。

### 4. 内置局域网网页端 & 独立 Next.js 多节点管理面板

- **内置局域网网页浏览器（`src/main/services/web/server.ts`）**：一键开启本地/局域网 HTTP 媒体流服务（默认端口 `38595`，严格遵循 RFC 7233 `206 Partial Content` 拖动播放），手机或平板浏览器扫码/输入地址即可按标签筛选刷片与触发作者同步。
- **远程多节点管理面板（`src/panel/` & `panel/`）**：桌面客户端通过反向 WebSocket（`/agent`）凭节点密钥主动连接管理端，无需桌面机器公网 IP 或端口映射。既可在桌面端内直接启用轻量管理服务，也可通过 Docker 独立部署 **Next.js 15** 管理端（`panel/Dockerfile`，默认端口 `38600`），具备 `HttpOnly` 会话鉴权、CSRF 请求头校验、SSE 实时进度推送与远程 RPC 控制。

### 5. 事件驱动的 JavaScript 自定义脚本引擎（`src/main/services/scripts/`）

- **内置 CodeMirror 6 编辑器**：在应用内直接新建、编辑、运行脚本并查看持久化 JSONL 日志（`<userData>/script-logs/`），页面切换或重启应用不丢进度。
- **四大生命周期钩子与定时任务**：支持挂载 `post.downloaded`（下载完成）、`post.analyzed`（分析完成）、`user.added`（新增作者）、`live.converted`（直播转封装完成）事件，并支持携带上次事件入参一键重放调试。
- **受控 `ScriptApi` 运行时**：脚本在无 `require` 的 `vm.createContext` 中运行（`exports.meta` + `exports.run(api, event)`），内置协作式 `AbortSignal` 停止守卫；唯一可调用外部进程的 `api.shell` **默认关闭**，需在「设置 → 系统」显式开启。
- 完整脚本指南、钩子说明与示例库请访问：**[https://dym.everless.app](https://dym.everless.app)**。

---

## 技术栈

| 层级             | 核心技术                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **桌面运行时**   | Electron 39, `electron-vite` 5, `electron-builder` 26, `electron-updater`                                                                              |
| **桌面前端**     | React 19, TypeScript 5.9, Tailwind CSS 4, Radix UI / shadcn, Recharts, CodeMirror 6, xgplayer                                                          |
| **远程管理端**   | Next.js 15, React 19, `ws` WebSocket RPC Hub, Docker (`node:22-bookworm-slim`)                                                                         |
| **存储与音视频** | `better-sqlite3` 本地数据库、按平台自动拉取的内置 `ffmpeg` / `ffprobe`（`scripts/download-ffmpeg.mjs`）、自研 S3 SigV4                                 |
| **下载引擎**     | [`polydl`](https://github.com/Everless321/PolyDL) (`^0.6.0`) + 原生 Bilibili WBI & 快手适配器                                                          |
| **测试与工程化** | Vitest 3（26 个测试套件，基于 Node 24 `node:sqlite`）、ESLint 9、VitePress 文档站、GitHub Actions CI + 每日 Nightly 构建 + OpenAI Codex Issue 自动分诊 |

---

## 快速开始

### 方式一：下载安装包

前往 [**GitHub Releases**](https://github.com/Everless321/dYm/releases) 下载最新正式版（`v3.4.0`）或每日自动构建的 `nightly` 预发布版：

- **macOS**：Apple Silicon（`arm64`）与 Intel（`x64`）独立安装包 `.dmg` / `.zip`
- **Windows**：`x64` NSIS 安装程序 `.exe`
- **Linux**：`x64` `.AppImage` 与 `.deb`

> **macOS 提示“应用已损坏，无法打开”**：社区未签名包首次移入 `/Applications` 后执行一次清除隔离属性即可：
>
> ```bash
> sudo xattr -cr /Applications/dYm.app/
> ```

### 方式二：从源码运行

环境要求：**Node.js 24+** 与 **npm 11+**。

```bash
git clone https://github.com/Everless321/dYm.git
cd dYm
npm ci
npm run dev
```

`npm run dev` 会自动下载当前平台的静态 `ffmpeg` / `ffprobe` 至 `resources/ffmpeg/` 并启动开发热重载。

---

## 开发、测试与打包

### 常用命令

```bash
npm run dev            # 自动拉取内置 FFmpeg 并启动 Electron 开发模式
npm run lint           # 运行 ESLint 代码检查
npm run typecheck      # 同时校验主进程/Node 与渲染端 TypeScript 类型
npm test               # 运行全部 26 个 Vitest 单元与集成测试套件
npm run format         # 使用 Prettier 格式化代码

# 文档站（部署于 https://dym.everless.app）
npm run docs:dev       # 本地启动 VitePress 文档预览
npm run docs:build     # 构建文档静态产物

# 独立 Next.js 远程管理端（默认监听 http://0.0.0.0:38600）
npm ci --prefix panel
npm run panel:build    # 构建 Next.js 生产包
npm run panel          # 启动独立管理端服务
```

### 桌面端构建

```bash
npm run build:mac      # 打包 macOS 安装包 (.dmg / .zip)
npm run build:win      # 拉取 Windows amd64 FFmpeg 并打包 NSIS (.exe)
npm run build:linux    # 拉取 Linux FFmpeg 并打包 AppImage 与 .deb
npm run build:unpack   # 仅编译并生成免安装目录至 dist/
```

### Docker 部署独立管理端

```bash
docker build -f panel/Dockerfile -t dym-panel .
docker run -d \
  --name dym-panel \
  -p 38600:38600 \
  -v dym-panel-data:/root/.dym-panel \
  -e PANEL_ADMIN_TOKEN="请替换为高强度口令" \
  dym-panel
```

---

## 安全与隐私说明

- **本地数据主权**：所有创作者记录、转写字幕、AI 标签与任务历史均存储在本地 SQLite（`<userData>/dym.db`）。
- **系统钥匙串加密**：AI API Key、OAuth 令牌与 S3 密钥落盘前均通过 Electron `safeStorage`（`src/main/services/ai/secret.ts`）调用系统钥匙串加密，且不会向渲染层回传明文。
- **协议跳转拦截**：所有 Electron 窗口默认拦截 `bytedance:`、`snssdk:`、`aweme:` 等自定义协议唤起。
- 在跨网络暴露局域网网页端或远程管理面板、开启脚本 `api.shell` 本地命令权限或提交安全漏洞前，请仔细阅读 [**SECURITY.md**](SECURITY.md)。

---

## 参与贡献与许可证

欢迎提交 Bug 反馈、新平台适配或功能改进！开发环境与测试规范请参阅 [**CONTRIBUTING.md**](CONTRIBUTING.md)。

本项目基于 [**GNU General Public License v3.0 (GPL-3.0)**](LICENSE) 协议开源。

## 免责声明

本工具仅供个人学习、媒体归档与技术研究使用，请严格遵守当地法律法规及第三方平台服务条款。所有下载内容的版权归原作者所有。
