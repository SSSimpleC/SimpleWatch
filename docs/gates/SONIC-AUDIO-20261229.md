# SimpleWatch 声音实测 · 2026-12-29

## 先看结果

- 共享者在语音设置调「我的发送音量」，默认 100%。其他每个人在语音设置的「收听 · 名字」或相应头像调同一条收听滑杆，默认 35%。两端均为 0–200% 线性增益，100% 为单位增益；耳机总音量仍控制最终收听。0% 只静音，不停止采集，清除设置则停止发布。多人共享各自独立，收听偏好按本机账号和对方账号保存。
- 本机 OBS 最近记录为 60 帧、48 kHz、立体声、FFmpeg Opus 128 kbps、音轨 1。检查时未见重复混入或可解释低频丢失的滤镜。没有改本机 OBS、启动真实推流或访问受保护的曲目。
- 旧版的频道共享经过人声压缩器，并非原样混音。现在分开混音，正常路径只对超出数字满幅的峰值做双声道联动保护；处理器预热或不可用时由原生节点柔和限制最响的峰值。正常电平下不再套语音压缩或自动补偿。直播原先并不走这个压缩器，两者不能归为同一根因。
- 共享和直播不套点播调速器。没有用调音、强制升降调或统一硬编码设备采样率掩盖问题。保留原生 H.264 / H.265 传输，服务器不转码。

## iPhone / iPad 扬声器

同一段、同一台设备、相近听感音量比较；先调低系统音量，以免切换时突然变响。

1. 完全关闭麦克风；按键待命、将增益归零都不等于关闭。比较从未开麦、开麦中、关麦后继续播放三个状态。
2. 关麦时打开「语音设置 → 媒体收听」。仅在支持 Audio Session 的 iPhone / iPad 上显示，按需申请 playback，可能暂停其他应用。开启不产生新采集；开麦、试音、退出均归还系统。网页读回的是请求类型，不代表识别出了系统最终音效。
3. 共享跑调可试「语音诊断 → 刷新共享收听」，只在本机重新接入现有音轨，保留音量、静音和通话。直播观众可在「播放诊断 → 直播声音」切换独立输出。系统锁定网页音量时，中间音量下自动模式也可能已是独立输出；看「声音路径」确认。两项都不会让分享者重推。
4. 音频丢包、补样、缓冲增删样本是接收统计，不是音高测量。如果重新接入后仍然稳定跑调，对比是否只出现在某一设备或切换听筒、外放、蓝牙之后。不能从本地回环断言物理扬声器已恢复。

## 验证边界

| 项目 | 本地结果 |
|---|---|
| 浏览器代码 | 62 个文件、1,038 项测试通过；web 类型检查、改动文件 ESLint、生产构建通过。正常振幅输入在峰值处理器中逐点不变，过载时两声道同比例衰减。 |
| 3 人本地 LiveKit | 观众、Host 分别发声并同时共享，单个接收者 35% → 70% 约 +6 dB、发送 100% → 200% 约 +6 dB。其他收听者的独立调节不串路。0% 保持发布，静音刷新不漏声，重置停止。应用选择器用合成输入；订阅和混音是真实链路。 |
| 浏览器标签页 → LiveKit | Chromium 真实标签页循环测试信号，混合采样率双向对照。44.1 → 48 kHz，左 997 Hz、右 1601 Hz 最终为 996.99 / 1601.00 Hz；反向为 996.99 / 1600.99 Hz。桌面 WebKit 收听 48 → 44.1 kHz 同样得到 996.99 / 1600.99 Hz。旧版 48 kHz 左边 997 Hz 从 -41.04 到 -53.86 dB；新版到 -56.18 dB，符合 35% × 50% 线性总增益，不再带人声压缩器约 2.3 dB 补偿。 |
| WHIP → MediaMTX → WHEP | 48 kHz 双声道、20 ms、FFmpeg libopus 严格 128 kbps 合成载荷。Chromium、WebKit 接收无丢包；60/100/200 Hz 相对 1 kHz 偏差绝对值均低于 0.05 dB。此段只验证转发与解码，不是 OBS 实机捕获或 iOS 外放。 |
| 直播输出切换 | 两浏览器原生与独立输出切换，保留同一条轨、播放和静音状态，每人仅一次 WHEP 建连，关房后会话清零。桌面 WebKit 模拟固定音量与媒体会话接口，320、390、820 宽度验证控件。 |

## 依据

- [WebKit 音频会话选择](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/platform/audio/cocoa/MediaSessionManagerCocoa.mm#L170-L198)与 [Apple 视频通话模式](https://developer.apple.com/documentation/avfaudio/avaudiosession/mode-swift.struct/videochat)：系统有可能为人声优化；连续播放时关麦也可能未立即切回。不能据此认定具体设备当时的模式。
- [Audio Session 类型](https://developer.mozilla.org/en-US/docs/Web/API/AudioSession/type)及 [WebKit 接口实现](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/Modules/audiosession/DOMAudioSession.cpp#L81-L108)：媒体类型可能排他，限用户主动选择，不替换他人已设的音频会话。
- [WebRTC 接收统计](https://www.w3.org/TR/webrtc-stats/#dom-rtcinboundrtpstreamstats-totalsamplesreceived)与 [MediaMTX v1.18.2 转发路径](https://github.com/bluenviron/mediamtx/blob/v1.18.2/internal/protocols/webrtc/from_stream.go)：区分传输、缓冲和设备输出。

## 公网发布回执 · 北京时间 2026-12-29 18:55

- 运行代码 [65ab65f](https://github.com/SSSimpleC/SimpleWatch/commit/65ab65fda83a1ba03a4f2a734e5d4a876cf61623)，版本 `20261229-prism-4439e40a2bda`，源树 `4439e40a2bda650efc8696eb1b04376b0bb125fbee57b2bf98d47696af6f84df`。后续仅补文档。
- 空闲检查通过，只有 App、Worker 更换为 `sha256:e9dbe97146a675d38d1beb6d8cd491814b79c1c097e285e80931c53819464e69`。旧版 `20261229-prism-fc224c50a795` 和回滚命令保留。其余四个容器未变，未改数据库结构、账户、媒体及端口。备份权限 0600，完整性检查通过，外键错误 0。切换前后保护清单一致。
- 公网版本匹配，健康接口 ready。匿名会话、语音、在线事件均 401。32/32 个公网文件与运行容器 SHA-256 一致，包括立体声峰值处理器。Chromium 1440、WebKit 820/390、Firefox 1024 通过 HTTPS 首页检查，无越界和脚本、CSP 错误；未在公网登录、录音或启动 OBS。
