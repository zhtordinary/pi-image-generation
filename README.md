# pi-image-generation

独立生图核心与 Pi / Pi-Web Reader 适配包。核心可在不启动 Reader、不加载 Pi SDK 的 Node 环境中调用；Pi 扩展提供工具、会话引用和展示，Reader 使用版本化配置契约。

## 核心接口与归属

| 文件 | 职责 |
| --- | --- |
| `core.ts` | 上传参考图、生成、原任务查询与结果保存；公开 `generateWithAsyncTask`、`generateWithSync`、`recoverGenerationTask` |
| `config.ts` | 模型能力、参数优先级与来源、配置解析；公开配置契约版本 1 |
| `tasks.ts` | 设备本地任务记录、原子保存、并发互斥与终止进程的锁恢复 |
| `billing.ts` | 供应商费用核实、稳定事件和账单合并 |
| `extensions/index.ts` | Pi 工具、参考图上下文、宿主生命周期和会话投影 |

包导出 `./core`、`./config`、`./tasks`，调用方传入配置、项目归属和取消信号。`requestKey` 可绑定一次已准入的请求：同一身份再次调用时恢复原任务，输入变化时拒绝复用，提交结果未知时禁止补发。直接调用核心的调用方自行负责权限准入；Pi 工具和命令均执行生图开关检查。现有配置仍由原目录维护，不新增配置中心或常驻服务。

Reader 的 `lib/image-generation-package.ts` 每次加载已安装包的配置契约，统一读取模型能力、参数来源及项目/会话层级；Reader 不维护另一份能力表。包契约不兼容时明确失败，不静默替代规则。包代码独立更新；已有 Pi 扩展实例的激活仍需明确重载授权。

## 持久任务与原结果恢复

- APIMart 异步任务保存在本机 `<agentDir>/image-generation-tasks/`，默认是 `~/.pi/agent/image-generation-tasks/`。任务记录不放入共享源码或三机同步目录；目录权限 700，记录权限 600。
- 记录保存本机任务 ID、供应商任务 ID、原始端点与模型、项目/会话归属、实际参数及来源、输出位置、图片校验和和稳定费用身份；不保存提示词、参考图内容或 API Key。结果 URL 可能带供应商签名，因此只保留在私有本机记录中，不进入工具摘要。
- 前台默认等待预算为 5 分钟。预算结束返回 `pending`，不把供应商任务记作失败；原任务可以继续在供应商侧运行。单次状态 GET 超时 20 秒，下载超时 60 秒。网络错误保留可恢复任务，付费 POST 不自动重试。
- `generation_task` 不带 `task_id` 时按更新时间优先列出未结算任务及近期任务（最多 20 条）；`action=status` 查询一次原任务；`action=recover` 查询并保存已完成结果。两种动作均不提交新的生图请求。当前会话费用记录中的历史 APIMart 任务 ID 也可显式导入恢复，保持原费用事件身份。
- 本机任务目录作为有界事务恢复区维护：已完成且无待确认账单的任务（`saved`/`failed`）保留 7 天，未完成或含待确认账单及 `submission_unknown` 的任务保留 30 天，到期后在任务锁保护下自动清理；孤儿 `.tmp`/`.lock.<uuid>` 超过 1 小时、已退出进程的残留 `.lock` 超过 60 秒自动清理；符号链接与无关文件不被删除。目录未写入任务时不创建；会话归档或软删除不提前删除在途任务。
- 下载失败只需恢复取图。已保存结果重复恢复时复用同一文件；文件被用户修改时拒绝覆盖。任务处理有本机跨进程互斥，进程退出后可由新调用方恢复；项目间不互相读取任务，同项目显式跨会话取图保留原 owner，不转移账单归属。
- `submitting` / `submission_unknown` 表示付费提交结果尚无法确认，必须核实供应商原请求，不能盲目补发。同步 Images API 没有可查询的供应商任务 ID；连接丢失时仍按未知消费处理，不伪造恢复成功。
- 持久请求身份包括实际参考图、模型参数、输出选项与参考图处理选择。不能证明与现有任务一致时，使用 `generation_task` 查询或恢复原任务；不重新提交。任务锁只在同一设备上的同一任务目录内提供互斥。
- 活动会话的有界维护可查询、取图并补齐费用；会话切换、关闭或重载释放适配层自己的定时器与查询。所有宿主进程退出后，本地自动取图暂停，下次所属会话启动或显式调用核心/工具时接续，不承诺无人值守常驻执行。

## 参数解释

模型、模型变体和开关属于明确的项目、会话配置。`generate_image` 只表达生成/编辑意图，不在单次调用中选择模型变体；需要 GPT Image 2.5 Ext 的 `flare` / `sunburst` 时，通过 Reader 设置或 Session 配置设置 `genModelId` 与 `genVersion`。尺寸、分辨率与质量遵循会话覆盖 > 项目设置 > 全局设置 > 工具参数；会话 `genOptionsUnset` 让指定字段跟随工具请求。未指定的最终选项由供应商决定。

`generate_image` 在提交前通过工具进度报告最终参数、来源及能力归一化；结果的 `details.effectiveParams` 和任务记录保存同一份解释。Reader 设置 API 返回 `parameterSources`，无需在前端重算优先级。原任务恢复使用提交时冻结的端点、模型和输出目录；当前配置更换端点时拒绝把凭据发给不同地址。

## Public pricing fallback

A model may declare a manual public-price fallback when the shared upstream catalog has not published it yet. The fallback is a top-level `publicPricing` map keyed by `provider/model` (a bare `model` key applies to every provider); it is display-only and never becomes a provider billing record:

```json
{
  "providers": {
    "CPA GPT Image": {
      "baseUrl": "https://gateway.example/v1",
      "models": ["gpt-image-2.6-sunburst"]
    }
  },
  "publicPricing": {
    "CPA GPT Image/gpt-image-2.6-sunburst": {
      "unit": "million-tokens",
      "rows": [
        { "name": "text_input", "amount": 5 },
        { "name": "image_input", "amount": 8 },
        { "name": "image_output", "amount": 30 }
      ],
      "source": "OpenAI official pricing (manual fallback)",
      "sourceUrl": "https://developers.openai.com/api/docs/pricing#image-generation",
      "effectiveAt": "2026-11-04"
    }
  }
}
```

The quote resolver always prefers a valid upstream quote. It uses this fallback only while the upstream quote is unavailable, labels the result as a manual fallback in the settings panel, and automatically returns to the upstream quote after the catalog recovers. This metadata is not actual provider settlement data and must not be used to rewrite historical billing. `publicPricing` never changes the callable model list; that list still comes from each provider's `models`.

## Features

- **`image_gen_enable` Agent Tool**: Lightweight `model-only` activator that enables `generate_image` and `generation_task` on demand, keeping heavy generation schemas and guidelines out of non-image turns.
- **`generate_image` Agent Tool**: Text-to-image, photo redraws, style transfer, and reference-guided editing through the configured image model (`defaultActive: false`, activated on demand by `image_gen_enable`). Explicit image-producing Skill requests use this tool; prompt-only, analysis-only, and planning-only requests remain text-only.
- **`generation_task` Agent Tool**: Inspect and recover an original asynchronous task without another paid generation request (`defaultActive: false`, activated on demand by `image_gen_enable`).
- **`/imagine <prompt>` Command**: CLI command to quickly generate images to the output directory.
- **`/image-gen on|off` Command**: Session switch for image generation.
- **Image Protocols**:
  - `async-task`: APIMart asynchronous task submission, status polling, and image downloading.
  - `sync`: OpenAI-compatible synchronous `/v1/images/generations` and multipart `/v1/images/edits`.
  - `chat-completions`: CPA-compatible `/v1/chat/completions` image generation. CPA returns data-URI images in `choices[].message.images[]`; Gemini image models can map supported ratio/resolution options to `image_config.aspect_ratio` and `image_config.image_size`, while prompt generation and reference editing remain supported.
- **Reader Integration**:
  - Full seamless backward compatibility with Pi-Web Reader's `/api/image-gen` endpoint.
  - Honors `vision-proxy-config` and `image-generation-config` session entries.
  - Generation switch precedence: session override > project setting > `multimodal-proxy.shared.json` > `multimodal-proxy.json` > off.
  - Supports project-scoped output directory overrides (`<cwd>/.pi/image-generation.json` / `<cwd>/.pi/multimodal-proxy.json`).
  - Reads providers from `~/.pi/agent/image-generation.json`.
- **Image Processing Responsibility**:
  - Main-model prompt attachments are normalized by Pi core after `before_agent_start`, using the active model's `inputLimits.images.resize` profile. The built-in fallback is `2000×2000` maximum, `4.5 MiB` maximum base64 payload, and JPEG quality `80`; the default `images.autoResize` setting is on.
  - Tool-result images, including the inline copy returned by `generate_image`, are normalized by Pi core before they enter conversation history. This affects the inline/history copy only; saved generated files are not rewritten.
  - Generation references are prepared as bytes by this package before APIMart upload or synchronous multipart editing: JPEG/PNG/WebP references are made EXIF-upright, scaled to a `2048px` long-side ceiling when needed, and JPEG references use quality `90`. The source file and session attachment are not overwritten.
  - If a prepared local reference exceeds `2 MiB`, the interactive host asks whether to shrink it, keep its current size, or cancel. Shrinking preserves transparency but can reduce detail; animated GIFs are not silently converted. Backend format and size limits still apply. Without a UI, core callers provide `onReferenceDecision`; otherwise `ReferenceDecisionRequired` stops the request before reference upload or image submission.
  - A JPEG/PNG/WebP reference of at most `2 MiB` that cannot be prepared is retained for compatibility and reported as unverified for dimensions and orientation. Tool results retain this warning; standalone callers can receive `onReferenceWarning`, with a Node warning as the fallback. Larger inputs that cannot be prepared fail before submission.
  - Images already within the active limits and with normal orientation take a no-byte-change fast path. A remote HTTP reference is passed through without local re-encoding; provider-side validation or model-internal preprocessing is outside this package's control.
  - `pi-ai` provider serializers carry the prepared image data to the provider; they do not own the resize policy.
- **Generation References**: Attachments and explicit `@local-image` paths are available to `auto_current`, `all_current`, and `selected_current`; attachments come first, followed by paths in user-text order. Quote paths containing spaces as `@"Pictures/travel photo.png"`. Skill-body examples and bare paths are not auto-captured; explicit `image_urls` remains available. Selected local files are read only when `generate_image` runs and must be PNG/JPEG/WebP/GIF/BMP files up to 50 MB. Missing or invalid requested references fail instead of silently becoming text-to-image.
- **Declared-tool Routing**: OpenAI Responses requests with an all-function loadout containing `generate_image` bind automatic tool choice to those exact declared functions. The model may still reply directly or choose any declared function; no user/system prompt or model selection is changed. Explicit caller-owned tool policies, other APIs, and declared mixed native/custom loadouts are preserved. The generation switch is enforced by the tool, including when generation is off.
- **Inline Image Delivery**: Successful tool results include saved-image Markdown, the actual image blocks, and file/model metadata. The SDK `message_end` transformer ensures the final assistant reply contains any missing image Markdown, preserving the assistant content contract, skipping intermediate tool calls, avoiding duplicate image destinations, and isolating pending files by session and user turn.
- **Readable Output Names**: Output labels preserve Chinese and other Unicode text, unsafe separators become hyphens, and the runtime appends a local `YYYY-MM-DD_HH-mm-ss` timestamp. If two files share the same timestamp, a `-2`, `-3`, … suffix prevents overwriting. Example: `圣家堂-旅行地图叠加_2026-10-26_12-34-56.png`. When no label is supplied, the fallback is `generated-image` or `edited-image`.
- **Stage-aware Failures**: Reference upload, task submission, task polling, result download, image saving, and usage-ledger persistence are isolated. Local transport exceptions retain their stage, endpoint host, error type, and cause message without exposing credentials; ledger write failures cannot mask a successful image response.
- **Image-only Scope**: No vision proxy, automatic image analysis, video/audio handling, or prompt/image rewriting. Reference normalization for generation uploads is handled by this package; ordinary conversation and tool-result image normalization remains a Pi core responsibility. The tool instructions require a successful result with actual saved files before reporting completion.

## 本机生图代理

生图请求可在设备本地的 `~/.pi/agent/image-generation.local.json` 配置 HTTP(S) CONNECT 代理；此文件保留在本机 overlay 中，不放进同步源目录，也不修改共享模型或系统代理。例如本机 Clash 已监听 7897 时：

```json
{ "proxyUrl": "http://127.0.0.1:7897" }
```

只读取该文件的 `proxyUrl`；不覆盖模型、Provider、参考图或提示词。参考图上传、任务提交、轮询、图片下载及同步生成/编辑使用同一代理，且不设置全局 dispatcher 或环境变量。显式代理失败时停止，不回落直连，也不重试付费提交；连接错误标明阶段和底层错误码。未配置时保持原有 fetch 路径。代理仅接受 HTTP(S) URL，不包含路径、查询或 fragment；不要在日志中输出代理凭据。运行依赖为共享 npm 运行时中的 `undici@8.11.0`。

## 输出选项兼容

`gpt-image-2` 正常支持生图。对未暴露背景/格式控制字段的后端，`background=auto/opaque`、默认或显式 PNG 及 PNG 的压缩值会自动省略，不会阻止生成或切换模型；显式透明背景、JPEG/WebP 等非默认要求若无法兑现，会报告具体选项，而不是静默忽略。APIMart 本地参考图统一先上传为 URL：GPT Image 2 最多 15 张、Official 与 2.5 最多 16 张、Gemini 最多 14 张。GPT Image 2、Gemini Flash/Pro 的 n 只能为 1；Official 与 Lite 可为 1–4。Flash 本地上传不超过 10 MB。

## CPA Gemini image backend

Configure a Provider with `backend: "chat-completions"` when the gateway exposes Gemini image output through the OpenAI-compatible chat endpoint:

```json
{
  "providers": {
    "CPA Gemini Image": {
      "baseUrl": "http://gateway.example/v1",
      "backend": "chat-completions",
      "models": ["gemini-3.1-flash-image"]
    }
  }
}
```

The backend sends a normal `messages` request. Text-only generation uses a string content value; editing uses a content array containing text and `image_url` data URIs. Supported size and resolution selections are sent as `image_config.aspect_ratio` and `image_config.image_size`; quality, background, and output-format controls remain unsupported on this backend. It reads the returned `message.images[].image_url.url`, saves the data URI or downloads an HTTP result, and records usage as unavailable when CPA does not provide auditable image-token usage.

## GPT Image 2.5 / 2.6

- `gpt-image-2.5-sunburst` / `gpt-image-2.6-sunburst`：高质量生成与精确编辑；`gpt-image-2.5-flare` / `gpt-image-2.6-flare`：快速日常生成。当前 CPA 网关使用 `gpt-image-2.6-*` 两个精确模型 ID，Reader 通过 OpenAI 兼容 Images API 的 `sync` 后端调用。
- 模型协议通过 `modelProtocols["<provider>/<modelId>"]` 声明，例如 `"CPA GPT Image/gpt-image-2.6-flare": "openai-images"`。同一协议族的新模型只需在配置中声明协议和能力字段，不再修改模型 ID 判断代码；只有协议或返回格式变化时才需要改 Package。Provider 作用域避免同一模型 ID 在不同线路使用不同请求协议时互相污染。
- `quality`：`auto`、`low`、`medium`、`high`、`xhigh`、`max`。同步 `size`：`auto` 或像素尺寸；两边为 16 的倍数、最长边 ≤3840、长短边比 ≤3、总像素 655360–8294400。超过 2560×1440 总像素的输出为实验性。
- 工具可设置 `background`（`auto`/`opaque`/`transparent`）、`output_format`（`png`/`jpeg`/`webp`）、`output_compression`（整数 0–100，仅对 JPEG/WebP 发送；PNG 或默认 PNG 自动忽略该字段，保持 PNG 格式）。透明背景不能使用 JPEG；工具保持每次 1–4 张。
- 参考图编辑使用 Images API 的 multipart `images[]` 字段；返回 base64 图片按实际内容保存。2.6 不复用 APIMart 的 `async-task`/版本参数契约，未确认的第三方线路不自动加入 2.6。
- 官方参数与价格来源：[Image generation](https://developers.openai.com/api/docs/guides/image-generation)、[Pricing](https://developers.openai.com/api/docs/pricing#image-generation)。生图用量通过 `image-generation-usage` 会话记录进入 Reader 的共享计费链路；供应商确认的实际扣款优先于 token 估算。

## 实际扣费与自动对账

- `image-generation-usage` 的 version 2 在稳定 usageEvent 上保存 `billing`，包括状态、USD 金额、原始 credits/quota、任务/请求 ID、toolCallId 和请求参数。后续确认不增加第二笔费用，多任务提交逐项登记；下载失败和超时不抹掉供应商消耗。
- APIMart 从原任务查询的终态保存 `cost` 与 `credits_cost`。10 credits = 1 USD；缺字段、未完成或单位矛盾保持待确认，明确的零值才是零费用。
- 老张仅对官方 HTTPS 域名用服务端 `PI_IMAGE_GEN_LAOZHANG_ACCESS_TOKEN` 查询 `/api/log/self`。该系统令牌不同于生图 Key，不写同步配置、前端、工具结果或日志。只有响应标识与日志 request_id、模型、消费类型精确匹配且分页完整时，按 `quota / 500000` 确认 USD。缺少权限或标识不猜配，也不阻止图片交付。
- 宿主维护首次延迟 2 秒，之后每 30 秒最多 20 轮，每轮最多处理 20 个本会话 24 小时内的持久任务和 20 条 24 小时内的费用事件。任务恢复同时保存结果和费用；已完成任务的迟到扣款更新原任务记录。仅有费用事件的兼容对账单次 GET 超时 8 秒，会话启动恢复 24 小时内的未确认费用。新显式生图重置预算；会话切换/关闭/重载取消自有定时器与查询，写会话投影前核对 owner，旧响应不能写进替换后的会话。
- 对账只查询原请求，不自动重发付费生成；高权限凭据的设置、既有进程环境加载及真实付费请求需分别授权验收。Reader 模型设置展示的当前公开报价不参与历史扣费计算。

离线验证（不调用付费 API，测试使用独立临时 agent 配置）：

```bash
node --test extensions/__tests__/*.test.ts
```

源码变更后须按共享 Package 流程快照。Reader 会缓存同项目的扩展工厂，既有进程中的新会话也可能复用已加载版本；仅在明确授权后重载目标会话，不以磁盘同步或新建会话代替激活证据。使用 `/image-gen` 查看已加载的运行修订（当前为 `independent-tasks-6`）。
