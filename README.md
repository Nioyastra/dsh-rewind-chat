# DSH 对话回溯

简体中文 · [English](README.en.md) · [DSH 插件市场项目](https://github.com/dsh-market/dsh-market)

在原来的 DeepSeek Harness 聊天里修改最后一条消息，让助手重新回答。之前的问答和聊天链接都会保留。

## 预览

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/preview-dark.webp">
  <source media="(prefers-color-scheme: light)" srcset="docs/preview-light.webp">
  <img src="docs/preview-light.webp" width="760" alt="在 DSH 的最后一条用户消息下点回溯，修改文字并重新发送，新的回答出现在原聊天里。">
</picture>

[浅色预览](docs/preview-light.webp) · [深色预览](docs/preview-dark.webp)

## 为什么使用

把城市名、文件名或需求写错了？再发一句「我刚才说错了」，原话和回答还在聊天里。用回溯改正那条消息，后续对话就从改好的版本继续。

## 安装

**从插件市场安装。** 在 DSH 的「插件市场」搜索 **对话回溯** 或 `chat rewind`，选择 [Yestardays/dsh-plugin-chat-rewind](https://awesome-dsh-plugin.com/p/Yestardays/dsh-plugin-chat-rewind/) 并安装。如果暂时搜不到，可以使用下面的安装包。

**使用安装包。** 在 DSH 侧栏打开「插件」→「添加插件」，把下面的地址粘到「包名或地址」，按提示安装并启用。

```text
https://github.com/Yestardays/dsh-plugin-chat-rewind/releases/download/v0.3.0/dsh-plugin-chat-rewind-0.3.0.tgz
```

## 怎么用

等回答结束，点你最后一条消息下方「复制」旁的 <img src="docs/rewind.svg" width="16" height="16" align="absmiddle" alt="回溯">，改好后点 **重新发送**。按 **Esc** 可取消编辑。

## subagent 也会忘掉撤回的内容吗？

比如，你让一个 subagent 查杭州的天气。等它答完，又让它查上海。现在把「上海」改成「苏州」并重新发送。

- 如果两次都找了**同一个 subagent**，它还记得杭州。查上海的要求和回答会一起从你和它的聊天记录中移除。
- 如果查上海时才**新建了 subagent**，它的整段对话都会撤回。它为这次任务创建的其他 subagent 也会一并移除。
- 如果它还在查杭州时就收到了查上海的任务，而且**两次工作分不开**，这次就无法回溯。原来的记录都会保留。

每个 subagent 都有自己的聊天记录。插件先逐个核对这条消息发出前各自做到了哪一步，确认后再一起更新相关记录。

<img src="docs/subagent-rewind.zh.svg" width="760" alt="回溯时逐个核对 subagent 的记录。两轮工作能分清，就一起更新主聊天和 subagent 的记录。分不清则保留原记录。">

## 兼容与边界

**正式版 `v0.3.0` 支持 macOS 上的 DSH Desktop `0.2.2-rc.5`。** 市场按发布包的版本声明判断兼容性。

<details>
<summary>其他版本的实测结果（Apple Silicon）</summary>

原发布包只允许在 `0.2.2-rc.5` 上安装。为验证其他版本，我们只调整了临时测试包的版本声明，插件运行代码与正式版相同。

| DSH 版本 | 实测结果 |
| --- | --- |
| `0.2.2-rc.2`、`0.2.2-rc.3` | 在官方桌面客户端编辑并重新发送成功。主聊天和复用的 subagent 都保留上一轮，撤回本轮。 |
| `0.2.2-rc.4` | 官方运行时和浏览器界面通过了相同的测试，覆盖主聊天和 subagent 的回溯。未验证该版本的独立 macOS 桌面安装包。 |
| `0.2.1-rc.5`、`0.2.2-rc.1` | 即使在没有创建 subagent 的标准聊天里，重新发送也会被宿主拒绝，原记录保留。 |
| `0.2.3-alpha.2`、`0.2.3-alpha.3` | 官方桌面客户端能正常聊天，但没有显示回溯按钮，宿主也拒绝提交修改。 |
| `0.2.3-alpha.1` | 未取得桌面端结论。独立测试的官方运行时在加载插件前就已启动失败。 |

</details>

- **消息**　请从主聊天编辑最近一条纯文本消息，带图片或附件的消息暂不支持。
- **时机**　等主聊天和 subagent 完成当前任务、队列清空、上下文压缩结束，再点回溯。
- **旧聊天**　只要现有记录能分清两轮任务，旧聊天也可以回溯。记录不足、涉及团队或外部 agent，或回溯会覆盖单独的设置更改时，插件会保留原记录。
- **影响范围**　回溯只改这组聊天记录。已经修改的文件、发出的消息，以及其他聊天先前保存的副本都会保留。
