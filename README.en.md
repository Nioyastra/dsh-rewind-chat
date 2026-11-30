# DSH Chat Rewind

[简体中文](README.md) · English

Edit your last message and get a fresh answer in the same DeepSeek Harness chat. Earlier messages and the chat link stay intact.

Once the reply finishes, click <img src="docs/rewind.svg" width="16" height="16" align="absmiddle" alt="Rewind"> next to **Copy** under your last message. Edit the text and choose **Send again**.

## Does my subagent forget the message too?

Say you ask a subagent for the weather in Hangzhou. After it answers, you ask about Shanghai. Then you change “Shanghai” to “Suzhou” and send again.

- **Same subagent.** It still remembers Hangzhou. The Shanghai request and answer are removed from both your chat and the subagent’s chat.
- **A new subagent just for Shanghai.** Its whole chat is removed, along with the chats of any helpers it created for that task.
- **Overlapping tasks.** If the Shanghai request reached the subagent while it was still checking Hangzhou and the two jobs can’t be separated, Rewind keeps the original chats and declines the edit.

<details>
<summary>Supported chats</summary>

Supports the latest plain-text message in DSH Desktop `0.2.2-rc.5` on macOS. Wait for active subagents to finish. Rewind preserves the original chats if they involve teams or external agents, or if editing would undo a separate settings change. It only changes chat history. File edits, messages already sent, and copies saved in other chats remain in place.

</details>
