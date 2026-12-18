# dsh-peak-shift

让 DeepSeek Harness 的长任务在高峰时段暂停，空闲时自动续跑。默认只处理有 goal 的任务，普通对话不受影响。

默认按北京时间周一至周五 **09:00–12:00、14:00–18:00** 判断高峰，提前 5 分钟停止发起新请求。周末全天空闲。插件按周循环，**未自动排除中国法定节假日**，遇到假日可临时关闭。计费时段和价格见 [DeepSeek 官方说明](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)。

## 版本兼容

本版为 `0.5.0`，在以下三个 dsh Web 宿主上验证了加载、工具注册、高峰拦截和关闭后续跑。

| 实测 dsh | 设置入口 | 实时统计、任务列表、逐个恢复 |
|---|---|---|
| `0.3.0-rc.4` | 插件 → dsh-peak-shift 详情 | 支持 |
| `0.2.0-rc.2` | 插件详情或设置 → 插件 → 错峰省钱 | 支持 |
| `0.1.1-rc.2` | 设置 → 插件 → 可配置插件 | 支持 |

`0.1.7-rc.2` 起使用 Config 表单，实时面板还需要宿主提供已鉴权的 Connection 通道。缺少该通道时可继续编辑配置、全部恢复或用 `/peak-shift status` 查看统计。`0.1.2` 至 `0.1.6` 缺少两代设置接口，使用 profile 配置。

## 安装

使用与所选 dsh 匹配的 Node.js。dsh `0.3.0-rc.4` 声明的 Node.js 版本范围为 `^24.22.3 || >=26.13.1`。在插件仓库根目录执行以下命令。已有安装包时跳过第一行。

```bash
npm pack
dsh plugin --profile web add ./dsh-peak-shift-0.5.0.tgz
dsh --profile web --dump-config
```

确认配置中出现 `id: peak-shift`，再重启对应 profile。也可以将安装命令中的包路径换成插件源码目录的绝对路径。选择 headless 时将 `--profile web` 换成 `--profile headless`。一次性进程需要保持运行才能等待自动续跑，建议使用 `mode: defer` 并把 `headless` 加入 `targets`。

dsh 负责把 bundle 加入 profile 并加载 `cordis.patch.yml`。插件自带浏览器脚本，无需构建。升级前建议备份 `$DSH_HOME` 中的 `profiles/`、`peak-shift/` 以及旧版的 `settings.yaml`。

## 使用

- **实时统计**显示累计节省估算、已错峰请求数、当前计价时段和下次切换时间。现代设置页展开后立即读取，随后每 15 秒刷新。旧版在宿主轮询时更新，浏览器每 15 秒重新读取。
- **任务面板**显示活跃 agent 的状态、手动暂停标记、暂停原因、暂存消息数和单任务节省。可以单独恢复，也可点击「全部恢复」释放所有暂停任务，包括手动暂停的任务。手动恢复会放行本次高峰剩余时段，可能产生高峰费用，下个高峰重新拦截。
- **启用错峰模式**可热切换。关闭会释放自动暂停的任务。也可以输入 `/peak-shift on`、`/peak-shift off`、`/peak-shift status`，最后一个命令会显示开关、计价时段、累计节省和任务数。
- **高峰时段**支持选择星期、设置前两个时段和提前分钟数。星期全不选表示每天，时段可跨午夜，例如周五的 `22:00-06:00` 延续到周六早上。现代设置页保存时保留其余时段和其他组，修改冲突时保留草稿。
- **价格表**可选 Flash、Pro 或自定义。以下预设按人民币每百万 tokens 计算，空闲价取高峰价的 50%。切换价格表只影响后续估算，历史累计保留。

| 高峰价预设 | 未命中输入 | 缓存命中 | 输出 |
|---|---:|---:|---:|
| `deepseek-flash` | 2.00 | 0.04 | 8.00 |
| `deepseek-v4-pro` | 9.00 | 0.30 | 27.00 |

统计匹配恢复后实际产生的 `assistant/message.usage`，按配置价格乘以高峰与空闲的系数差。高峰内手动恢复不计为节省。结果仅供估算，以官方账单为准。

![旧版错峰省钱设置卡片](docs/web-ui-card.png)

## 配置

默认全部开箱即用。按需在 profile 的 `cordis.patch.yml` 覆盖:

```yaml
- id: peak-shift
  config:
    enabled: true                # 总开关(默认 true);设置页/命令/工具可热重载覆盖
    targets: [goal]              # 哪些 agent 参与:goal | headless | subagent | interactive
    windows:
      zone: Asia/Shanghai        # IANA 时区
      peak:                      # 高峰段;days 空 = 每天
        - days: [mon, tue, wed, thu, fri]
          ranges: ['09:00-12:00', '14:00-18:00']
    leadMinutes: 5               # 高峰前提前启动闸门(分钟)
    enforcement: gate            # gate(默认,只拦新请求) | cancel(中止在途 turn)
    mode: park                   # park(持久化停车) | defer(进程内挂起) | off(放行)
    pricing:                     # 节省额估算用的价格模型(非账单)
      model: flash               # 官方价格表:flash | pro | custom(用 perMillion)
      currency: CNY              # 估算币种(官方表为人民币)
      perMillion: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 }  # model: custom 时生效
      peakFactor: 1.0            # 高峰价 = 单价 × peakFactor
      offPeakFactor: 0.5         # 官方规则:空闲 = 高峰的一半
    startPolicy: park            # 高峰中新建的长任务:park(等空闲) | run(按高峰价照跑)
    pollIntervalMs: 30000        # 窗口状态轮询周期
    stateDir: ''                 # park 状态文件目录,空 = $DSH_HOME/peak-shift
    settingsNamespace: ''        # (≥0.1.7)设置页绑定的 profile 条目 id,空 = 用加载器条目 id
```

> **可编辑字段**(≥ `0.1.7-rc.2`):`enabled`、`windows`、`leadMinutes`、`pricing`、`commands` 在 Config 里标记为 `.volatile()`,可由设置页实时改写;其余字段(如 `targets` / `mode` / `enforcement`)只能在 `cordis.patch.yml` 里改,改了需重启 profile。设置页的写入会落到当前 profile 的 Cordis patch,**不会**再写 `$DSH_HOME/settings.yaml`(旧文件会被 dsh 一次性导入并重命名为 `settings.yaml.imported`)。
>
> `commands` 是旧版设置页和无法连接实时面板时的备用控制字段，请勿手动配置。

### `mode` 说明

| 模式 | 行为 | 持久性 |
|---|---|---|
| `park`(默认) | 高峰请求被拦下(`agent/pre-step` 返回 reject),消息存进 sidecar;空闲时用 `agent.steer` 恢复 | **跨进程**:held 消息 + 累计统计持久化在 `$DSH_HOME/peak-shift/<sessionId>.json`(原子写入);goal 暂停/恢复本身由 `dsh-goal` 持久化 |
| `defer` | 高峰请求在 `agent/pre-step` 里挂起等待空闲,原批消息原样续跑 | 进程内;重启后由闸门自动重新拦下(自愈) |
| `off` | 放行请求，不累计新的错峰节省 | — |

## 模型工具

| 工具 | 用途 |
|---|---|
| `peak_shift_status` | 查看本任务状态、当前窗口、下次切换及累计节省 |
| `peak_shift_stats` | 查看本任务的计费参数、错峰次数和节省估算 |
| `peak_shift_enable` / `peak_shift_disable` | 开启或关闭错峰 |
| `peak_shift_pause` / `peak_shift_resume` | 手动暂停或恢复本任务，可向暂停工具传入 `reason` |

## 工作原理与限制

- 在 `agent/pre-step` 检查是否应拦下下一步。默认 `gate` 允许在途请求自然结束，提前刹车只能降低跨过计价边界的概率。`cancel` 会尝试中止当前轮次，可能浪费已生成的 tokens。
- 自动暂停会对活跃 goal 调用 `goals.pause` 并持久化，释放时调用 `goals.resume`。暂存消息通过 `agent.steer` 重新投入队列。没有新消息的工具续轮会原地等待，避免丢失上下文。
- 现代 dsh 用 `configForms` 保存配置，通过 `connection.rpc` 的 `/dsh-peak-shift` 通道读取状态和执行恢复操作。只允许宿主所有者或旧版的操作员访问，设置只读时不能恢复。面板不传输暂存消息正文。旧版用 `installSettingsSection` 的 `base` 提供快照，恢复指令通过 `commands` 消费后清空。
- `session/event` 提供实时用量。累计值包含状态目录中的历史会话，同一会话重新加载时不会重复相加。状态文件独立于会话日志，导出会话不会附带它们。删除文件会丢失暂存消息和相关历史统计。进程退出后，需要重新加载相应会话才能继续工作。
- 目标宿主缺少工具服务时会跳过工具注册。任务面板仅展示当前宿主中已挂载的任务，不能唤醒未载入的会话。

## 测试

在插件目录中确保 Node.js 能解析对应 dsh 的 `@deepseek-ai/*` 包，然后运行 `npm test`。建议按版本使用独立目录，避免覆盖已有依赖。下面的命令适用于一份干净的测试副本。

```bash
npm install --no-save --ignore-scripts --legacy-peer-deps @deepseek-ai/dsh@0.3.0-rc.4
npm test
```

测试覆盖窗口边界、真实 Config 解析、两种设置模型、实时用量、持久化、恢复权限和浏览器组件交互。依赖 `installSettingsSection` 的测试只在提供该导出的旧版 dsh 下运行。

