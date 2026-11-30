# DSH Chat Rewind

English · [简体中文](README.zh-CN.md)

Edit your last message in the same DeepSeek Harness chat. DSH removes the original message and reply from the conversation context, keeps the earlier turns, and answers the edited message. The chat link stays the same.

## Usage

Once the reply finishes, click the **↶** icon next to **Copy** under your last message. Edit the text and choose **Send again**. Press **Esc** to cancel.

Rewind works on plain-text messages in idle chats. It is unavailable in chats with subagent or team history, or when rewinding would discard a separate setting change. Actions already taken outside the chat, such as file edits, stay in effect.

## Installation

Tested on macOS with **DSH Desktop 0.2.2-rc.5**. Run `npm pack` in this repository, then open **Plugins → Installed → Add plugin** in DSH, choose the generated `.tgz` file, and enable **Chat Rewind**.
