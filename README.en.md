# dsh-rewind-chat

[简体中文](README.md) · English · [DSH Plugin Market project](https://github.com/dsh-market/dsh-market)

**Correct your last instruction while the reply is still running, and rewind the subagents that worked on it.** A reused subagent keeps its earlier work. A subagent created for the withdrawn task can be removed together with its descendants.

## Does my subagent forget the message too?

Say you ask a subagent for the weather in Hangzhou. After it answers, you ask about Shanghai. While it is working, you change “Shanghai” to “Suzhou” and send again.

- **Same subagent.** It still remembers Hangzhou. The Shanghai request and any partial answer are removed from both your chat and the subagent’s chat.
- **A new subagent just for Shanghai.** Its whole chat is removed, along with the chats of any subagents it created for that task.
- **Overlapping tasks.** If the Shanghai request reached the subagent while it was still checking Hangzhou and the two jobs can’t be separated, Rewind keeps the original chats and declines the edit.

Each subagent has its own chat history. Rewind checks how far each had gotten before your message, then updates the main chat and all affected subagent chats together.

<img src="docs/subagent-rewind.en.svg" width="760" alt="Rewind checks each subagent. If the tasks can be separated, it updates the main and child chats together. Otherwise it keeps all original chats.">

## Rewinding a running task

1. Click <img src="docs/rewind.svg" width="16" height="16" align="absmiddle" alt="Rewind"> next to **Copy** under your latest plain-text message in the main chat. The editor opens with your original text. You can type while Rewind asks the main agent and the subagents working on that task to stop.
2. The editor shows which subagent histories will be kept, shortened, or removed. Choose **Send again** once. If an agent is still stopping, Rewind waits, checks the histories again, and submits the correction in the same chat.
3. **Press Esc if you change your mind.** If Rewind interrupted the task, it discards your draft and runs the original prompt again. If the task had already finished or you had already stopped all the affected work yourself, Esc just closes the editor. Running the prompt again may repeat tool calls. Existing file edits and messages already sent to external services remain in effect.

**You can also edit a follow-up sent during a reply.** If DSH first read the follow-up in a later step, click Rewind under that message. The earlier reply and tool results stay in the chat, and only the edited follow-up runs again. This also works in older, completed chats. If DSH read both inputs in the same step, the button explains why they cannot be separated.

If another window submits a new prompt, or a subagent is working on two tasks that cannot be separated, the editor explains the conflict and keeps your draft. You can check again once the situation changes.

- **Messages.** Edit the latest plain-text message from the main chat. Messages with images or attachments are unsupported.
- **Pending work.** Independent queued input, context compaction, or ambiguous ownership can delay or prevent a rewind.
- **Existing chats.** Older chats can be rewound when their saved history shows where the tasks separate. Rewind preserves the original chats if that history is insufficient, teams or external agents are involved, or editing would undo a separate settings change.
- **Scope.** Rewind only changes this group of chats. File edits, messages already sent, and copies saved in other chats remain in place.

## Preview

### Light · Edit and send again

<img src="docs/preview-light.en.webp" width="760" alt="Rewind while the weather subagent is checking Shanghai. Change the city to Suzhou, review the affected history, and send again. The Hangzhou reply stays in the same chat.">

### Dark · Press Esc to rerun the original

<img src="docs/preview-dark.en.webp" width="760" alt="Interrupt the Shanghai lookup with Rewind and edit the city to Suzhou. Press Esc to discard the draft. The Shanghai lookup runs again in the same chat.">

## Installation

In DSH’s plugin market, search for `dsh-rewind-chat` and install the entry by **Yestardays**. [View the market listing](https://awesome-dsh-plugin.com/p/Yestardays/dsh-rewind-chat/)

You can also open **Plugins → Add plugin** in the sidebar. Enter `dsh-rewind-chat` under **Package name or address**, then follow the prompts to install and enable it. The package name and the GitHub URL below both install the same latest stable release.

```text
https://github.com/Yestardays/dsh-rewind-chat/releases/latest/download/dsh-rewind-chat.tgz
```

**Upgrading from the old package.** Let any rewind finish, then remove `dsh-plugin-chat-rewind` under **Plugins** in the same DSH profile. Install `dsh-rewind-chat` and restart DSH. Your conversations and subagent histories carry over.

**Try the current source.** Run `npm pack` in the repository root and enter the absolute path of the resulting `.tgz` in DSH’s **Add plugin** dialog.

## Compatibility and limits

v0.8.0 supports DSH `0.2.2-rc.2` through `0.2.2-rc.5` on macOS, Linux and Windows x64. On Windows, store DSH chats on a local NTFS drive. Rewinding the main chat and its subagents together also requires NTFS transaction support on that drive.
