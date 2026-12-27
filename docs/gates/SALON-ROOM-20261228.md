# 一起看 · 选片、画中画、语音与直播收场

2026-12-28 · 第一批候选验收（本地，线上版本以发布回执为准）

## 使用路径

- Host 点「选片」，直接点某一集开始或继续；「从头播放」会新开一条观看记录。节目单与未排入节目单的云端影片分区搜索；直播中打开面板并不切源。「返回直播」仅收起面板，「恢复点播」才切回影片。恢复到原暂停点后可继续。只有 Host 控制节目。
- 观众和 Host 均可用播放器内「画中画」。使用[标准视频 PiP](https://developer.mozilla.org/en-US/docs/Web/API/HTMLVideoElement/requestPictureInPicture) 或 [Safari 的系统入口](https://developer.apple.com/documentation/webkitjs/adding_picture_in_picture_to_your_safari_media_controls)。以浏览器、系统策略以及是否有实际视频轨为准。小窗是系统的视频面，不复制登录状态或额外打开网页，房间控制/网页字幕不会被烧进画面。
- 点头像看连接、单独调 0–500%。左侧图标表示正常、中等、较差或暂无测量，不是发言状态；右侧标记实际开麦。设备网络数据取房间心跳和实时语音质量，不能从本机 RTT 推断另一人的 RTT。Host 看「各席播放状态」只读，不因一端等待而改变全场节奏。
- 底部耳机点按开关语音收听，麦克风点按开关采集，鼠标悬停或键盘方向键调音量；手机与精细设置用「…」。每账户、每浏览器记忆；匿名的默认麦暂用增益不挪给另一块设备。进房提示对房间可听，开关麦提示仅在本人输出总线上播放，不进入通话发送轨。静音、设备权限和自动播放限制仍优先。OBS 录整个系统输出仍可能录到本机任何提示或通话，直播应单独捕获节目应用。
- 主动关房、退出直播切换节目、主持账户退出、直播控制席被接管时，旧发布失效，Worker 按已知会话和原路径清场。仅浏览器失焦、最小化或浏览选片不代表停止直播。切回直播前不能用旧连接继续发布。固定推流码未被轮换时可在 Host 明确重新开放直播后复用。服务器能拒绝和断开 OBS，不能远程替使用者点击其「停止推流」；OBS 本地可能显示重连。
- 传输加密为[独立分析](SALON-TRANSPORT-20261228.md)，未改协议。没有视频转码、数据迁移、新端口或新增常驻服务。

## 本机处理与开源来源

语音交互对照 [KOOK](https://help.kookapp.cn/65ea/215b)、[Discord 单人音量](https://support.discord.com/hc/en-us/articles/205287897-How-do-I-adjust-the-volume-level-of-individual-users-in-my-server)。准备状态参考 [Plex Watch Together](https://support.plex.tv/articles/watch-together/) 与 [Syncplay](https://github.com/Syncplay/syncplay)。房内时钟仍由原同步器控制。降噪选型参考 [Jitsi](https://jitsi.org/blog/enhanced-noise-suppression-in-jitsi-meet/)、[RNNoise](https://github.com/xiph/rnnoise)，用同源 [@audio/neural-denoise](https://audio.js.org/package/neural-denoise/) 的 RNNoise 实现，未引入第三方运行时连接或模型上传。

- 关闭、系统、轻度（默认）、均衡、强力。对话优先模式在关闭降噪时仍保留回声消除；原声模式单列。增强仅在开麦时加载，本地后台计算，10 ms 帧。限长、超时用同一时刻的系统样本补齐；持续超载停止推理，手动重新选择增强档可重试。正在讲话时只在自然停顿切换延迟线，避免重复字或吞字；持续大声输入时可能保持准备中。
- 按键说话在正常松键时立即截断输入，允许已在增强线中的约 50 ms 样本通过压缩器，输出门由音频时钟定时归零。关麦、离场、取消、失焦、切后台、音频上下文挂起和重连直接硬关按键发言。普通常开麦不因失焦自动关闭。
- 固定发行包 `@audio/neural-denoise@0.8.3`，已对照 npm SRI `sha512-My15kcrBlfqL78Uhd7mEBk4dVMzs5mXMKTYJtCsRB6kwVTAnZmWI/fOb+eKit8Y4uGw/iugMHWeKtkmEGRuLBA==`，仅分发下列原文件，版权、数据集说明及许可随包。以目录版本隔离静态缓存，变更文件必须换版本并同步加载校验。

```text
86f9425f87ebe5dd949ff2a5b7f00a253f05512945419730b5b8281dcbcc9a84  apps/web/public/voice/rnnoise-0.8.3/LICENSE
3bf14bee8566260c971b23986a742ebaa31626fadbaff014b6105528de85a33d  apps/web/public/voice/rnnoise-0.8.3/NOTICE
4d078a7cd2ac2347ced4744c4c50b958b979ae5950f82ee0c9547fa64b3d07fe  apps/web/public/voice/rnnoise-0.8.3/fft.js
1ad07b428be34c74d9678d05b3c387b73ccf0e6203a1a5f9ce58689b30b303c8  apps/web/public/voice/rnnoise-0.8.3/rnnoise.bin
1afeb2dc2f794f08fe5d42427b46b30d4ee487cd3cc82d7f667070481ed4826b  apps/web/public/voice/rnnoise-0.8.3/rnnoise.js
```

## 验收边界

- 本地 Caddy、App、Worker、MediaMTX、Chromium 双端合成 WHIP/WHEP：H.264 与 Opus 双声道，左右特征音不同。关房、切回点播实测两条连接均清至 0，禁推阶段再连 401；明确开播后相同发布凭据 201。两轮关房到服务端观察清零约 0.59、1.19 秒，转点播约 0.92、0.93 秒。浏览器 ICE 晚约数秒才显示失联。这是清场时间，**不是直播端到端延迟**。
- 两集合成片双端检查：旧场记录修复、选中第一集、保留未完切第二集、关房最后一帧结算、新房续播、直播返回、不重复历史；355px 下触控命中从头操作。定向播放器 Chromium、WebKit、Firefox 共 13 项通过，按平台跳过 8 项；包括移动 WebKit 的 35 秒播放、连续定位、异常退出与直播权限恢复。Chromium 在本机调用系统 PiP 成功进出。
- 本地 LiveKit SFU 与模拟采集：五席、双声道传输、交接、按键发言、收听音量、压低节目、主持拖动；按键收尾调整后重验相关 4 项。Chromium 合成输入双采样率，18 组关门探针；已进处理器的最后 5×10 ms 信号在正常松键后仍可区分。后续测试音在关门后未测到。处理链约 56 ms，不含设备、传输、接收和回录。
- 合成中文叠加噪声的无人声片段，轻度、均衡、强力测得约 −19、−27、−37 dB。语音和敲击重叠时不能承诺完全分离，强力也可能改变辅音。此项不是真人听感评分，不代表所有键盘/麦克风组合。
- 未通过真实麦克风、个人影片或用户的 OBS 发起测试。Safari/iPadOS、Android、Windows 真实系统小窗、真实观众公网连续过夜、硬件编码器与口型延时应以实机为准，不从模拟值推断。
