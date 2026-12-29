# 设备人声处理、频道音频和 OBS H.265

2026-12-29 · [日常使用步骤](../ROOM-QUICKSTART.md) · [六人全局通话](ACCOUNT-VOICE-20261229.md)

> 后续更新：[直播帧节奏、通话和共享](REPRISE-20261229.md)。下文为历史验收记录。新版选择应用与标签共用一个入口，授权后不再试听确认；音频上限、立体声规则及 OBS 帧率以新版为准。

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
- 本地 MediaMTX 1.18.2 直通：WebKit 26.5 发送合成画面与双声道静音 Opus。WHIP 和 WHEP 返回 201；12.04 秒窗口内实际呈现增加约 334 帧，未记录丢包或冻结。静音仅验证协商和轨道，不说明实际音乐码率或左右分离。另用带账号权限的放映室复测：WebKit 的 HEVC 实际解码约 28 帧/秒；关闭 GPU 的 Chromium Headless Shell 未能协商，Host 能看到对应提示。同一场改推 H.264 后，两端自动重新出画，关房后转发会话清空。未启动用户 OBS，未实测异地公网延迟、厂商显卡编码器、五人异地合看或真实音质。

## 为什么同一台电脑有时可以，有时不行

文件播放器、浏览器实时接收器和 OBS 编码器不是同一条路径。直播先由浏览器产生接收格式，再由服务器回答、传送压缩视频；网页没有办法仅通过改一个声明就给浏览器补上缺失的解码器。网页允许所有观众尝试。只有实际连接失败才显示对应原因，不凭设备型号决定准入。

- 诊断页点击「检测 H.265」才运行。样片是本机生成的 2144 字节、6 帧 1920×1080 HEVC Main 8 位无声色块，核对实际画面尺寸和像素；已有播放或画中画时跳过，避免争用播放器。WebRTC 部分复用直播的本地接收格式检查，不采集麦克风、摄像头或屏幕，不设置本地描述、不收集 ICE 候选、不向服务器传递检测结果。这个检查不能代替真实开播。
- 本机同一个 Chromium Headless Shell 149.0.7827.55，同一套本地鉴权接口和转发器，默认软件图形环境无法解码样片，未生成 H.265 接收格式；仅在测试进程启用 GPU 后，样片出画，真实 offer 可见 Main 和 Main10。合成直播 WebKit 与 GPU Chromium 接收 H.265 均返回 201，短窗口分别解码约 27 和 29 帧/秒，未观测到冻结。重新推 H.264 两端都恢复，关闭后转发会话清空。未测真实 Windows Edge；不要将无头测试环境等同于用户设备。
- 即便浏览器未提前报告支持，仍生成真实 offer。如果首次缺少该格式但原生接收器提供了相关能力，就按浏览器支持的格式调整接收优先级，仅在本机重试一次。不手写假编码。正确识别 [BUNDLE 共享连接](https://www.rfc-editor.org/rfc/rfc9143.html#section-7.2)；网络中断、延迟和一般会话错误不按解码失败处理。点播已出画不再用简写的 canPlayType 弹警告。
- 参见 [Chrome 136](https://developer.chrome.com/release-notes/136#h265_hevc_codec_support_in_webrtc)、[Chromium 解码器注册条件](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/peerconnection/rtc_video_decoder_factory.cc)、[Microsoft Edge 的系统媒体组件和图形加速](https://learn.microsoft.com/troubleshoot/microsoft-edge/development/video-playback-issues)。
- 没有 H.265 WebRTC 入口时，网页拿不到该流的压缩帧。单独引入 WebCodecs 不会自动解决收流问题。另建分片传输需另做准入、断流撤权、缓冲及声音兼容测试；不能假定达到语音交流所需的亚秒级时延。本次不增加入口、转码或常驻进程。

## 复核记录与选择依据

- 同一场放映用 1 名 Host、5 名观众（2 个 WebKit、3 个启用 GPU 的 Chromium 会话）测试：前 4 名收流后第 5 名登录，单独发布独立的合成 WHIP 流。所有人各用一次 WHEP 收到 H.265 + Opus，帧数持续增加，采样解码 27.5–28.0 fps；Host 看到五端「正在解码」。推流端原地址切回 H.264，五端各建立一次新的 WHEP，均不刷新就有连续画面。关房后转发器的会话数为零。这是本机回环、短窗的编解码兼容验证，不是五台真机的端到端时延测试。
- 诊断页分别验证软件图形 Chromium、GPU Chromium、WebKit、Firefox。两种预计可以播放的环境均成功从 1080p 测试视频读到真实像素并提供本地 H.265 格式；软件环境的 Chromium 样片失败，Firefox 的样片超时，二者都没有提供 H.265 接收格式。四种环境均未申请设备采集、未启动网络协商，检测后本地连接与媒体 URL 均释放。
- 本机做了不改变压缩内容的备选实验：对 6 秒、1080p30、HEVC Main 约 4.8 Mbps 和双声道 Opus 的自制测试信号用 FFmpeg streamcopy 分片。原文件与分片文件音、视频流 SHA-256 分别完全一致。按约 100 ms 送入浏览器 MSE，GPU Chromium 和安全上下文 WebKit 各收到 180 个呈现帧，Firefox 报告支持但在测试时限内未出画。相对模拟的输入时钟，呈现偏移中位数分别约 343 ms 和 533 ms；这不是网络或端到端延迟，不含采集、上行、媒体服务器和公网。暂不以此替换现有直通链路。见 [ISO BMFF 分片格式](https://www.w3.org/TR/mse-byte-stream-format-isobmff/)、[WebRTC 编码帧处理位置](https://www.w3.org/TR/webrtc-encoded-transform/)。
- Windows Edge 检查顺序：在同一台电脑同一浏览器先点「检测 H.265」。如果文件可播但 WebRTC 未提供，先看「设置 → 系统和性能」的图形加速，重启浏览器后重测。也可在 `edge://gpu` 查看 **Video Decode**。如果样片也失败，才检查 Windows HEVC 视频扩展、驱动和平台解码器；可用另一浏览器作对照。不要把文件这一项通过当成直播已经出画，也不要根据直播单项失败推断需要购买扩展。

## 发布记录

- 北京时间 2026-12-29 13:26，`de66192` / `0f9335f6b315`：系统优先、统一频道声音共享、OBS HEVC。仅变更 App / Worker。发布前后房间、推流和写入为空；备份完整性通过，外键检查 0 条，迁移、库存和另外四个服务不变。公网 Chromium、WebKit、Firefox 加载核对通过，30 份静态资源与运行镜像一致。
- 北京时间 2026-12-29 14:07，`239cedb` / `5d5340b28623`：上线 [H.265 本机检测](https://8.134.239.34/diagnostics)、直播协商重试和收流诊断。经使用人确认，只关闭对应的空闲放映室，按其两名成员的身份断开语音与共享，清理空频道；部署前再次确认放映、传输、推流、通话与写入任务均为空。只替换 App / Worker，保留上一版 `0f9335f6b315` 的回滚配置和权限为 `0600` 的备份。数据库完整性通过，外键错误 0 条，库存、迁移与其余四个服务均未改变。
- 本次候选镜像基于已验证的全栈运行环境构建，避免层层继承播放器镜像触发镜像深度上限。31 份公网资源逐项匹配运行镜像，未登录会话、语音和在线状态接口仍返回 401。上线后 Chromium、WebKit、Firefox 登录页均取得新版本；在公网诊断页重复上述四种浏览器环境的检测，结果一致，无采集请求、无对外信令，无水平溢出。真实 Windows Edge、手机硬件和 OBS 真机长播仍需分别验证。
