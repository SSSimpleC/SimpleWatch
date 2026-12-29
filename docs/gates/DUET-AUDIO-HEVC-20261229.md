# 设备人声处理、频道音频和 OBS H.265

2026-12-29 · [日常使用步骤](../ROOM-QUICKSTART.md) · [六人全局通话](ACCOUNT-VOICE-20261229.md)

## 语音：系统优先

首次使用请戴耳机做一次短试音，比较系统优先和对话优先。已有的输入设备选择、通话增益、原声和网页降噪偏好不被覆盖。系统优先保留麦克风增益、限峰和按键说话，不叠加网页的神经网络降噪，不强制改变整台设备的输出路由。

- 网页请求浏览器处理人声、回声和增益，优先单声道，浏览器支持时再请求人声隔离。若麦克风明确提供「全部播放声」回声消除，可在同一已授权音轨上申请该模式；失败不切换到其他设备。实际值读自麦克风原始轨，不根据设备品牌猜测。未报告不等于关闭。参见 [W3C 回声消除](https://www.w3.org/TR/mediacapture-streams/#dom-echocancellationmodeenum)、[人声隔离约束](https://w3c.github.io/mediacapture-extensions/#voiceisolation-constraint)。
- 「回声消除已开启」不代表 Apple 的「语音突显」已开，更不表示必然使用某个硬件芯片。系统级模式由用户在系统提供的入口选择；外接麦、浏览器和设备会影响可用选项。参见 [iPhone / iPad](https://support.apple.com/zh-cn/101993)、[Mac](https://support.apple.com/zh-cn/guide/mac-help/mchle82b42f0/27/mac/27)、[Windows Studio Effects](https://learn.microsoft.com/en-us/windows/ai/studio-effects)、[三星麦克风模式](https://www.samsung.com/us/support/answer/ANS10002555/)。
- 扬声器漏进麦克风是声学回声；OBS 采集整个桌面把通话混进节目是另一路数字信号。后者应只采集播放器音频，不能指望前者的降噪消除它。

## 全员分享声音

所有人只有一个频道、一种入会方式。登录并加入语音后，Host 和朋友获得相同的麦克风、共享声音两类音频发布权限，没有发布画面或数据的权限。不开房、不推 OBS、不开麦都能发起。打开页面后不会自动采集共享声音。

| 场景                                       | 怎么做                                           | 限制                                                                                                                               |
| ------------------------------------------ | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| 网页播放器                                 | 单独开一个播放标签页，选「共享标签页声音」       | 优先推荐桌面 Chrome / Edge 普通窗口。共享期间换网址仍可能继续收音，先停止再换内容。                                                |
| Mac / Windows 独立播放器                   | 在「应用声音（试用）」选播放器窗口并分享应用音频 | 桌面 Chromium 还需支持音频采集，不按版本号放行。整个应用内的其他窗口和通知声也可能被分享。浏览器和 OS 还必须实际交付独立应用音轨。 |
| iPhone、iPad、Android 或没有选择器的浏览器 | 收听、调音、通话                                 | 不承诺网页版可以单独采集另一个应用；不会退化成整机录音。                                                                           |

1. 浏览器弹出自己的授权选择器，网站不枚举进程、不能静默指定网易云或 Apple Music。浏览器可能提供与画面不同范围的声音。仅接受可核实的标签页音频或独立应用音频；整机、无音轨、不明来源一律释放。选择器要求的画面轨在取得来源后立即关闭，不预览、不上传。应用源再经过本机电平预检、前台确认，未确认的共享音轨不会发布。正在用的麦克风可能收进外放声。
2. 共享音轨单独发送，目标上限 160 kbps，保留来源支持的立体声，不套用人声降噪、麦克风增益或按键说话。每个分享者的共享音量默认 35%，可单调 0–100%，仍受通话总音量约束。对方人声调到 0 会连带静音共享，调到 500% 不会放大共享。关闭自己的麦克风不停止分享。节目自动压低按人声触发。
3. 独立于放映室，关房不停止共享。可点音源图标停止，也可退出语音、注销或关闭页面。采集结束、网络连接中断或设备被接管后，不自动重开音源。共享不会形成服务端曲库，也不等于让所有人的播放器同步定位。
4. 只使用有权分享的素材。部分软件、受保护的播放内容或设备策略会阻止音频采集；不绕过这些限制。不支持时可以改用可授权的网页音源。

采集边界参考 [W3C 屏幕采集](https://www.w3.org/TR/screen-capture/)、[Capture Handle](https://www.w3.org/TR/capture-handle-identity/)、[Chromium 对窗口音频来源的实现](https://github.com/chromium/chromium/blob/main/chrome/browser/media/webrtc/desktop_capture_devices_util.cc#L310-L322)。目前用实际音轨的通用名称和画面来源交叉检查。它不是跨厂商统一的标准，浏览器改变命名可能导致该选项保守拒绝。原生 [ScreenCaptureKit](https://developer.apple.com/documentation/ScreenCaptureKit/SCStreamConfiguration/capturesAudio)、[Windows 进程回环](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/) 和 [Android 播放采集](https://developer.android.com/media/platform/av-capture) 不是网页可直接调用的接口。

## 直播：默认 H.264，试用 H.265

- Host 进「直播 → 设置 OBS」，选 H.265、硬件和码率，另存配置，未改动已有 OBS。支持按 Apple VT、NVIDIA NVENC、Intel Quick Sync、AMD 和 VAAPI 生成设置。实际硬件、驱动和 OBS 构建都要提供 HEVC 编码，而且 OBS 的 **WHIP 输出** 也要支持。看不到选项就保留 H.264。参见 [OBS 33.0.3 WHIP](https://github.com/obsproject/obs-studio/blob/33.0.3/plugins/obs-webrtc/whip-output.cpp#L223-L227)。
- 建议先以 1080p30、CBR 5500 kbps、1 秒关键帧、关闭 B 帧、8 位 SDR、Opus 48 kHz 立体声 192 kbps 作对照。其他设置相同时再尝试降低码率。本机 [VideoToolbox 合成图样对照](PRISM-LIVE-20261227.md#画质与实用码率本机硬件对照) 中，同为 1080p30、4800 kbps 的高变化图样，SSIM 从 0.8315 到 0.8770；细线纹理差异很小。不等于所有素材都提质或同码率就能提高帧率。
- 主持端会看到每位在线观众的接收提示。能播放 H.265 文件不等于能通过 WebRTC 接收直播。[浏览器能力列表](https://developer.mozilla.org/en-US/docs/Web/API/RTCRtpReceiver/getCapabilities_static) 是预判，实际成功解码比预判更可靠。首帧超时也可能是网络或设备负载，不能直接判定硬件不支持。参见 [MediaMTX 浏览器兼容说明](https://mediamtx.org/docs/features/webrtc-specific-features#codec-support-in-browsers)。
- 一次只推一种编码，服务器不转码。有人看不到时，先停推，切回 H.264，按页面凭据重新推流。观众页面会根据实际流的变化重新连接。浏览器共享节目标签页继续使用 H.264。独立语音频道不依赖这个切换。

## 对照和验收

- 本地隔离的 HTTPS、LiveKit 和独立浏览器会话。真实 Chromium 标签页采集 997 Hz 合成音，远端共享音量 35% / 0% / 100% 的 RMS 分别约 0.0129 / 0 / 0.0369；停发与挂断均归零。没有发送屏幕视频。
- 应用源使用模拟系统选择器和合成音轨，经过真实的网页采集检查、LiveKit 和接收混音。选到整机音频时两条本地轨道均已释放，静音不能确认，确认前共享轨未发布。普通账号开 391 Hz 合成麦克风并分享 997 Hz，第三人中途加入测得两种信号。退出、关麦、再开麦、单停分享，另一条已开启的轨道保持相同标识。最后检查远端无声、采集和音频节点已释放、频道无人。
- 六个账号从控制台进入同一放映室，检查系统优先、共享预检、收听音量、停止按钮和 H.265 设置；为布局覆盖模拟允许选择应用的浏览器环境，宽 320–1360 CSS 像素，含横屏。未实测 Apple、Windows、Android 厂商系统模式，未用具体播放器或受保护音乐测试。
- 本地 MediaMTX 1.18.2 直通：WebKit 26.5 发送合成画面与双声道静音 Opus。WHIP 和 WHEP 返回 201；12.04 秒窗口内实际呈现增加约 334 帧，未记录丢包或冻结。静音仅验证协商和轨道，不说明实际音乐码率或左右分离。另用带账号权限的放映室复测：WebKit 的 HEVC 实际解码约 28 帧/秒；本机 Chromium 未能协商，Host 能看到对应提示。同一场改推 H.264 后，两端自动重新出画，关房后转发会话清空。未启动用户 OBS，未实测异地公网延迟、厂商显卡编码器、全部观众同时 HEVC 播放或真实音质。
