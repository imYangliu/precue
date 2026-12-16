# PreCue · 视频双语字幕与网页翻译

**简体中文** · [English](README.en.md) · [隐私与权限](PRIVACY.md) · [安全报告](SECURITY.md) · [参与贡献](CONTRIBUTING.md)

默认使用纯云端模式，OpenAI 翻译模型为 `gpt-6.1-terra`。快速翻译使用 `gpt-6-luna`。模型可用性和费用取决于账号。也支持其他兼容接口和本地 MLX Whisper。

在 YouTube 播放器的 CC 旁点击 **译**。自动模式依次尝试以下来源。

| 来源 | 何时使用 | 播放与费用 |
| --- | --- | --- |
| 原生字幕 | 有可用的 YouTube 字幕轨，优先人工字幕 | 直接跟随视频时间，不调用 ASR。翻译仍可能收费 |
| MSE 音频前瞻 | 播放器已缓冲可解码的独立 WebM 或 fMP4 音频 | 保持原播放器。对有声片段调用云端 ASR 或 MLX，再按设置翻译 |
| 标签页捕获 | 前两种不可用，或观看其他网站 | 从扩展弹窗授权。默认音画同步延迟 5 秒，可切换实时播放 |

已安装旧版时，在 `chrome://extensions/` 重新加载扩展，并刷新视频标签页，让浏览器从页面加载之初记录预缓冲音频。使用 MLX 前瞻还需重启更新后的本地后端，加载 `POST /transcribe-pcm`。

---

## 快速开始

构建扩展需要 Chrome、Node.js 22.18+（建议 22.x 最新补丁版）和 npm。云端模式无需 Python。仅本地 MLX 模式和开发测试需要 [uv](https://docs.astral.sh/uv/getting-started/installation/) 与 Python 3.12。MLX 推理需要 Apple Silicon Mac。

**首次使用前**请确认服务商与价格。音频识别、字幕或网页翻译、配音会分别发送音频或文本给所选服务商。新安装默认关闭外语视频自动启动和 Trace 正文记录。开启自动启动后，预置和订阅站点可能在播放时产生 API 费用。升级保留已有自动启动配置，可在设置的「通用与字幕」中关闭。追踪统计最多保留 120 条，7 天过期。开启正文记录后可能保存提示词、上下文和输出，可在「隐私、缓存与重置」关闭并保存。

### 1. 选择识别模式

使用纯云端模式时，直接前往第 2 步。云端音频识别需要 OpenAI ASR Key。只看原生字幕时可单独配置翻译服务。

使用本地 MLX 时，先启动本地后端服务。

首次运行会自动通过 `uv` 准备好 Python 3.12 环境，并在后台预热加载 `mlx-community/whisper-large-v3-turbo` 模型：

```bash
chmod +x start.sh
./start.sh
```

看到 `Uvicorn running on http://127.0.0.1:8765` 即表示服务已就绪。

### 2. 构建并在 Chrome 中加载插件

首次使用时在仓库根目录安装锁定依赖，修改源码后重新构建。

```bash
npm --prefix extension ci
npm run build
# 开发期热构建：npm run watch
```

扩展构建不再读取或嵌入 .env.local 中的密钥。升级后请在设置页检查已保存的服务密钥，缺失时重新填写。曾分发含密钥的旧包时，请在对应服务商处轮换密钥。

使用本地 MLX 时，启动后端后将 backend/.pansub-token 的内容填入扩展设置页的“本地 MLX 配对令牌”。也可在后端环境中指定 PANSUB_CONFIG_TOKEN。除最小化的健康检查和跨域预检外，所有接口均需配对。HTTP 使用 Bearer，浏览器 WebSocket 在握手时传递令牌。请同步更新扩展、重启后端。仅支持向本机同步。设置页保存的是默认配置，弹窗更新指定标签页。

1. 打开 Chrome 地址栏输入 `chrome://extensions/`
2. 打开右上角 **开发者模式（Developer mode）**
3. 点击左上角 **加载已解压的扩展程序（Load unpacked）**
4. 选择本项目的 `extension/dist/` 文件夹

建议点击浏览器右上角拼图图标，将 **PreCue** 固定到工具栏方便随时开关。

### 3. 配置翻译服务

点击浏览器工具栏的 **PreCue** 图标打开设置面板：

- **使用 OpenAI Platform**：
  - 翻译后端预设选 `OpenAI Platform`
  - Base URL：`https://api.openai.com/v1`
  - 模型默认使用 `gpt-6.1-terra`。升级时只迁移旧版 OpenAI 默认值，之后可手动改回。
  - 填入你的 OpenAI API Key，保存配置后测试翻译。
- **使用本地 `HY-MT2-7B`（Koboldcpp / llama-server）**：
  - 先用 Koboldcpp（默认端口 `5001`）或 `llama-server`（默认端口 `8080`）加载 `HY-MT2-7B` 的 **Q4_K_M GGUF**
  - 预设选择 `本地 Koboldcpp (HY-MT2-7B)` 或 `本地 llama.cpp (HY-MT2-7B)`，API Key 留空即可（后端会自动针对 `HY-MT` 模型启用专用提示词格式）

#### 其他兼容服务

自定义服务需支持 OpenAI 兼容接口。请核对地址后使用该服务单独签发的密钥。ChatECNU 仅供具有华东师范大学相应接口使用资格的用户选用，地址为 `https://chat.ecnu.edu.cn/open/api/v1`，模型可选 `ecnu-plus` 或 `ecnu-max`，额度以服务方为准。

> 扩展配置保存在浏览器本地。本地 MLX 模式还会在保存时向后端同步识别和翻译参数。

### 4. 开始看直播

1. 打开 YouTube、X 直播详情页或时间线里的视频并开始播放
2. 点击播放器上的 **PreCue 图标**。如需捕获，请点击工具栏中的 **PreCue** 图标，再点 **开始识别当前标签页**。也可以直接从弹窗启动任一模式。
3. 鼠标悬停在视频下方的字幕条上可：
   - 拖动顶栏自由移动字幕位置（双击居中）
   - 切换 **双语 / 仅中文 / 仅原文**、调整字号 (`A-` / `A+`) ，在半透明、深色、纯字描边三种样式间切换
   - 点击 **历史** 搜索原文或译文。时间轴模式下点击记录可跳转，导出 `.srt` 保留视频起止时间。未预译的区段只含原文

---

## 多语种、YouTube 与多标签页

- 在设置页选择 **自动检测任意语言** 时，ASR 自行检测语种。也可以指定英语、日语、韩语、法语、德语、西班牙语、俄语、葡萄牙语、意大利语、阿拉伯语、印地语、泰语或中文。识别覆盖范围取决于所用模型。两阶段翻译的目标是简体中文。选中文会跳过翻译，选日语等非中文来源时，纯汉字短句也会翻译。自动模式遇到没有语种信息的纯汉字日文时，建议手选日语。
- YouTube 的字幕列表有时早于正文和可解码音频出现。自动模式最多等待约 10 秒，优先读取人工字幕，正文为空时尝试同语种自动字幕和 MSE 音频。只选原生字幕时不会调用 ASR。如果播放器尚未开始缓冲，请先播放几秒再试。切换视频后不会沿用上一段音频。
- 可以同时在多个标签页点击 **译**。需要捕获时，请在每个标签页分别打开工具栏弹窗授权。弹窗展示当前页的状态与调试日志，停止或关闭一页不会停止其他页。各页独立维护音频、前瞻、翻译上下文和配音状态。后台休眠时，浏览器会话存储保留各页的路由与最近四轮批译上下文，停止时移除该页会话。
- 设置页和弹窗保存的配置也是后续启动的默认值。服务密钥、术语表、按视频索引的译文缓存、调用追踪和延迟统计仍在扩展内共享。并发识别会增加带宽、资源用量与 API 费用。本地 MLX 仍共用后端模型，更新后请重启后端。

## X 直播字幕

- 在 `x.com` 或 `twitter.com` 的播放器右上角点 **PreCue 图标**。如果没有可用字幕轨或缓冲音频，按提示用扩展弹窗授权标签页捕获。捕获包含整个标签页的声音，多个视频同时出声时请静音其他视频。
- 默认字幕区宽度为视频的 90%。控制条隐藏时，底部留 16 像素，小播放器留 10 像素。拖动位置与显示偏好在当前标签页内保存，双击字幕工具栏可以恢复居中。只有 **底框** 样式显示整块背景。
- 直播捕获每次显示当前一句，每种语言最多两行，视频高度低于 240 像素时各一行。实时捕获约 6.5 秒没有新内容后字幕消失，完整定稿仍在 **历史** 中。原生字幕、MSE 和长前瞻捕获按播放时间切换。X 的时间线地址可能对应多个视频，因此只在当前播放会话内复用译文。
- 播放器容器全屏保留字幕工具栏。仅视频元素全屏时改用浏览器原生字幕，退出后恢复自定义样式。此时若音画延迟无法覆盖视频，扩展会切回实时。

## 单阶段实时同传与中文配音

1. 在弹窗选择 **GPT Realtime Translate（单阶段实时同传）**。使用自动来源时，YouTube 仍会优先使用原生字幕和 MSE。
2. 填写 OpenAI 密钥，点击 **开始识别当前标签页**。如需逐字查看译文，关闭 **同步延迟音画**。启用延迟时，字幕按画面时间显示完整句子。
3. **开启同传中文配音** 默认关闭，可在捕获期间直接切换。配音播放时，原声音量增益会降至约 22%。关闭后清空待播配音并立即恢复原声。

同传通过一个 WebSocket 会话接收中文译文和音频，不调用独立聊天翻译模型。服务端支持原文转写时会显示双语，否则只显示中文。配音开关控制本地播放，关闭配音不会停止同传请求。更换识别模型需要重新启动捕获。

## 直播长前瞻与视频通话

弹窗和设置页都支持 **0–60 秒**，步长 0.5 秒。旧配置继续生效，默认 5 秒。弹窗修改后点保存，设置页的前瞻控件会更新下次启动的默认值。切换字幕来源或识别模型需要重新启动识别。

- **看直播** 可以先选自动模式和 30 秒前瞻。想增加上下文，可选 45 或 60 秒，同时把「提前预译窗口」调到相同或更大的值。先试原生字幕和 MSE。若平台没有开放可解码的音频片段，再从弹窗授权标签页捕获。
- **视频通话** 选择音频捕获和 0 秒，或选择单阶段实时同传。0 秒不额外延迟音画，识别和翻译仍需时间。低于 15 秒的捕获保留原有实时或短延迟管线。`gpt-realtime-translate` 始终走单阶段流式同传，可选中文配音。
- **MSE 直播** 在直播边缘、未来缓冲不足 4 秒且允许回看时，启动后 8 秒内自动尝试回退一次。回退量不超过当前连续可回看区间。若播放器拒绝或手动回到最新位置，可点 **回退 Ns 启用前瞻** 重试。0 秒或关闭前瞻时不自动回退。原播放器直接播放，无需重新编码视频。平台仍决定实际下载多少片段。
- **长前瞻捕获** 从 15 秒起，先缓冲音画，再播放延迟画面。扩展按采样时钟记录 16 kHz 单声道 PCM，首个窗口约 3 秒，随后按批次预算处理更长的音频。云端走分块识别，本地 MLX 使用 `POST /transcribe-pcm`。两者都由扩展调用所选翻译服务进行语义断句。启用翻译时，即使使用本地 MLX，所选云端翻译服务也会收到转写文本与上下文。
- **历史和导出** 按实际显示的画面选择当前一句，遇到空档短暂保留，下一句到点即切换。捕获历史最多保留 500 条已播放字幕，SRT 使用相对录制时间，扣除暂停，不能点击跳转。服务只返回整段文本时，句内时间按词序和长度估算。接口太慢时先显示已识别的原文，译文返回后替换。

### 共用批量预译

原生字幕与 MSE 按可用字幕或音频前瞻和预译窗口中较短者计算，预译窗口默认 45 秒。捕获按音画延迟计算。启动或跳转后先翻译一小批，再扩大正文和只读下文。下文仅用于消歧，后续仍会正式翻译。

| 可用前瞻 | 目标正文 | 只读下文 | 基础处理余量 |
| --- | --- | --- | --- |
| 15 秒 | 8 秒 | 2 秒 | 5 秒 |
| 30 秒 | 18 秒 | 6 秒 | 6 秒 |
| 45 秒 | 27 秒 | 9 秒 | 9 秒 |
| 60 秒 | 36 秒 | 12 秒 | 12 秒 |

播放时采用高低水位调度。已译内容充足时先等播放进度推进，待译起点进入补充窗口后再取完整批次和下文。滑动窗口边界与临时空队列都不代表视频结束。MSE 将非首段连续音频合并到约 20 秒发送，前方已转写/已译超前满 15 秒时降为单路并发，启动、跳转、长停顿、临近播放或片尾可提前提交。

批次按完整转写片段取舍，最多 28 段正文，目标上限 1500 字符，另附最多 8 段下文。最近一次识别或翻译耗时较长时会缩小窗口。临近播放时不再等待下文。上下文也会消耗输入令牌，网络、模型吞吐和播放器缓冲都会影响实际提前量。

云端 MSE 在单阶段模型下使用 `gpt-transcribe` 和独立翻译模型。选用 `gpt-live-transcribe` 时，MSE 和长前瞻捕获按说话人设置选择分块接口。开启时使用 `gpt-4o-transcribe-diarize`，关闭时使用 `gpt-transcribe`。页面桥接脚本读取播放器的字幕轨和缓冲片段，X 页面只使用能归属到所选视频的轨道和媒体源。

## 捕获模式的前瞻缓冲和校准

高级音画校准支持 −500 至 +500 毫秒。正值推迟画面。点击字幕栏的 **前瞻 / 实时** 按钮即可切换。切换时重建缓冲区，可能跳过尚未播放的内容。控制条显示源视频进度。缓冲 60 秒需要等待约一分钟，消耗额外内存和编解码资源。视频压缩包队列上限为 60 帧/秒 ×（延迟秒数 + 15 秒），另设 160 MiB 上限。缓冲或编解码失败时切回实时。

- 短延迟的 **句首对齐** 在画面到达估计的说话起点时显示字幕。**句尾对齐** 可使用更短的缓冲。若译文晚到，字幕会继续流式更新。长前瞻批量模式直接按字幕起止时间显示。
- 在 **历史** 中查看耗时并点击 **应用推荐延迟**。句首推荐值取最近样本的句首总耗时 P90 加 600 ms，限制在 2–60 秒。句尾使用句尾 P90 加 500 ms，限制在 1.5–60 秒。两者均四舍五入到最近的 0.5 秒。批量预译耗时单独统计，不影响推荐值。
- **导出延迟日志** 会下载最近 300 句的时间记录和 P50、P90、P95 汇总，不含字幕原文、译文或密钥。样本跨会话累计，含跳过翻译的句子。切换识别或翻译服务后，可在扩展设置页清空统计重新校准。
- 实时流的句首由语音活动或首个文本增量估算，句尾取断句时刻，因此该模式的 ASR 阶段耗时为 0。分块识别的 ASR 阶段还包含排队时间。总耗时以译文完成为终点。
- 受保护的视频、跨域帧读取限制、独立画中画窗口或不支持 WebCodecs 的环境会触发实时回退。视频帧只在当前页面处理。

## 目录结构

```text
precue/
├── LICENSE                     # AGPL-3.0-or-later 开源协议
├── package.json                # 根脚本（build / watch / typecheck / verify:shared / test）
├── start.sh                    # 一键启动本地后端
├── .env.example                # 后端环境变量配置示例
├── shared/                     # 跨端单一真相源（Chrome 扩展 / Python 后端共用）
│   ├── models.json             # 预设、默认模型、TTS 音色与迁移映射
│   ├── prompts.json            # 沉浸式双语字幕系统提示词
│   └── common-english.json     # 英文高频常用词过滤表
├── scripts/
│   └── verify-shared.mjs       # 校验 shared/ 与 Extension/Backend 一致性
├── backend/
│   ├── pyproject.toml          # uv 依赖管理 (Python 3.12 + mlx-whisper + FastAPI)
│   ├── src/pansub/             # FastAPI + MLX Whisper + 上下文翻译服务
│   └── tests/test_pipeline.py  # 后端单元与接口测试
└── extension/                  # Chrome Manifest V3 扩展（TypeScript + Preact + esbuild）
    ├── build.mjs               # esbuild 多入口打包脚本 -> 输出到 extension/dist/
    ├── tsconfig.json           # strict TypeScript 配置
    ├── public/                 # 静态资源（manifest.json / _locales / icons / *.html / *.css）
    ├── dist/                   # 构建产物（在 Chrome 中加载此目录，已加入 .gitignore）
    ├── src/
    │   ├── shared/             # 协议契约、配置中心、管线算法、前瞻调度、学习核心
    │   │   ├── types.ts        # 全局领域类型定义
    │   │   ├── protocol.ts     # 强类型跨上下文 RPC 协议与权限边界
    │   │   ├── config-store.ts # 配置规范化与本地默认配置
    │   │   ├── subtitle-pipeline.ts
    │   │   ├── lookahead-core.ts
    │   │   └── learning-core.ts
    │   ├── engine/             # 拆解后的云端识别 / 翻译 / TTS 引擎
    │   │   ├── prompts.ts / audio.ts / tts.ts / translator.ts
    │   │   ├── chunked-asr.ts / realtime-pcm.ts
    │   │   └── live-transcribe.ts / realtime-translate.ts
    │   ├── background/         # Service Worker：显式状态机 + 声明式 RPC 路由 + 独立服务
    │   │   ├── index.ts        # 精简组合根
    │   │   ├── rpc-router.ts   # 强类型声明式路由与权限拦截
    │   │   ├── session-machine.ts # 每标签页显式会话状态机
    │   │   ├── tab-session.ts  # 每标签页会话编排
    │   │   └── services/       # cache / trace / learning / telemetry / offscreen / backend
    │   ├── adapters/           # 站点适配层（YouTubeAdapter / XAdapter + Shadow DOM / GenericAdapter）
    │   ├── content/            # 内容脚本 + Preact 声明式字幕/抽屉 UI
    │   │   ├── index.tsx       # 隔离世界编排入口
    │   │   ├── yt-bridge.ts    # MAIN world 字幕轨与 MSE 媒体源桥接
    │   │   ├── timeline.ts / video-delay.ts / video-dubbing.ts / exporters.ts
    │   │   └── ui/             # OverlayRoot.tsx / Drawer.tsx
    │   ├── offscreen/          # 离屏音频捕获 + CaptureTimeline + AudioWorklet 处理器
    │   └── pages/              # popup / options / learning / traces 页面脚本
    └── tests/                  # 单元测试、架构不变量测试与 Playwright Chromium E2E 测试
```


## 回归测试与校验

在仓库根目录使用 Node.js 22.18+、npm、uv 和 Python 3.12。Playwright Core 1.66.0 已锁定在扩展开发依赖中。以下命令适用于 macOS 和 Linux 的 Bash，建议使用全新虚拟环境。

```bash
npm --prefix extension ci
extension/node_modules/.bin/playwright-core install chromium
# Linux 缺少系统库时在上条命令末尾追加 --with-deps
uv python install 3.12
(
  cd backend
  uv venv --python 3.12
  uv export --locked --extra dev --no-emit-project --prune mlx-whisper | uv pip install --require-hashes -r -
)
npm test
```

上述跨平台测试从 `backend/uv.lock` 导出依赖并排除 MLX，使用模拟识别引擎。Apple Silicon Mac 如需同时运行真实本地识别，改用 `cd backend && uv sync --locked --python 3.12 --extra dev` 代替括号内的环境准备步骤，再回到根目录执行 `npm test`。已有本地环境时请勿重复创建。运行 `./start.sh` 更新环境后如缺少 pytest，请重新同步 dev 依赖。

`npm test` 依次执行 `build`、`typecheck`、`verify:shared`、`test:ext` 和 `test:backend`。共享校验默认检查 Python 和扩展，仅在 Android 文件存在时附加检查。保留的内部包名 `pansub`、`pansub-extension`、存储键和 `PANSUB_` 环境变量用于兼容旧配置。

浏览器用例在本地构造播放器和媒体事件，无需登录 X 或配置模型密钥。多页用例会实际加载 `extension/dist/` 未打包扩展，使用合成音频与模拟 WebSocket 验证 AudioWorklet 的路由和释放。线上字幕服务、实际捕获授权和直播延迟需另行验证。

### 真实 YouTube / X 端到端自动化验证

真实测试会联网并可能产生费用。按 [.env.example](.env.example) 说明在根目录 `.env.local` 配置 `PANSUB_DEFAULT_OPENAI_KEY`。后端另读 `.env`。请用独立测试账号，勿公开截图或日志。

使用 Playwright 内置的 Google Chrome for Testing（完整 H.264 / AAC / VP9 / MSE 编解码）真实加载 `extension/dist/` 并驱动真实 YouTube / X 页面、点击播放器 **译** 按钮、校验字幕渲染与几何位置、配音压低/恢复、Trace 与缓存落盘：

```bash
# 运行默认真实 YouTube 验证（yt-auto + yt-mse + yt-dubbing），自动读取 .env.local 密钥
npm run e2e:live

# 首次需要验证 X 或 YouTube 登录态原生字幕（PoToken）时，打开可见浏览器手动登录一次（会话保存在 .e2e-profile/）
npm run e2e:login

# 指定 X 视频/直播链接、可见窗口或附加到已开启调试端口的 Chrome
npm run e2e:live -- --only x-video --x-url "https://x.com/..." --headed
npm run e2e:live -- --only yt-native --cdp http://127.0.0.1:9222

# 测试任意博客/文档网页双语翻译，或任意播客/通用音视频网站
npm run e2e:live -- --only web-translate --blog-url "https://blog.rust-lang.org/"
npm run e2e:live -- --only podcast --media-url "https://www.thisamericanlife.org/903/the-big-blob-of-compute"
```

每次运行的截图、调试日志、LLM/ASR/TTS Trace 与结构化报告都会写入 `.dev-logs/e2e-live/<timestamp>/`。也可以在项目根目录创建 `.e2e-live.json`（已加入 `.gitignore`）保存常用的 `ytUrl`、`xUrl`、`blogUrl`、`mediaUrl` 与 `provider`。

---

## 开源协议

本项目基于 [GNU Affero General Public License v3.0 或更新版本（AGPL-3.0-or-later）](./LICENSE) 开源。
