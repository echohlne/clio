# clio

本地只读的编码会话可观测性工具。把它指向本机的会话记录目录，就能在浏览器里看清：调用了哪些工具、各花了多久、token 消耗在哪、哪些调用最慢最贵。

## 快速开始

```bash
node src/server.mjs
# clio  http://127.0.0.1:5173
```

Windows 上直接双击 `start.bat` 就行：只监听本机，起来后自动打开浏览器；关掉那个窗口就停服务。

需要 Node 20 及以上（只在 v24.18.0 上验证过）。零依赖，不需要 `npm install`。

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--port` | `5173` | 监听端口 |
| `--host` | `127.0.0.1` | 监听地址 |
| `--root` | `$CLAUDE_CONFIG_DIR/projects` 或 `~/.claude/projects` | 覆盖 Claude 会话目录 |
| `--open` | 关 | 端口起来后自动打开浏览器 |

## 能看到什么

**列表页**

- 汇总卡：近 24 小时活跃会话、本周会话与消耗、全部会话
- 近 30 天活动：按会话开始时刻归入当天，可切换成本 / token / 会话数，点某一天只看那天的会话
- 会话卡片或表格视图，可搜索，可按成本 / token / 请求数 / 工具数 / 子代理 / 跨度排序
- 来源筛选：注册了多个来源时出现，未实现的来源显示为禁用

**会话明细页**

- 泳道瀑布流：主线程与每个子代理 / 工作流 agent 各一条泳道，时间轴默认压缩空闲间隔
- token 消耗曲线：上为累计，下为每请求堆叠（缓存读 / 缓存写 / 输入 / 输出）
- 编辑过的文件：按文件聚合编辑类工具的调用次数、增删行数、失败次数与累计耗时
- 热点：最慢的工具、最贵的请求、上下文最大的请求
- 点任意一行看详情；工具栏可排序、过滤、折叠连续只读工具、缩放时间轴
- 右上角可切换明暗主题，选择会被记住

## 口径说明

- **成本**：官方只给会话总额（cost-state 快照），逐请求成本按 token 权重（输入 1 / 输出 5 / 缓存写 1.25 / 缓存读 0.1）分摊，总额不变。文件只覆盖会话后一段时会显示覆盖率。
- **工具耗时**分三档：有起始记录（精确）→ 同批调用借证（估算，标 `~`）→ 只有发出时刻（上界，标 `~`）。
- **可疑耗时**：起始时刻只有上界、窗口内整个会话没有任何其他活动、且跨度 ≥ 30 分钟的调用，更可能是会话中断后恢复。只打 `?` 标记，不改时长，并排除出「最慢的工具」排名。

## 隐私

- 只读：不写、不改、不删任何会话文件
- 默认只监听 `127.0.0.1`，不向外发任何请求，没有遥测
- 不修改你的 Claude Code 环境变量；数据只在本机内存里解析

## 架构

```
src/
  server.mjs            入口：解析参数，定下各来源目录，启动服务
  core/                 与来源无关
    model.mjs           归一化模型（trace / span 的字段约定）
    session.mjs         泳道、父子关系、汇总、成本分摊、可疑标记、文件聚合
    cost.mjs            逐请求成本分摊
    http.mjs            只读 HTTP：/、/api/providers、/api/sessions、/api/session
    ui.html             界面
  providers/            每个来源一个适配器
    index.mjs           注册表
    claude/             发现 → 解析 → 翻译成归一化 trace
    codex/              占位：接口一致，尚未实现
```

新增来源只需要在 `src/providers/` 下加一个适配器并在注册表里登记，core 与界面都不用改。适配器要导出：

```js
export const id, label, implemented;   // implemented 为 false 时只展示、不解析
export function root();                // 默认会话目录
export function available(dir);        // 目录是否存在
export function list(dir);             // [{ id, file, project }]
export async function load(entry);     // 返回 core/model.mjs 描述的归一化 trace
```

工具名语义（只读 / 编辑 / 委派）由适配器判定，core 与界面不再按工具名猜测。

## 已知限制

- 只在 Windows + Node v24.18.0 上验证过
- 只在 Claude Code transcript 2.1.195 / 2.1.337 / 2.1.358 上验证过；transcript 格式变化可能导致解析失效
- Codex 适配器尚未实现，`~/.codex/sessions` 这个默认路径也还没实测确认
- 非官方项目，与 Anthropic 无关

## License

MIT
