# dsh-chat-knowledge（知识汇总）

把 DeepSeek 网页版对话里值得沉淀的内容，提炼成知识卡片，逐条同步到 ima 知识库。

> 依赖 DeepSeek 网页版**非官方**只读接口（cookie auth-token）与 ima 官方 OpenAPI；接口变动可能随时失效，请理性使用。

## 安装

- **DSH「发现」索引安装**：插件页开启实验性的「自定义插件索引」，添加索引源 `https://ik-new.github.io/dsh-chat-knowledge/market/index.json`（本仓库 `market/` 目录发布为 GitHub Pages 后）。
- **手动安装**：`git clone` 本仓库后，在 DSH profile 里以本地路径安装（`dsh plugin add <目录>`）。
- 本仓库带 `dsh-plugin` 采集关键词与 GitHub topic，会被社区目录（如 dsh-plugin-shop）自动收录。

## 开源协议

[Apache-2.0](LICENSE) — 可自由使用、修改、商用；需保留版权声明与修改说明，含明示专利授权。

## 使用

1. 左侧栏点【知识汇总】进入工作区。
2. 右上角【设置】→ 粘贴 DeepSeek `auth-token`（浏览器登录 chat.deepseek.com 后 F12 从 Cookies 复制）与 ima 凭证（ima.qq.com/agent-interface 生成）。
3. 「知识库」页搜索并绑定目标知识库；「总结与模型」页调窗口天数（默认 7，上限 180）、增量汇总开关、可选每日自动总结与提炼模型。
4. 回工作区点【开始总结】→ 候选卡片逐条陈列 → 勾选 → 【导入选中】。卡片按领域自动归档到知识库下的同名文件夹。
5. 导入全程有进度横幅（逐张 done/total + 失败原因）；设置→【导入记录】查每批导入的明细（成功/失败/卡片标题/ima media_id，本机保留最近 50 批）。

## 增量汇总（默认开启）

以 DeepSeek 的 `chat_session_id` 为键记录「每个会话上次分析到哪」（updatedAt / 最后消息时间）。再次总结时：

- 会话没有任何更新 → 连消息接口都不调用；
- 会话有新消息 → 只把 `lastMsgTime` 之后的新消息喂给模型，并把该会话已有卡片的正文附在提示词里，让模型输出同名卡的完整合并稿（按标题覆盖旧卡，正文不丢）；
- 首次就不足 4 条消息的会话记 `short` 标记，不再反复拉取；增量切片不足 4 条则不记标记、等攒够再分析；
- 设置页可【清空增量标记】回到全量。标记表见 `lib/store.js` 的 `sessions` 表（domain version 2，兼容读 v1 旧文件）。

## 机制

- 读取：Node 直连 chat.deepseek.com 只读接口（非官方，凭证=cookie auth-token）。
- 提炼：宿主 `ctx.llm` 无状态调用；卡片带 操作层/策略层/认知层 + 领域 + 标签，指纹去重防重复新建。
- 同步：ima 官方 OpenAPI（import_doc → add_knowledge；领域文件夹 ensure 复用）。
- 定时：设置开启后托管一个每日 schedule 任务，触发 agent 调 `knowledge_summary` 工具。
- 凭证：全部存 DSH 本地凭据库（credentials），不进配置文件，不下发浏览器。

## Agent 工具

`knowledge_summary`：action=run|status|list|import（import 需 ids）。

## 提示词

全插件只有一处驱动模型生成：[lib/analyzer.js](lib/analyzer.js) 的 `SYSTEM_PROMPT` + `USER_TAIL`，以 **system + user 两条消息**发出（system 承载标准，user 只承载转录数据）。宿主 `_complete` 走 `ctx.llm.prepareCall(...).stream()`，前置 system 消息会被各 adapter 提为真正的 system prompt。

提炼目标已定为**公众号文章的选题与内容素材**，因此提示词围绕三条硬规则设计：

1. **一主体一卡**：同一会话围绕同一主体逐轮衍生出的知识，必须合并进同一张卡；只有确属互不相干的另一主题才可出第二张；拿不准时合并不拆分。
2. **任务类整段忽略**：让 AI 处理文件/写改代码/跑脚本/分析日志/翻译润色/算题这类一次性任务，直接跳过，不顺手提炼"方法"。
3. **body 即素材**：200~600 字自包含 Markdown，先结论后要点，保留对话里的具体例子、数字、命令，结尾补适用边界；标题写成能直接用在文章里的小标题。

另有 `AUTO_PROMPT`（[lib/index.js](lib/index.js)）——每日定时任务到点投给 agent 会话的指挥型提示词，要求它调 `knowledge_summary(action="run")` 并汇报结果。

调词记录：
- v0.1.0 通用知识沉淀版 → 产出偏散（同一会话按轮次拆成多张卡、任务类对话混入）。
- v0.1.1 面向公众号选题/素材：加"一主体一卡"合并规则、任务类硬性忽略、body 素材化要求；system/user 拆分（实测 system 角色遵循度与 JSON 格式稳定性更好）。
