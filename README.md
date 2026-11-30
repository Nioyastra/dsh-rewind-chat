# DSH 对话回溯

本开发分支实现了最后一次提交的编辑交互，并提供 DSH 0.2.2-rc.5 的宿主实验。编辑时，用户在最后一条回答操作栏右端点 **↶ 回溯**，修改原文，再按发送。按 Esc 可以取消，聊天记录和原输入框里的草稿都保留。当前支持单段纯文本。等待回答时提交的新消息也算最后一次提交；前一轮尚未结束、无法完整保留时，操作会等待可用条件。

**发布状态。** `0.2.0-dev.0` 是实验版本。官方 DSH 0.2.2-rc.5 缺少跨运行实例维护会话身份的接口，单独安装此包会隐藏回溯入口。此前可安装的预览版使用独立会话分支。[旧版源码与使用方法](https://github.com/Yestardays/dsh-plugin-chat-rewind/tree/v0.1.0)

## 一条聊天怎样替换最后一次提交

假设第一轮 A 已经完成，第二轮 B 发错了，纠正后是 B′。实验宿主保留用户看到的聊天 ID，为 B′ 准备独立的运行实例。它从 A 恢复实际送达的消息、回答和有效压缩记录，再将 B′ 作为普通用户消息交给 DSH。旧助手工作结束时，结果仍然送到创建它的旧实例。回溯前已经写入文件或发给外部服务的操作保留原有效果。

聊天入口始终使用第一次创建时的会话 ID。每次修订提交成功后，这个 ID 就指向最新的运行实例。已经打开的窗口和保存的工作区选择都能沿用原 ID。旧实例仍有独立日志，所以原版宿主单独读取这些数据时仍需要理解修订关系。macOS 客户端在此版本中支持的 `dsh://open` 用于唤起应用；本实验验证的具体聊天入口是工作区保存的会话 ID。[工作区恢复逻辑](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/client/ui-workspace/src/client/navigation.ts#L465-L476) · [桌面 URL 处理](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/apps/desktop/src/main.ts#L1488-L1492)

提交前，宿主再次检查最后一次提交的消息 ID 和修订号。就算 B 曾经在 A 回答期间进入过队列，也只带走 A 完整的历史。SQLite 记录当前实例和每次修改的收据，重复发送同一请求可以找回收据。替换后的消息有持久化待发送记录，避免切换成功后因进程中断丢稿。[提交校验](lib/same-chat.js) · [历史边界](lib/latest.js) · [实验宿主](host/revision-owner.mjs) · [持久化](host/generation-store.mjs)

## 验证记录

测试使用真实 DSH 宿主、临时配置和可控制返回时机的本地模型。上下文断言检查模型实际收到的消息，同时在完整提供商请求（含 `dsh_session_log`）中检索撤回标记。界面布局测试单独模拟宿主能力。

| 场景 | 结果 | 可复验的测试 |
| --- | --- | --- |
| 撤回第一条消息，或 B 在 A 回答时入队 | 首条可替换；排队的 B 被识别为最新提交，A 完成后保住整个 A，B′ 只执行一次 | [上下文](host/check-context.py)、[原生写入](host/commands/live-test.py) |
| A、B 之后各有一次手动压缩 | 保留 A 的有效压缩记录，B 的问答和压缩摘要均未进入新请求 | [压缩与重启](host/check-context.py) |
| B 的主回答仍在生成，或 B 派出的子助手稍后才回报 | 迟到回答或子助手结果只到旧实例。新建子助手拿到 A 和 B′ | [运行中的子助手](scripts/generation-host-test.py) |
| A 创建的子助手在 B 被再次叫醒 | 保留 A 已完成的报告。在修订后的会话按原名联系旧助手得到“不可用”，B 的任务和报告均未带入 | [跨轮复用](host/check-context.py) |
| 原生列表、搜索、历史分页 | 接入宿主补丁后，列表中只有原公开 ID，搜索命中 A 和 B′，旧 B 无命中。宿主重启后结果相同 | [原生只读接口](host/views/live-test.py) |
| 修改后继续普通对话、主动分支、再次回溯、重试 | 普通发送和主动分支读取当前实例；重复旧请求不会重新启用旧实例 | [原生写入](host/commands/live-test.py) |
| 在另一条聊天重新发送回溯前保存的 `@会话` 引用 | 同一段引用文本在连续两次修订后分别读到 B′ 和 B″，重启后仍读到 B″。回溯前已经送进其他聊天的快照保留当时的内容 | [跨聊天引用](host/references/live-test.py) |
| 编辑、Esc、并发改稿、明暗主题 | 最近一条消息的按钮与原生操作同行靠右。取消保留原草稿；输入变化后禁止用旧草稿覆盖新提交 | [浏览器交互](scripts/browser-test.py)、[桌面明暗主题](scripts/theme-test.py) |
| 同一聊天已在两个窗口打开 | 一个窗口点回溯、修改、发送；两边自动收到真实的新回答，旧 B 和回答消失，原输入草稿保留。连续修订两次后，刷新页面、关闭并重启浏览器和宿主，原浏览器配置自动打开最后一版。实验通过轮询修订号触发客户端重读 | [双窗口完整链路](host/follow/live-test.py) |
| 官方原版宿主 | 提交接口拒绝修订，聊天数和内容保持原样；重启后原生聊天可继续 | [官方宿主](scripts/stock-host-test.py) |
| 在临时配置卸载插件，再用原版宿主打开同一份数据 | 同一份数据出现两条原生记录，原 ID 读到旧 B。这是本版没有作为日常插件交付的原因 | [停用对照](host/check-uninstall.py) |

独立运行实例各自有真实的原生日志。宿主需要在列表、搜索、发送、工作区命令和每个已打开窗口中一致地使用当前实例；修订关系也需要在界面插件停用后继续生效。实验目录保留宿主补丁和测试适配器，打出的插件包只包含界面与提交校验。尚未激活且带旧子助手的会话会拒绝冷修订。生产接入还需给在途读取和控制更新带上修订号，以免旧窗口的迟到更新覆盖新状态。宿主需要在插件卸载后继续识别已保存的修订。

## 复验

需要 Node.js 24.9+、npm 和 Python 3。集成测试还需要 DSH 0.2.2-rc.5。原生控制器适配测试使用 macOS 桌面版捆绑的 Electron 和 CLI，进程内加载测试改动。运行目录、聊天、模型和数据库均来自临时配置。

```sh
npm ci
npm test
python3 scripts/stock-host-test.py
python3 scripts/generation-host-test.py
python3 host/views/live-test.py
python3 host/references/live-test.py
python3 host/commands/live-test.py
python3 host/check-context.py
python3 host/check-uninstall.py
python3 host/check-wake-pending.py
```

JSONL 存储专项测试可在临时目录安装固定版本的宿主存储依赖。浏览器测试需要本地 Chromium。

```sh
rewind_deps=$(mktemp -d)
npm install --prefix "$rewind_deps" @deepseek-ai/dsh-session-persistence-jsonl@0.2.2-rc.5
DSH_REWIND_TEST_DEPS="$rewind_deps" node --test host/check-generation-store.mjs
npm install --no-save --package-lock=false playwright
npx playwright install chromium
python3 scripts/browser-test.py
python3 host/follow/live-test.py
python3 scripts/theme-test.py --desktop --scheme dark
python3 scripts/theme-test.py --desktop --scheme light
```

[MIT License](LICENSE)
