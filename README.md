# pi-image-generation

Standalone image generation extension for Pi and Pi-Web Reader.

## Features

- **`generate_image` Agent Tool**: Native text-to-image and reference-guided editing.
- **`/imagine <prompt>` Command**: CLI command to quickly generate images to the output directory.
- **`/image-gen on|off` Command**: Session switch for image generation.
- **Dual Protocols**:
  - `async-task`: APIMart asynchronous task submission, status polling, and image downloading.
  - `sync`: OpenAI-compatible synchronous `/v1/images/generations` and multipart `/v1/images/edits`.
- **Reader Integration**:
  - Full seamless backward compatibility with Pi-Web Reader's `/api/image-gen` endpoint.
  - Honors `vision-proxy-config` and `image-generation-config` session entries.
  - Supports project-scoped output directory overrides (`<cwd>/.pi/image-generation.json` / `<cwd>/.pi/multimodal-proxy.json`).
  - Reads providers from `~/.pi/agent/image-generation.json`.
- **Pure & Lightweight**: Zero multimodal proxy overhead, zero prompt text pollution, zero image resize hints.
