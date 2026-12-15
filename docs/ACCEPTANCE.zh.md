# 验收对照

这一页把「插件该做什么」逐条对到「哪一条检查证了它」。命令在 `plugins/dsh-drift-guard/` 下执行，最后一列是 2026-12-15T20:02:39+08:00 这台机器上跑出的实际输出；这一页上的每个检查数、以及上面这个时刻，都由 `test/run.mjs` 读回，旧数会让测试失败，跑在代码改动之前的时刻同样会让测试失败。

| 要做的事 | 实现位置 | 证据 | 命令 | 观测到的输出 |
| --- | --- | --- | --- | --- |
| 标尺是任务书或约束条件，不是会话里那条 `/goal` | `plan()` 只在人工消息上取锚点；`/goal` 的 goal 来源消息只当轮次起点 | 检查 101：goal 消息排在任务书之后也顶不掉标尺；goal-round 冒烟断言纠偏里不出现目标原文 | `node test/run.mjs` · `node --import tsx/esm test/goal-round.mts` | `drift-guard: 170 checks passed` / `goal-round smoke: all checks passed` |
| 把任务书拆成多个小目标并显示 | `decomposeGoal()` 按编号、换行、句读切分，超长再按逗号切 | 拆分规则逐条有检查；面板逐行列出条目 | `node test/run.mjs` | `drift-guard: 170 checks passed` |
| 显示偏离程度 | 每条覆盖度、连续偏离条数与最低重合度、阈值线 | 面板测试覆盖三条判断与阈值后缀；状态接口给出同一组数 | `node test/panel.mjs` | `drift-guard panel: all checks passed` |
| 每跑完一段会话就判一次，并发出纠偏 | `checkTiming: deferred` 下一步判定，`turn-end` 判最后一轮并把纠偏排队 | goal-round 冒烟在真实轮驱动里读到纠偏正文；e2e 在真实压缩后仍读到提醒 | `node --import tsx/esm test/goal-round.mts` · `node --import tsx/esm test/e2e-compact.mjs` | `goal-round smoke: all checks passed` / `e2e-compact: real compaction replaced history and the reminder still landed` |
| 处理过程看得见 | 面板：小目标逐条、锚点行、最近判定（含动作）、纠偏记录（含原文）、排队中的纠偏 | 面板挂载点与状态路由由宿主检查确认；渲染判断由面板测试确认 | `node --import tsx/esm test/host-check.mts` · `node test/panel.mjs` | `slot check: conversation.composer.dock declared by this version, kind=list, scope=session` / `drift-guard panel: all checks passed` |
| 纠偏带推导 | 判定依据段：锚点来源、覆盖度、阈值、计分范围、片段长度、极性、先做项的挑法 | 检查 103 等逐条断言依据句存在且与代码一致 | `node test/run.mjs` | `drift-guard: 170 checks passed` |
| 复跑块跑齐 README 列出的每一层 | `run.mjs` 读两份清单、比它们点名的测试文件，页面漏一层或 README 从未提过一条命令都留不下来 | 检查 142：两个集合双向相等；页面此前漏掉的正是部署诊断那一层 | `node test/run.mjs` | `drift-guard: 170 checks passed` |
| 会话状态跨重载保留 | `sessionRecords` 是热副本，每条记录同时写入 storage-json 上的 `drift_guard` 域并按会话 id 键控；开域时先读回再算第一笔分 | 检查 145、148、150：记录往返、第二个实例从存储里的统计起算、读不懂的记录被移到一边而不是让域开不起来 | `node test/run.mjs` | `drift-guard: 170 checks passed` |
| 同一轮同一判定只注入一次 | 签名取读数而不取措辞：任务书、进度、满足条数、指向的那一条；20 秒窗隔开两个不同读数；被挡下的行带 `debounced` | 检查 146 与 146b，以及检查 21 的提醒步骤：多一条作答仍是重复、读数变了要等窗口、换书与新一轮照常发出 | `node test/run.mjs` | `drift-guard: 170 checks passed` |
| 本轮读数与会话账本分成两个数 | `roundReached` 是本轮做到的，`done` 与 `globalDone` 是会话账本，折叠不会把它清零 | 检查 147 与 149：挪位的条目保住完成标记，目标取自锚点时状态文档也带这两个读数 | `node test/run.mjs` | `drift-guard: 170 checks passed` |
| 一个会话的数字不会回答另一个会话的面板 | 每个槽位都以 `session.id` 键控，存储表同键，状态路由只用查询里的 id 构造载荷 | 检查 151：第二个会话从零起算、不继承目标与判定流水，给它记分也不动第一个会话的计数 | `node test/run.mjs` | `drift-guard: 170 checks passed` |
| 「确定」按钮的文字在浅色与深色两套主题下都读得清 | 文字颜色取主题成对的读数令牌 `--dsw-alias-label-primary-foreground`，不写死白色——按钮底色本身就是主题令牌，浅色近黑、深色近白 | `test/panel.mjs` 断言用了该令牌、文字没有写死为字面白色、并且保留可见的聚焦描边；副本把颜色改回 `#fff` 时断言当场变红 | `node test/panel.mjs` | `drift-guard panel: all checks passed` |
| 插件能在真实宿主里装配 | 命令、Web 路由、dock 槽位、词表注入都在真框架里注册 | 框架冒烟与 cordis 冒烟 | `node --import tsx/esm test/framework.mts` · `node --import tsx/esm test/cordis-smoke.mjs` | `framework smoke: all checks passed` / `cordis smoke: vocabulary path injects; judge degrades, confirms, and escalates; tallies are registered` |

## 没被机器证明的部分

真实浏览器里只剩「版式」这一半要人给。圆点数字（连续条数与门限之比）、锚点实心与划线、以及没测过时覆盖度显示 `—`，这三条判断都由 `test/panel.mjs` 在无浏览器的情况下断言过了；留给人看的是真 composer 里的 CSS 版式：任务框里多行粘贴怎么折行、纠偏正文滚不滚得到底。需要重启 `dsh web` 并登录后看这两处。路由这一层由机器定案：`test/host-check.mts` 把插件挂到真的 WebServer 上，断言匿名请求 `/drift-guard/status` 不是 404，而未知路径是 404。开发会话里该请求答 401（宿主有准入 provider）或 503（没有），一律不是 404，所以路由确实注册了；只是没有登录会话时拿不到它的内容。

## 如何复跑

```sh
cd plugins/dsh-drift-guard
node test/run.mjs
node test/panel.mjs
node test/why-missing.mjs
node test/switch-dom.mjs
node --import tsx/esm test/framework.mts
node --import tsx/esm test/goal-round.mts
node --import tsx/esm test/host-check.mts
node --import tsx/esm test/cordis-smoke.mjs
node --import tsx/esm test/e2e-compact.mjs
```
