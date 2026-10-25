# pi-image-generation

Standalone image generation extension for Pi and Pi-Web Reader.

## Features

- **`generate_image` Agent Tool**: Text-to-image, photo redraws, style transfer, and reference-guided editing through the configured image model. Explicit image-producing Skill requests use this tool; prompt-only, analysis-only, and planning-only requests remain text-only.
- **`/imagine <prompt>` Command**: CLI command to quickly generate images to the output directory.
- **`/image-gen on|off` Command**: Session switch for image generation.
- **Dual Protocols**:
  - `async-task`: APIMart asynchronous task submission, status polling, and image downloading.
  - `sync`: OpenAI-compatible synchronous `/v1/images/generations` and multipart `/v1/images/edits`.
- **Reader Integration**:
  - Full seamless backward compatibility with Pi-Web Reader's `/api/image-gen` endpoint.
  - Honors `vision-proxy-config` and `image-generation-config` session entries.
  - Generation switch precedence: session override > `multimodal-proxy.shared.json` > `multimodal-proxy.json` > off.
  - Supports project-scoped output directory overrides (`<cwd>/.pi/image-generation.json` / `<cwd>/.pi/multimodal-proxy.json`).
  - Reads providers from `~/.pi/agent/image-generation.json`.
- **Generation References**: Attachments and explicit `@local-image` paths are available to `auto_current`, `all_current`, and `selected_current`; attachments come first, followed by paths in user-text order. Quote paths containing spaces as `@"Pictures/travel photo.png"`. Skill-body examples and bare paths are not auto-captured; explicit `image_urls` remains available. Selected local files are read only when `generate_image` runs and must be PNG/JPEG/WebP/GIF/BMP files up to 50 MB. Missing or invalid requested references fail instead of silently becoming text-to-image.
- **Declared-tool Routing**: OpenAI Responses requests with an all-function loadout containing `generate_image` bind automatic tool choice to those exact declared functions. The model may still reply directly or choose any declared function; no user/system prompt or model selection is changed. Explicit caller-owned tool policies, other APIs, and declared mixed native/custom loadouts are preserved. The generation switch is enforced by the tool, including when generation is off.
- **Inline Image Delivery**: Successful tool results include saved-image Markdown, the actual image blocks, and file/model metadata. The SDK `message_end` transformer ensures the final assistant reply contains any missing image Markdown, preserving the assistant content contract, skipping intermediate tool calls, avoiding duplicate image destinations, and isolating pending files by session and user turn.
- **Image-only Scope**: No vision proxy, automatic image analysis, compression, video/audio handling, or prompt/image rewriting. The tool instructions require a successful result with actual saved files before reporting completion.

## 本机生图代理

生图请求可在设备本地的 `~/.pi/agent/image-generation.local.json` 配置 HTTP(S) CONNECT 代理；此文件保留在本机 overlay 中，不放进同步源目录，也不修改共享模型或系统代理。例如本机 Clash 已监听 7897 时：

```json
{ "proxyUrl": "http://127.0.0.1:7897" }
```

只读取该文件的 `proxyUrl`；不覆盖模型、Provider、参考图或提示词。参考图上传、任务提交、轮询、图片下载及同步生成/编辑使用同一代理，且不设置全局 dispatcher 或环境变量。显式代理失败时停止，不回落直连，也不重试付费提交；连接错误标明阶段和底层错误码。未配置时保持原有 fetch 路径。代理仅接受 HTTP(S) URL，不包含路径、查询或 fragment；不要在日志中输出代理凭据。运行依赖为共享 npm 运行时中的 `undici@8.11.0`。

## 输出选项兼容

`gpt-image-2` 正常支持生图。对未暴露背景/格式控制字段的后端，`background=auto/opaque`、默认或显式 PNG 及 PNG 的压缩值会自动省略，不会阻止生成或切换模型；显式透明背景、JPEG/WebP 等非默认要求若无法兑现，会报告具体选项，而不是静默忽略。APIMart 本地参考图统一先上传为 URL：GPT Image 2 最多 15 张，2.5 最多 16 张。

## GPT Image 2.5

- `gpt-image-2.5-sunburst`：高质量生成与精确编辑；`gpt-image-2.5-flare`：快速日常生成。两者支持生成与多图编辑。协议由服务商决定：APIMart 使用 `async-task`（上传参考图、提交任务、轮询、下载）；OpenAI 兼容 Images API 使用 `sync`。
- `quality`：`auto`、`low`、`medium`、`high`、`xhigh`、`max`。OpenAI 兼容同步 `size`：`auto` 或像素尺寸；两边为 16 的倍数、最长边 ≤3840、长短边比 ≤3、总像素 655360–8294400。超过 2560×1440 总像素的输出为实验性。APIMart 还支持 `3:4` 等比例与 `1k` / `2k` / `4k` 分辨率档。
- 工具可设置 `background`（`auto`/`opaque`/`transparent`）、`output_format`（`png`/`jpeg`/`webp`）、`output_compression`（整数 0–100，仅对 JPEG/WebP 发送；PNG 或默认 PNG 自动忽略该字段，保持 PNG 格式）。透明背景不能使用 JPEG；实际发送字段按后端能力处理，默认输出选项不会限制旧模型生图。工具保持每次 1–4 张，不新增流式返回。
- APIMart 的本地参考图通过 `/v1/uploads/images` 上传后使用返回的 HTTP(S) URL，每张不超过 20 MB；GPT Image 2 最多 15 张、2.5 最多 16 张。服务商临时保存参考图 72 小时；插件只在实际调用生图工具时上传，上传失败不会继续提交生成任务。协议来源：[APIMart GPT Image 2.5](https://docs.apimart.ai/en/api-reference/images/gpt-image-2.5/generation)、[参考图上传](https://docs.apimart.ai/en/api-reference/uploads/images)。
- 不向 2.5 发送 `response_format` 或 `input_fidelity`。返回 base64 图片按实际内容保存；旧兼容网关保留原有请求格式。
- 官方 token 单价与参数来源：[Image generation](https://developers.openai.com/api/docs/guides/image-generation)、[Pricing](https://developers.openai.com/api/docs/pricing#image-generation)。生图用量通过 `image-generation-usage` 会话记录进入 Reader 的共享计费链路；文本/图片 token 分开计价，价格由统一 `genai-prices` 提供。未返回可验证 usage 的服务商显示费用未知。

离线验证（不调用付费 API，测试使用独立临时 agent 配置）：

```bash
node --test extensions/__tests__/*.test.ts
```

源码变更后须按共享 Package 流程快照。Reader 会缓存同项目的扩展工厂，既有进程中的新会话也可能复用已加载版本；仅在明确授权后重载目标会话，不以磁盘同步或新建会话代替激活证据。每次 `session_start` 写入不参与模型上下文的 `image-generation-runtime` 记录，包含运行修订与能力；`/image-gen` 同时显示该运行修订。当前修订为 `inline-responses-1`。
