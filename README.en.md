# DSH Better Chat

[![Release](https://img.shields.io/github/v/release/SamuelChung2010/dsh-better-chat?include_prereleases&label=release)](https://github.com/SamuelChung2010/dsh-better-chat/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.3.0--rc.1-5b6ee1)

[简体中文](README.md) | **English**

**A native Chat mode alongside Agent in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).** Ask questions about local files and check the cited sources, bring your DeepSeek chats and memories with you, and hand a conversation to Agent when you’re ready to act.

[Quick start](#quick-start) · [Core features](#core-features) · [Documentation](#documentation) · [What's new](CHANGELOG.md)

![DSH Better Chat interface demo](https://raw.githubusercontent.com/SamuelChung2010/dsh-better-chat/main/assets/dsh-better-chat-readme.gif)

**v1.3.1**  Adds DSH 0.4.0-rc.1 workspace and account-authentication compatibility while keeping background generation. [See changes](CHANGELOG.md)

## Quick start

Requires **DeepSeek Harness `>=0.3.0-rc.1`** on Windows or macOS, and a signed-in DeepSeek account or API key.

```sh
dsh plugin add @samuelchung2010/dsh-better-chat
```

Restart DSH or reload the plugin, then select **Chat** at the top of a blank page. If prompted, refresh the browser UI. Choose your sign-in method under **Chat Settings → Authentication**.

**Upgrading from DSHift?** Remove the old `@samuelchung2010/dshift` plugin before adding the new package. Your chats, memories, and knowledge bases stay in the same data directory.

<details>
<summary>Other ways to install</summary>

To install the latest code from `main`:

```sh
dsh plugin add github:SamuelChung2010/dsh-better-chat
```

You can also select this repository directory from **Plugins**, or install a `.tgz` from [GitHub Releases](https://github.com/SamuelChung2010/dsh-better-chat/releases). Extract a `.zip` before installing from its directory.

</details>

## Core features

### Chat and Agent, side by side

The shared `Chat | Agent` switch moves between two views in the same window. Chat has its own conversations, search, drafts, and composer. Agent has its own sessions and workspaces. Switching preserves unsent drafts. The switch appears only on blank pages. Opening an existing conversation or sending the first message hides only the switch. It reappears when you return to a blank page.

### Chat → Agent handoff

When the discussion is ready, click **Hand off to Agent**. DSH Better Chat turns it into an editable task brief, lets you pick or create a Harness workspace, then opens a real Agent session with that brief as the first prompt.

### Local knowledge base

Choose **Knowledge Base** from the composer's **+** menu and add a local folder with the native directory picker, for example `C:\Users\Zhong\iCloudDrive\School\Grade 11`. Ask a question in that conversation and Chat finds the relevant files in the enabled folders, reads the needed excerpts, and answers from the original material without a manual upload each time.

- Multiple knowledge bases, enabled per conversation. The composer shows the active bases, and each conversation keeps its own selection.
- PDF, PPTX, DOCX, TXT, and MD are supported first. Answers cite the file name and, when available, the PDF page or PPTX slide number.
- Search and text extraction run on this machine. Only the few excerpts matching the question are sent with the turn; the whole folder is never uploaded.
- Folders are accessed read-only. The Host proves the resolved path stays inside the chosen root and rejects traversal and symbolic-link or junction escapes; neither scanning nor reading writes, renames, deletes, or moves an original file.
- When nothing matches, the answer says so explicitly instead of pretending to have read the courseware.

### DeepSeek chat import

Import an official DeepSeek App / web export ZIP locally. Titles, timestamps, thinking, search sources, answer branches, and recoverable images are preserved. Re-imports are deduplicated, and imported conversations can be continued or handed to an Agent.

### Long-term memory and migration

Cross-conversation memory is stored locally, separately from chat history. Long-term memory is on by default, and **automatic extraction is off by default**. You can enable extraction in **Chat settings**. DSH Better Chat supports relevance-based memory injection, Memory Summary, Ask or Update, and imports from ChatGPT / Claude / Gemini. Turning off long-term memory stops retrieval, injection, and extraction.

### Document editing

Turn on **Documents** in the Chat composer to create or edit Word, Excel, and PowerPoint files, or to generate a PDF. Track progress and send additional instructions while the task runs. When it finishes, open or download the files from chat, or preview supported formats.

### Voice input

Click the microphone to the right of the Chat composer to start recording, and click it again to stop. The browser converts the recording to 16 kHz mono PCM16 WAV for transcription. The transcript is inserted at the current caret without replacing existing text or sending automatically.

- Recording shows a timer, the active microphone, and a live level meter; cancel at any time. Switching conversations or modes stops the task and releases the microphone.
- One recording can be up to 120 seconds / 8 MiB. Recognition is non-streaming.
- **Settings → Voice input** lists and selects microphones. A local silence check runs after recording, so a wrong or muted device is reported before upload.
- Voice input uses a DeepSeek API key when available. Without a key, it can use the official DSH voice-input service if the experimental bundle is enabled. Otherwise it prompts for an API key.

### Read aloud

Every finished reply has a **Read aloud** button: it hands that reply to DeepSeek cloud speech synthesis and plays the returned audio in the browser, and a second click stops it. Reading is billed per character; one reply reads up to 6,000 characters, and longer replies say that only the first part was read.

- It uses the same authentication as Chat: either the DeepSeek account sign-in or an API key.
- Starting another reading or switching conversations stops the previous one.

## Other features

- **Web search and deep thinking**: independent composer toggles; answers carry numbered citations and a collapsible source list.
- **Attachments and images**: PDF / Word / PowerPoint parsing, image input, and `user_data` for text, code, spreadsheets, and ebooks.
- **Models and reasoning effort**: `deepseek-flash` / `deepseek-v4-pro`, with model and `Off / Low / High / Max` in one two-level menu, saved per conversation.
- **Conversation management**: folders, pinning, archive, history search, message editing, regeneration, answer versions, and continue-from-prefix.
- **Markdown / LaTeX / Mermaid**: highlighted and copyable code, formulas including `\boxed{}`, Mermaid diagrams; unsupported syntax falls back to source with an explanation.
- **Native-feeling interface**: English and Chinese, light and dark themes, responsive layout, and Windows / macOS styling.
- **Zero additional npm runtime dependencies.** DSH Better Chat runs in the Harness environment.

## Usage and authentication

On a blank page, the shared `Chat | Agent` switch appears at the top. Chat needs authentication on first use: open **Chat settings → Authentication** and choose the DSH account or an API key. The default lookup order is:

1. API key saved in Chat settings (`DEEPSEEK_CHAT_API_KEY`)
2. `DEEPSEEK_API_KEY` from the DSH credential store or environment
3. The signed-in DeepSeek account (credentials are released by the DSH Host)

API keys and account credentials stay in the DSH Host process and are never sent to the browser. Enter sends, Shift + Enter inserts a newline, and the send key can be changed to Ctrl + Enter. Enter during an IME composition commits the candidate; it does not send. For voice input, see the [configuration guide](docs/configuration.md#认证).

See the [user guide](docs/user-guide.md) for everyday workflows and [configuration](docs/configuration.md) for authentication and options. The detailed guides are currently written in Chinese.

## Privacy, compatibility, and limitations

- Chat history, long-term memory, import staging, and imported images stay under `$DSH_HOME/deepseek-chat/`. Knowledge base configuration lives in `knowledge.json` in the same directory; the folders themselves stay where they are. Import ZIPs are never uploaded. Chat, web search, file parsing, and memory extraction call the DeepSeek API on demand and may incur usage costs.
- Knowledge base search and text extraction run locally. Only the matching excerpts are added to the current request as context, and each answer lists the files that were actually used.
- Voice input sends the current recording to the DeepSeek ASR endpoint when using an API key, or hands it off to the official DSH voice-input service when using that fallback. Audio is processed in browser memory only; it is not written to disk or saved in chat history.
- DSH Better Chat is an independent plugin. Its workspace and account-authentication interfaces were checked against DSH `0.4.0-rc.1`, and it remains compatible with DSH `>=0.3.0-rc.1`. Windows and macOS desktop interfaces were checked on real devices in earlier releases. The Web UI has undergone limited performance testing. Full Web compatibility still needs verification.
- Math support is a chat-focused LaTeX subset. Mermaid covers flowcharts, sequence diagrams, pie charts, and basic class diagrams; unsupported syntax falls back to source instead of failing.
- Switch chats, start a new chat or return to Agent while replies run. Up to three conversations generate at once. Stop an individual reply from the sidebar before editing that conversation. `deepseek-v4-pro` does not support image understanding.
- Voice input is non-streaming, up to 120 seconds / 8 MiB. Available microphones depend on which input devices the operating system exposes.
- The first knowledge base version uses lightweight file-name and body matching, not embeddings or vector RAG. A scanned PDF with no text layer is reported as unreadable; there is no OCR.
- The first mount of a 500-message dense conversation still takes about 3 seconds; that one-time cost is outside the typing path.

See [limitations](docs/limitations.md) for the full list and platform/test boundaries.

## Beta 4 long-chat performance

In a synthetic 500-message Markdown-heavy chat, typing latency fell from 118.3 ms to 14.5 ms at P95.

<details>
<summary>Benchmark setup and results</summary>

Beta 4 rebuilds client subscriptions and render isolation: typing no longer re-renders historical messages, Markdown, or the sidebar, and streaming updates only the current answer. Measured on Windows 11, Intel Core Ultra 5 228V / 31.5 GB, Chrome 158 headless, the real DSH Web UI, with **synthetic conversations**:

| Scenario | Before P95 | After P95 |
| --- | --- | --- |
| 500 messages, dense Markdown | 118.3 ms | **14.5 ms** |
| 500 messages, regular content | 32.0 ms | **16.6 ms** |
| 300 messages, regular content | 22.2 ms | **8.2 ms** |

A normal keystroke now causes **zero** re-renders of historical messages, Markdown, or `renderBlocks`. P95 is the delay from the input event to a task after paint; these are local synthetic results and do not represent every user or macOS / Electron. See the [performance report](docs/perf/long-chat-performance.md) for method, raw data, and remaining bottlenecks.

</details>

## Documentation

| Document | Contents |
| --- | --- |
| [User guide](docs/user-guide.md) | Chat, search, attachments, knowledge bases, sessions, handoff, import, and memory workflows |
| [Architecture](docs/architecture.md) | Host / client split, state, streaming protocol, rendering, and import pipeline |
| [Configuration](docs/configuration.md) | Authentication, Host options, data storage, and model preferences |
| [Development](docs/development.md) | Build, tests, checks, performance benchmarking, and local install |
| [Limitations](docs/limitations.md) | Compatibility, feature boundaries, and performance test scope |
| [Memory integration](docs/memory-integration.md) | Imported-conversation and memory-extraction contract |
| [Performance report](docs/perf/long-chat-performance.md) | Beta 4 root causes, fix, and before/after data |
| [Changelog](CHANGELOG.md) | Release history with GitHub Releases links |

## Feedback, contributing, and license

- Questions and bugs: [GitHub Issues](https://github.com/SamuelChung2010/dsh-better-chat/issues)
- Contributing: see the [development guide](docs/development.md). Run the tests and checks before submitting, and never include real chat logs or secrets.
- Packages and checksums: [GitHub Releases](https://github.com/SamuelChung2010/dsh-better-chat/releases)

DSH Better Chat is released under the **MIT** license. See [LICENSE](LICENSE).
