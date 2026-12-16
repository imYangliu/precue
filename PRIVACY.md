# PreCue 隐私政策 · Privacy Policy

生效日期 / Effective date 2026-12-17 · [中文使用说明](README.md) · [English guide](README.en.md)

## 使用前须知 · Before you start

PreCue 是浏览器扩展，提供字幕、语音识别、翻译、配音及学习复盘。默认使用云端模式。新安装默认关闭自动启动和调用追踪正文。升级时已保存的自动启动选择会保留。播放前请在设置中核对服务商、自动启动站点和价格。请只处理有权分享的内容，尤其是会议或通话。

PreCue is a browser extension for captions, transcription, translation, dubbing and study. Cloud mode is the default. New installations start with automatic subtitles and trace content recording off. Upgrades retain saved automatic subtitle preferences. Check providers, sites and prices before playback. Only process content you are entitled to share, especially calls or meetings.

## 处理哪些信息 · Data and recipients

- **网页及媒体**　为找到播放器、字幕轨和可用媒体，扩展会在支持的网页和嵌入框架内读取页面结构、标题、网址、媒体请求地址、部分响应头和播放器缓冲内容。即使尚未点击翻译，页面桥接和媒体检测也可能运行。请求原生字幕时可能使用当前站点登录状态。扩展不申请浏览器 Cookie 读取权限。

  **Web and media.** To find players, captions and media, the extension inspects page structure, titles, URLs, media request URLs, relevant response headers and player buffers in supported pages and frames. Detection may run before you start translation. Native caption requests may use the site's signed-in session. PreCue does not request the browser cookies permission.
- **识别及配音**　原生字幕无需语音识别。云端识别或同传会把音频发送给 OpenAI，配音会发送文本。标签页捕获可能包含该页播放的全部声音。选择 MLX 后，识别由本机后端处理。首次使用可能从 Hugging Face 下载模型。独立的翻译和配音仍可能联网。

  **Speech and dubbing.** Native captions skip transcription. Cloud transcription and live interpretation send audio to OpenAI. Dubbing sends text. Capture may include all audio playing in the tab. MLX processes speech on the local backend and may download weights from Hugging Face on first use. Separate translation and dubbing features can still go online.
- **翻译与学习**　按所选功能，字幕、网页段落、上下文、术语表、提示词或选中学习片段可能发送给所选服务商。包括 OpenAI、Google、Microsoft、具备资格时的 ChatECNU、自定义兼容接口或本机翻译服务。免 Key 的联网服务也会收到文本。启用规则订阅会从指定主机获取规则，可能增加自动启动站点。媒体请求会联系来源网站或其 CDN。

  **Translation and study.** Depending on the feature, captions, webpage passages, context, glossary terms, prompts or selected study excerpts may go to OpenAI, Google, Microsoft, ChatECNU for eligible users, a custom compatible endpoint or a local translator. Keyless online services also receive text. Rule subscriptions contact the host you choose and may expand the automatic site list. Media requests contact the original site or its CDN.
- **自动启动与费用**　启用后，预置、手动添加或订阅的站点在满足语言和播放条件时可自动处理字幕或缓冲音频，无需逐次点击。识别、翻译、配音及测试请求可能计费。可随时关闭自动启动并停止当前任务。标签页音频捕获仍需浏览器授权。

  **Automation and costs.** When enabled, eligible foreign-language playback on preset, added or subscribed sites can trigger caption or buffered audio processing without another click. Speech, translation, dubbing and test requests may incur charges. Disable automation and stop active sessions to stop processing. Tab capture still requires browser authorization.

网络服务会看到连接所需的信息，例如 IP 地址。服务方的保留、训练和删除政策取决于所选服务、账号和合同。PreCue 不向开发者集中上传浏览记录、音频或调用日志，不出售数据，不用于广告、信用评估或训练通用模型。扩展对用户数据（包括来自 Google API 的信息）的使用和转移限于用户所选功能，遵守 [Chrome Web Store 用户数据政策](https://developer.chrome.com/docs/webstore/program-policies/limited-use) 的有限使用要求。

Network recipients see connection information such as IP addresses. Their retention, training and deletion practices depend on the provider, account and contract. PreCue does not upload browsing history, audio or traces to a developer analytics service, sell data, use it for advertising or credit decisions, or train general-purpose models. PreCue limits use and transfer of user data, including information received from Google APIs, to the features you choose, consistent with the [Chrome Web Store Limited Use requirements](https://developer.chrome.com/docs/webstore/program-policies/limited-use).

## 本地保存与删除 · Storage and deletion

| 数据 / Data | 保存和控制 / Retention and controls |
| --- | --- |
| 服务密钥及配置 / Credentials and preferences | 扩展本地存储限受信扩展上下文访问，不是加密保险库。可在设置中重置配置并清除密钥。MLX 模式会向本机同步翻译密钥及配置。后端的 `backend/config.local.json`、`backend/.pansub-token` 和环境文件需单独管理。 / Trusted extension contexts use local storage, not an encrypted vault. Reset settings to clear saved keys. MLX syncs translation credentials and configuration to loopback. Manage the backend files and environment separately. |
| 字幕与学习 / Captions and study | 本地字幕缓存最多 40 条，约 3.5 MB，包括标题、清洗后的链接、原文和译文。学习复盘最多保存 400 条行为记录及片段。可分别清空缓存、行为记录和延迟统计。 / Local cache holds up to 40 entries, about 3.5 MB, including titles, filtered URLs, captions and translations. Study retains up to 400 interaction events with excerpts. Clear cache, events and latency statistics separately. |
| 调用追踪 / Traces | 默认记录调用类型、状态、模型、耗时和用量等统计。开启正文后可保存提示词、上下文、输入、输出及错误。关闭并保存会移除历史正文。最多 120 条，7 天过期，读写、后台唤醒和每小时检查，浏览器关闭时顺延。可在追踪页立即清空。 / Statistics include type, status, model, timing and usage. Optional content includes prompts, context, input, output and errors. Turning it off and saving removes stored bodies. Up to 120 records expire after seven days. Checks run on access, worker wake and hourly while Chrome runs. Clear all from the trace viewer. |
| 其他 / Other | 音频在处理期间缓冲。扩展会话存储保存路由和短期对话上下文。学习笔记、词汇和设置等本地数据可通过卸载扩展移除。卸载不会删除下载、开发日志、测试浏览器资料、本机后端文件或第三方副本。 / Audio is buffered during processing. Session storage holds routing and recent context. Removing the extension clears local data including notes, vocabulary and preferences. Downloads, developer logs, test profiles, backend files and provider copies remain separate. |

## 权限用途 · Permissions

| 权限 / Permission | 用途 / Purpose |
| --- | --- |
| `tabCapture`、`offscreen` | 获取授权标签页的音频并处理、同步和播放。 / Capture authorized tab audio and process, synchronize and play it. |
| `activeTab`、`scripting` | 用户操作后访问当前页并加载字幕控件和样式。 / Access the current tab on user action and load caption controls and styles. |
| `storage`、`alarms` | 保存配置、缓存与学习数据，定时清理过期追踪。 / Store settings, cache and study data, and schedule trace expiry checks. |
| `webRequest`、HTTPS 主机访问 / HTTPS hosts | 识别跨域媒体流和字幕来源，连接所选服务商、媒体和规则主机。 / Detect cross-origin media and caption sources and contact selected providers, media and rule hosts. |
| HTTP/HTTPS 页面与框架、回环地址 / Web frames and loopback | 在不同站点和嵌入播放器中识别字幕、处理网页翻译，访问本机后端。 / Detect captions in pages and embedded players, translate webpages and contact the local backend. |

隐私问题请通过[项目维护者](https://github.com/imYangliu)联系。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。公开讨论中请勿附上原始日志或私密内容。

Contact the [maintainer](https://github.com/imYangliu) for privacy questions. Follow [SECURITY.md](SECURITY.md) for private reporting. Keep raw logs and private content out of public discussions.
