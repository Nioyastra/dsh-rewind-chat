# DSH 对话回退 · Chat Rewind

在 DeepSeek Harness 桌面端或 Web 端，选中一轮已经结束的提问，回到发送它之前。**仅回退**打开空白输入框。**编辑**把原提问填成草稿，由你修改、确认并发送。新聊天自动接上之前的问答。默认会把空闲的原聊天归档，侧栏通常只留下正在继续的这一条。

比如，你先让助手规划杭州两日游，又让它安排西湖散步。现在想试试雨天方案。选中“安排西湖散步”那一轮并回退，新聊天仍然知道行程有两天。你可以直接问雨天去哪，或者先把散步要求改好再发。

![在 DeepSeek Harness 桌面端选中第二轮提问](docs/rewind-dialog.png)

## 安装

已验证 **DSH 0.2.2-rc.5**。桌面端先启动过一次，再完全退出。从 [GitHub Release](https://github.com/Yestardays/dsh-plugin-chat-rewind/releases/tag/v0.1.0) 下载 `dsh-plugin-chat-rewind-0.1.0.tgz`，在下载目录用 **Desktop 自带的** `dsh` 安装，然后重新打开应用。

```sh
dsh plugin --profile desktop add ./dsh-plugin-chat-rewind-0.1.0.tgz
```

使用独立 Web 版时，把命令里的 `desktop` 改为 `web`，重启对应宿主。卸载桌面插件使用 `dsh plugin --profile desktop remove dsh-plugin-chat-rewind`。插件直接加载发布包里的 JavaScript。[DSH 桌面运行时与配置说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/apps/desktop/README.md#bundled-command-runtime)

## 怎样回退

1. 在历史回答下点击 **回退到本轮之前**。也可以用会话顶部的 **回退对话** 图标选择其他轮次。
2. 核对弹窗中的轮次和提问。点 **仅回退** 从空白输入框继续，点 **编辑** 载入原文。打开分支本身不会发起模型请求。
3. 当前窗口会自动切换到新聊天。修改后使用 DSH 原生发送按钮。默认勾选 **回退后归档原聊天**。新的输入框准备好后，空闲的原聊天会从默认侧栏移走。如果希望两条都显示，可以取消勾选。

原对话归档后，在侧栏的筛选器切到 **全部对话（显示已归档）**，找到原聊天并取消归档，就能找回所选轮次之后的内容。原会话仍有子助手、命令或生成任务在运行时，插件会保留它，让工作正常结束。对于创建过 DSH 托管 Git 工作树的原会话，也保留原聊天，避免触发宿主的工作树清理。新聊天可以照常使用。DSH 归档会取消原聊天的置顶。[DSH 会话管理](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/client/ui-workspace/README.md#managing-sessions)

单条纯文本支持载入原文。图片、附件、多段内容，以及助手工作期间追加指令形成的多输入轮次，可以整轮回退；在新输入框里重新选择要发送的内容。正在生成的目标轮次需要等它结束。只有排队记录、缺少可核对起点的导入历史，以及子助手自己的内部聊天都不作为可编辑的独立提问。

## 回退后还记得什么

设 A 是保留的一轮，B 是选中回退的一轮。下表整理了在标准模式下实际检查过的行为。实验使用打包后的插件、DSH 宿主和可暂停响应的本地测试模型。验证依据包括持久化事件、实际发出的模型请求，以及随请求携带的 `dsh_session_log`。

| 条件 | 新分支中的结果 |
| --- | --- |
| 回退第一条提问，暂时不发送 | 新分支没有发起模型请求。随后发送修改稿，实际请求中只有新提问及正常系统上下文，旧问答标记均未出现。 |
| A、B 先后完成，再编辑 B | 保留 A 的提问和回答，发送草稿 B′ 时没有旧 B 或旧回答。从原会话（如已归档，先取消归档）仍能看到并续接旧 B。 |
| A 还在回答时 B 已入队 | 保住 A 的完整回答。相同输入下，原生分支截到 A 结束会重新执行 B；插件分支只执行手动发送的 B′。 |
| A 入队后改过草稿，实际送达的是新版本 | 保留实际送达的 A 和回答。早期草稿在原日志里可查，在分支的持久化事件和模型请求中均未出现。 |
| B 后做过上下文压缩 | 回退 B 后，新请求中保留 A，排除旧 B、旧回答以及包含它的后续压缩摘要。 |
| B 之前已有两次有效压缩 | 两个已完成的检查点随历史保留，模型实际使用最新有效摘要。对新聊天再次回退并两次重启后，新子助手也只收到该保留的摘要和新指令。 |
| 达到 DSH 自动压缩阈值，B 正在排队 | 若自动压缩属于 A，分支保留 A 已经完成的摘要；若压缩在 B 的轮次才开始，旧摘要随 B 移出，新聊天可按自己的上下文重新压缩。 |
| 手动执行 `/compact` 的中途排入 B | 分支回到这次未完成的压缩之前，保留 A 的原始问答和更早已完成的历史。重启后分支能继续聊天，也能重新完成 `/compact`。 |
| A 和 B 各带一张图片 | 整轮回退 B 后，A 的图片仍可按原引用读取。发给模型的请求保留 A 的图片引用，排除 B 的图片 ID、文件名和旧问答。 |
| B 启动子助手，它在回退后才完工 | 迟到结果回到原会话。新分支可以创建自己的子助手，新助手的请求中保留 A 和新指令。 |
| A 的子助手已交回报告，B 又给它派了任务 | 新分支保留 A 的历史报告。按原名再次联系旧助手时，DSH 报该助手不可用。B 的迟到结果只送回原会话。 |
| 空闲时归档原聊天 | 默认侧栏只显示新聊天；切换筛选后仍能找到原聊天。归档遇到运行中的子助手时，DSH 拒绝归档，两边仍可继续。 |
| 重启 DSH 后继续分支 | 普通编辑和 A 运行期间排入 B 的两个分支都保住 A 和新问答，旧 B 没有重现。 |

**范围是对话。** 已写入工作区的文件、已执行的命令、外部服务里的数据和第三方插件自己的存储各有独立的生命周期。原聊天和旧助手依然存在。本插件也不会从保留的 A 中删除当时已经存在的同名事实。日后让助手主动读取原聊天记录、共享文件或其他记忆来源，仍可能重新获得其中的信息。对于已经使用过 SiriLee/dsh-rewind 原地回退的聊天，本版会识别其回退标记并停止创建分支，以免旧日志里隐藏的轮次重新出现。其他插件自定义的历史改写或记忆来源未经兼容验证。

### 为什么不能只截到上一轮回答

DSH 以追加事件记录一次对话。用户可以在 A 运行期间提交 B，宿主先把 B 写入待处理队列，等 A 结束才把 B 作为下一轮提问送进模型。这样，B 的入队事件会排在 A 的回答**之前**。直接复制到 A 结束的那行，两者都会被复制。

插件找出目标输入和已结束的上一轮，生成独立会话。它保留先前轮次实际消费过的输入及回答，按新的队列位置重建两条待处理队列的历史变更，排除仍未消费的输入。同一条排队消息可以在送达前改稿，只有实际送达的版本进入分支记录。原始事件序号保持连续，供压缩记录和历史引用使用。DSH 以独立会话身份创建分支，继承的子助手目录只作为历史留存。旧助手后来的工作仍归原会话。实现与宿主依据见 [历史处理](lib/history.js)、[分支创建](lib/rewind.js)、[原生分支构造](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/core/session/src/fork.ts) 和 [子助手目录投影](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/subagent/subagent/src/catalog.ts)。

[SpookySandwich 的消息编辑插件](https://github.com/SpookySandwich/dsh-plugin-message-edit)提供消息版本计数和分支树。本插件把操作集中在“从这一轮之前重新考虑”，支持空白回退、手动发送和可复验的历史隔离。

## 复验

需要 Node.js 24.9 或更新版本、npm、Python 3，以及可执行的 `dsh` 0.2.2-rc.5。集成测试在临时配置中安装测试材料，使用回环地址上的确定性模型，无需真实模型密钥。

```sh
npm ci
npm test
python3 scripts/live-test.py
python3 scripts/retained-worker-test.py
python3 scripts/compaction-test.py
python3 scripts/compaction-queue-test.py
```

[宿主链路测试](scripts/live-test.py)覆盖上表里的首轮、排队、原生分支对照、压缩、新子助手和重启。[原子助手复用实验](scripts/retained-worker-test.py)让同一子助手先完成 A、再接收 B，控制它在回退后才回报。

[压缩检查点实验](scripts/compaction-test.py)在原生 DSH 中使用两条约 80 KB 的合成输入和缩小的测试模型窗口触发自动压缩，并检查实际请求。[排队时手动压缩实验](scripts/compaction-queue-test.py)暂停摘要响应，在压缩开始与结束之间送入 B。

可选的[浏览器交互测试](scripts/browser-test.py)使用 Playwright 和 Chromium，在真实 DSH Web 界面核对键盘操作、回退、草稿、发送和原草稿保留。

```sh
npm install --no-save --package-lock=false playwright
npx playwright install chromium
python3 scripts/browser-test.py
python3 scripts/theme-test.py --desktop --scheme dark
python3 scripts/theme-test.py --desktop --scheme light
```

## 插件市场

本仓库提供可安装发布包和[社区目录条目](marketplace/Yestardays__dsh-plugin-chat-rewind.yml)。社区市场要求公开仓库创建满一天、带有 `dsh-plugin` 主题，并通过其 CI 和维护者审核。收录后，配置了该社区源的客户端可从市场查找插件。[市场贡献指南](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md)

[MIT License](LICENSE)
