# DSH Chat Rewind

[简体中文](README.md) · English · [DSH Plugin Market project](https://github.com/dsh-market/dsh-market)

Edit your last message and get a fresh answer in the same DeepSeek Harness chat. Earlier messages and the chat link stay intact.

## Preview

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/preview-dark.en.webp">
  <source media="(prefers-color-scheme: light)" srcset="docs/preview-light.en.webp">
  <img src="docs/preview-light.en.webp" width="760" alt="Click Rewind under the last user message in DSH, edit the text, and send again. The new answer appears in the same chat.">
</picture>

[Light preview](docs/preview-light.en.webp) · [Dark preview](docs/preview-dark.en.webp)

## Why use it?

A follow-up like “I meant Suzhou” leaves the wrong city and its answer in the chat. Rewind lets you fix the original message so the next turn starts with the correction. It works just as well for a mistyped filename or a requirement.

## Installation

**From the plugin market.** In DSH’s plugin market, search for **chat rewind** or **edit message** and install [Yestardays/dsh-plugin-chat-rewind](https://awesome-dsh-plugin.com/p/Yestardays/dsh-plugin-chat-rewind/). If it hasn’t appeared in your results yet, use the release package below.

**From the release package.** In the DSH sidebar, open **Plugins → Add plugin**. Paste the URL below into **Package name or address**, then follow the prompts to install and enable it.

```text
https://github.com/Yestardays/dsh-plugin-chat-rewind/releases/download/v0.3.0/dsh-plugin-chat-rewind-0.3.0.tgz
```

## Usage

Once the reply finishes, click <img src="docs/rewind.svg" width="16" height="16" align="absmiddle" alt="Rewind"> next to **Copy** under your last message. Edit the text and choose **Send again**. Press **Esc** to cancel.

## Does my subagent forget the message too?

Say you ask a subagent for the weather in Hangzhou. After it answers, you ask about Shanghai. Then you change “Shanghai” to “Suzhou” and send again.

- **Same subagent.** It still remembers Hangzhou. The Shanghai request and answer are removed from both your chat and the subagent’s chat.
- **A new subagent just for Shanghai.** Its whole chat is removed, along with the chats of any helpers it created for that task.
- **Overlapping tasks.** If the Shanghai request reached the subagent while it was still checking Hangzhou and the two jobs can’t be separated, Rewind keeps the original chats and declines the edit.

Each subagent has its own chat history. Rewind checks how far each had gotten before your message, then updates the main chat and all affected subagent chats together.

<img src="docs/subagent-rewind.en.svg" width="760" alt="Rewind checks each subagent. If the tasks can be separated, it updates the main and child chats together. Otherwise it keeps all original chats.">

## Compatibility and limits

**Release `v0.3.0` supports DSH Desktop `0.2.2-rc.5` on macOS.** The market checks compatibility against the published package’s version declaration.

<details>
<summary>Tests on other versions (Apple Silicon)</summary>

The published package accepts only `0.2.2-rc.5`. To test other versions, we changed only the version declarations in temporary test packages. The plugin code was identical to the release.

| DSH version | Observed behavior |
| --- | --- |
| `0.2.2-rc.2`, `0.2.2-rc.3` | Edit and resend worked in the official desktop apps. The main chat and a reused subagent both kept the earlier turn and dropped the withdrawn one. |
| `0.2.2-rc.4` | The official runtime and web UI passed the same main-chat and subagent rewind checks. We did not verify a standalone macOS desktop build. |
| `0.2.1-rc.5`, `0.2.2-rc.1` | The host declined the edit even in a standard chat with no subagent. The original history stayed intact. |
| `0.2.3-alpha.2`, `0.2.3-alpha.3` | Ordinary chats worked in both official desktop apps. The Rewind button was absent and the host declined the edit. |
| `0.2.3-alpha.1` | Desktop compatibility is unverified. The standalone host failed to start before it loaded the plugin. |

</details>

- **Messages.** Edit the latest plain-text message from the main chat. Messages with images or attachments are unsupported.
- **Timing.** Wait for the main chat and its subagents to finish, the message queue to clear, and any context compaction to complete.
- **Existing chats.** Older chats can be rewound when their saved history shows where the tasks separate. Rewind preserves the original chats if that history is insufficient, teams or external agents are involved, or editing would undo a separate settings change.
- **Scope.** Rewind only changes this group of chats. File edits, messages already sent, and copies saved in other chats remain in place.
