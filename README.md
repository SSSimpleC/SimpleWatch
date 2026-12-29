# SimpleWatch

SimpleWatch 是面向小范围熟人房间的自托管同步观影系统，支持受保护的 MP4 点播、家庭完整片库按需传输、Host 节目单、WebVTT 字幕、浏览器节目标签页或 OBS WHIP 直播、多人麦克风语音、主持控制和独立音量调节。

六个固定账户（Host + 五位朋友）可同时观看。登录即加入全局语音，切换页面或关闭放映室都不结束通话；可单独退出、静音或调节每人的音量。详见[账户与通话规则](docs/fixed-accounts.md)。

## 技术栈

- Node.js 24、pnpm 10、TypeScript
- Fastify、React、SQLite
- Caddy、tusd、MediaMTX、LiveKit
- Playwright、Vitest、FFmpeg

## 本地环境

项目使用仓库内隔离的 Conda 环境，避免依赖全局 Node.js 或 pnpm：

```bash
conda env create --prefix .conda/envs/dev --file environment.yml
tools/environment/run-dev pnpm install --frozen-lockfile
tools/environment/run-dev pnpm env:check
```

准备隔离的播放器与语音测试工具后，运行自动化部署前门禁：

```bash
tools/environment/run-dev pnpm test:player:prepare
tools/environment/run-dev pnpm test:voice:prepare
tools/environment/run-dev pnpm verify
```

`verify` 包含本地真实 LiveKit 语音门禁，但不替代 Apple 真机、生产容量测试与发布授权。准备好本地浏览器、播放器样本与当前 Web 构建后，可按需单跑：

```bash
# 六席模拟麦克风 + 点播，持续 30 分钟
VOICE_SOAK_SECONDS=1800 tools/environment/run-dev node tools/testing/voice-run.mjs --grep 'optional sustained six-seat'

# 可选：在另一个终端先启动 mediamtx infra/mediamtx/mediamtx.six-local.yml
# 模拟 OBS 独立推流，一人发、五人看，六人通话跨关房不断开；只用本机回环
SIMPLEWATCH_RELAY_GATE=1 tools/environment/run-dev node tools/testing/voice-run.mjs six-live.spec.ts

# 原声单声道测试源传输、发言自动压低与关麦恢复
tools/environment/run-dev node tools/testing/voice-run.mjs --grep 'generated mono transport|LiveKit active speaker ducks'

# Mac 本地生成 OBS 左右声道与画面时码校准片，不连接直播服务
tools/environment/run-dev node tools/testing/live-calibration.mjs
```

## 项目结构

- `apps/api`：REST、WebSocket、鉴权、房间和媒体控制
- `apps/web`：管理端与观影端 PWA
- `apps/worker`：媒体探测、发布、SFTP 扫描和可靠任务
- `apps/edge-agent`：家庭完整片库只读扫描、任务领取和 tus 断点续传
- `packages`：配置、协议、媒体与同步共享包
- `infra`：本地和服务器 Compose、Caddy、LiveKit、MediaMTX 与 SSH 配置
- `tools`：环境、测试、发布和服务器运维脚本
- `tests`：安全、集成、RTC、浏览器和部署前测试

## 文档

- [设备麦克风处理、频道声音共享与 OBS H.265 试用](docs/gates/DUET-AUDIO-HEVC-20261229.md)
- [一起看：入房、选集、调音与直播收场](docs/ROOM-QUICKSTART.md)
- [本轮改进与验收范围](docs/gates/SALON-ROOM-20261228.md) · [传输加密评估（未更改协议）](docs/gates/SALON-TRANSPORT-20261228.md)
- [实施计划](IMPLEMENTATION_PLAN.md)
- [OpenAPI](docs/openapi.yaml)
- [部署运行手册](docs/operations/DEPLOYMENT-RUNBOOK.md)
- [备份恢复手册](docs/operations/BACKUP-RESTORE.md)
- [家庭片库按需传输运行手册](docs/operations/EDGE-MEDIA-PIPELINE.md)
- [P0–P9 门禁矩阵](docs/gates/P0-P9-GATE-MATRIX.md)
- [正式部署前测试用例](tests/docs/PREDEPLOY-TEST-CASES.md)
- [Host 选片与直播切换、OBS 配置包和参数核对](docs/gates/OBS-CONSOLE-20261227.md)
- [后台通话、下次进房开麦、网页共享与 OBS 防回声](docs/gates/VOICE-RELAY-20261227.md)
- [新版放映室、OBS 参数、直播实测与回滚](docs/gates/PRISM-LIVE-20261227.md)
- [语音频道改造与验收](docs/gates/VOICE-CHANNEL-20261026.md)（历史候选版；最新见[全局语音与六席验收](docs/gates/ACCOUNT-VOICE-20261229.md)）

## 安全说明

生产 Secret、管理员口令、Agent 机器令牌、SFTP 私钥和证书私钥不得提交到仓库。家庭 `SimpleWatchLibrary` 只存放完整影片；qBittorrent 下载目录与它物理隔离，Edge Agent 不访问下载器且只读挂载 Library。服务器发布前应根据运行手册生成独立 Secret、执行 SQLite 一致备份并保留可验证的回滚目标。

## 当前状态

登录即加入全局通话，Host 与五位朋友均可同步观影。使用方法见[一起看](docs/ROOM-QUICKSTART.md)，验证范围与上线回滚条件见[全局语音与六席验收](docs/gates/ACCOUNT-VOICE-20261229.md)。

## 之前的里程碑

2026-12-28 04:48（北京时间）发布 `5c82c61`，播放器版本 `b8b157184281`。支持系统画中画、按集号选片和断点续播、贴底语音控制、进房与本机开关麦提示音、分档本地降噪。打开选片只浏览；切离直播或关闭房间会撤销本场发布并清理推流。OBS 仍需在本机停止，避免其自动重连。

只更新 App / Worker。已核对公网三种浏览器的入口版本、资源与鉴权，保留成对回滚。同步、推流、降噪和关房清场数据来自隔离环境，不代替实际 OBS、真机或多地公网的实测。见[验收记录](docs/gates/SALON-ROOM-20261228.md)。

2026-12-27 15:54（北京时间）上线 [Host 节目切换与 OBS 推流助手](docs/gates/OBS-CONSOLE-20261227.md)，播放器版本 `be34bdf58f49`。Host 顶部固定「选片｜直播」，浏览片库不打断当前节目。进入直播后可按硬件和档位下载无密钥的 OBS 配置包，逐步设置或在本机核对差异。独立 OBS 推流仍需在 OBS 中停止。

2026-12-27 12:16（北京时间）上线 [通话保持和直播防回声](docs/gates/VOICE-RELAY-20261227.md)，播放器版本 `dd1333493b77`。Host 和观众常开麦切窗口不再被应用关掉。同一浏览器按账户保存开关和混音。直播只分享节目的声音：优先在房间选择「共享节目标签页」，或在 OBS 单独采集播放器音频。**OBS 采集整个系统的声音时，通话仍然会被一起录进去。**

2026-12-27 已上线[新版放映室与直播控制](docs/gates/PRISM-LIVE-20261227.md)，播放器版本 `44f0bae6811d`，只更新 App / Worker。新版修复了连续开房时空席误报满员的问题，提供分端混音与可调自动压低、OBS 设置建议、上行与观众接收监测、同帧时差估计和有限重连。直播不转码。公网静态文件、登录页和鉴权边界已核对。本地五席模拟通话与点播持续 30 分钟通过，真实 OBS、跨设备公网时差、原生单声道麦克风采集与真机通话仍须实测。

2026-10-24 达成点播同步阶段里程碑：用户分别在 Mac + iPad、Mac + iPhone 上测试，确认画面同步迅速、延时及卡顿明显改善，正常播放基本稳定。对应应用提交为 `010dfc2`，已通过 [PR #9](https://github.com/SSSimpleC/SimpleWatch/pull/9) 合并；当时播放器构建标识为 `961e5f022858`。实施、上线及验收边界见[点播同步重构记录](docs/gates/VOD-FIXED-RATE-20261023.md)。

当时只验收了正常播放链路；本期补测了关房清理与部分凭据超时恢复，不代表历史间歇性访问异常都已定因。

语音候选版已获用户授权并于2026-10-29仅配对更新App/Worker；候选上线不代表Apple真机和持续容量已验收。当时的自动化、真机与发布状态分别以[语音验收记录](docs/gates/VOICE-CHANNEL-20261026.md)和[P0–P9 门禁矩阵](docs/gates/P0-P9-GATE-MATRIX.md)为准；正式域名、可信证书与 TURN 等历史规划不属于本轮新增实施范围。
