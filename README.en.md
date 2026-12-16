# PreCue · Bilingual captions and webpage translation

[简体中文](README.md) · **English** · [Privacy and permissions](PRIVACY.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

PreCue adds live and lookahead captions to YouTube, X and other web players. It also translates webpages, exports subtitles, supports Chinese dubbing and helps you review vocabulary. The current two-stage translation target is Simplified Chinese. Most controls are in Chinese.

## Choose how to process audio

| Source | Behavior |
| --- | --- |
| Native captions | Prefer existing caption tracks. Translation may cost money even when transcription is skipped. |
| Buffered audio | Use supported WebM or fMP4 audio segments to transcribe ahead of playback. |
| Tab capture | Start from the toolbar with browser authorization. The default synchronized delay is five seconds. |

Cloud mode is the default. It sends audio to OpenAI for recognition. Translation sends text and context to the selected provider. Dubbing sends text. Check your account's model access and prices before enabling these features. The OpenAI translation defaults are `gpt-6.1-terra` and `gpt-6-luna` for the fast path.

New installations start with automatic subtitles and trace contents off. Existing automatic subtitle preferences are preserved. In **通用与字幕**, enable automatic subtitles only if you want eligible playback on listed and subscribed sites to trigger processing and possible API charges. Check **规则与提示词** for the site list. Tab capture still needs authorization.

## Build and load

Use Chrome, Node.js 22.18 or later in the 22.x series, and npm. The extension works without Python in cloud mode. From the repository root run

```bash
npm --prefix extension ci
npm run build
```

1. Open `chrome://extensions/`, enable Developer mode, choose Load unpacked and select `extension/dist/`. Pin PreCue. Reload the extension and refresh existing tabs after an update.
2. Open settings. Choose a translation provider, enter its own API key if needed, save and test. Google and Microsoft translation send text online without requiring your own API key. For other compatible services, enter a trusted endpoint. ChatECNU requires an eligible account and a dedicated key.
3. Play a video. Click **译** next to the player controls or use the toolbar popup. If tab capture is needed, select **开始识别当前标签页**. Each tab runs independently. Stop sessions you no longer need.
4. To review traces, open **可观测性台**. Statistics expire after seven days, with a 120-record limit. **隐私、缓存与重置** controls recording of prompts, inputs and outputs. Turning it off and saving also removes existing trace contents. Caption history and study events are separate.

## Optional local speech recognition

On an Apple Silicon Mac, install [uv](https://docs.astral.sh/uv/getting-started/installation/) and run `./start.sh`. The launcher uses Python 3.12 and downloads the MLX Whisper weights on first use. Wait for the server at `http://127.0.0.1:8765`. Keep the listener on loopback.

Choose local MLX, copy the contents of `backend/.pansub-token` into **本地 MLX 配对令牌** and save. Alternatively set `PANSUB_CONFIG_TOKEN` in the backend environment. Upgrade both components together. HTTP requests use Bearer authentication and browser audio sockets authenticate during the handshake. Only minimal health checks and CORS preflights are public.

Local MLX handles speech recognition. A selected cloud translator can still receive transcripts and context. For local translation, configure Koboldcpp or llama.cpp with a compatible model. Saving MLX settings also syncs translation credentials to the local backend.

## Development and tests

The full suite needs Node 22.18+, Python 3.12, uv and the Chromium build for Playwright Core 1.66.0, pinned in the extension lockfile. After installing the npm dependencies, run these commands in Bash on macOS or Linux from the repository root. Use a fresh virtual environment.

```bash
extension/node_modules/.bin/playwright-core install chromium
uv python install 3.12
(
  cd backend
  uv venv --python 3.12
  uv export --locked --extra dev --no-emit-project --prune mlx-whisper | uv pip install --require-hashes -r -
)
npm test
```

On Linux add `--with-deps` to the Chromium install command if system libraries are missing. The portable setup omits MLX and uses simulated recognition. On Apple Silicon, replace the parenthesized block with `(cd backend && uv sync --locked --python 3.12 --extra dev)` to include the real runtime. Re-sync the dev extra after launching the backend if pytest is missing.

`npm test` builds, typechecks, verifies shared models and prompts, runs extension and Chromium tests, then runs pytest. Android checks are conditional on local files. These tests do not require provider credentials or a signed-in account. Existing package names, storage keys and `PANSUB_` variables remain for compatibility.

Live tests are opt-in. See [.env.example](.env.example) for `PANSUB_DEFAULT_OPENAI_KEY` and optional settings. The backend reads `.env`, while `npm run e2e:live` reads credentials from `.env.local` or the process environment. Live tests can incur charges. Use a dedicated account for `npm run e2e:login`. Never share the resulting profile, screenshots or logs.

## License

[GNU Affero General Public License, version 3 or later](LICENSE) · `AGPL-3.0-or-later`
