# DSH Chat Rewind

[简体中文](README.md) · English

Edit your last prompt and get a fresh answer in the same DeepSeek Harness chat. Earlier turns, the chat ID, and its link stay intact.

Once the reply finishes, click the curved arrow next to **Copy** under your last message. Edit the text and choose **Send again**. Press **Esc** to cancel.

<img src="docs/rewind-user-message.png" width="600" alt="DSH user message with the timestamp, Copy, and Rewind buttons beneath it">

## What do subagents remember?

Suppose you want to keep turn A and withdraw turn B.

| When the subagent participated | After you rewind B |
| --- | --- |
| Worked only in A | Its task, answer, and name remain available. |
| Created in A and contacted again in B | When the boundary is clear, both chats keep A and drop the task and answer from B. Nested agents are checked individually. |
| Created in B | The agent and its new descendants are removed. Saved references to those agents can no longer read B. |

Supports the latest plain-text prompt on macOS with DSH Desktop `0.2.2-rc.5`. Wait for active agents to finish. If A and B share an inseparable execution, the tree uses teams or external agents, or the edit would undo a separate setting change, Rewind preserves the original history. Its scope is this conversation tree. File changes, messages already sent, and snapshots previously saved in other chats remain in place.
