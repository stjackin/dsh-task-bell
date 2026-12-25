# dsh-task-bell 🔔

> 主对话完成任务时响铃的 DSH 插件。agent 回复完毕、等待你输入的那一刻，你会听到一声清脆的「叮–咚」。

## 这是什么

一个 DeepSeek Harness（DSH）bundle 插件：监听 cordis 事件 `agent/turn-stopping`，
当**主对话**（非子代理）的一轮回复结束时播放提示音。附带 `/bell` 命令用于试听、
开关和查看状态。

## 工作原理（学习要点）

```
你发消息 → agent 执行（可能多步工具调用）→ 模型不再欠回复
        → cordis 派发 agent/turn-stopping（serial 模式，awaited）
        → 本插件的监听器被调用
        → 过滤：是主对话吗？在冷却期内吗？
        → 是 → fire-and-forget 调起 PowerShell 播放 WAV
```

1. **触发事件**：`agent/turn-stopping`（见 `@deepseek-ai/dsh-agent` 的
   runtime-types.ts）。派发模式是 `serial`——宿主会 await 监听器，所以监听器
   必须同步、快进快出：播放声音用 `spawn(...).unref()` 异步甩出去，绝不阻塞。
2. **主对话判别**：子代理会话的 header 里带 `parentSession` 和
   `origin: 'subagent'`（由 `@deepseek-ai/dsh-subagent` 写入）；根会话两者皆无。
   因此 `header.parentSession === undefined && header.origin !== 'subagent'`
   恰好选中你在 UI 里打开的对话。
3. **冷却合并**：多个会话同时结束时只响一声（默认 1000ms 窗口），避免噪音轰炸。
4. **播放通道**（lib/sound.js）：
   - Windows：`powershell -NoProfile -WindowStyle Hidden` +
     `System.Media.SoundPlayer.PlaySync()`。用 PlaySync 而不是 Play，是为了让
     helper 进程活到声音播完，避免「进程先退出、声音被掐断」的经典竞态。
   - macOS：`afplay`；Linux：`paplay` → `aplay` 逐级回退，`system` 音源会先解析到
     freedesktop 铃声文件（paplay 裸跑是无声的）。
   - 任何失败只 `logger.warn`，绝不 throw——通知插件永远不能弄坏 agent 主循环。
5. **插件契约**：模块导出 `{ name, inject, apply }`；`apply(ctx, config)` 的
   `config` 来自 patch 层的 `insert.config`；`inject: ['commands']` 声明对
   commands 服务的依赖。参考实现可见 `@local/dsh-skill-mineru` 和 billion-context。

## 目录结构

```
dsh-task-bell/
├── package.json            # bundle 清单：dsh.bundle.patch → cordis.patch.yml
├── cordis.patch.yml        # 挂载入口：insert id=task-bell + 默认 config
├── index.js                # 插件本体：apply(ctx, config)
├── lib/
│   └── sound.js            # 跨平台播放（Windows/macOS/Linux）
├── assets/
│   └── bell.wav            # 默认铃声（E5→B5 两锤合成的清脆风铃）
├── scripts/
│   ├── make-bell-wav.mjs   # 铃声合成脚本（改参数重新生成）
│   └── install.mjs         # 一键安装/卸载/状态：desktop / web profile
└── test/
    └── smoke.mjs           # 独立冒烟测试：node test/smoke.mjs（18 项断言）
```

## `/bell` 命令

| 输入 | 作用 |
|---|---|
| `/bell` 或 `/bell status` | 显示当前配置与本次启动的响铃/抑制次数 |
| `/bell test` | 立即试听（有意绕过冷却；dry-run 模式下只报告不发声） |
| `/bell on` / `/bell off` | 运行时开关（重启后恢复配置文件的值） |

## 配置

默认值在 `cordis.patch.yml`。**不要直接改它**——在你正在使用的 profile 的
`cordis.patch.yml` 里按 id 覆盖。注意 `.dsh\profiles\` 下可能有多个 profile
（`desktop`＝桌面客户端、`web`＝dsh web 服务端、`headless`），**桌面应用用的是
`desktop`**，别装错地方：

```yaml
- id: task-bell
  config:
    enabled: true          # 总开关
    sound: default         # default=自带 bell.wav | system=系统提示音 | 任意 .wav 路径（建议绝对路径）
    cooldownMs: 1000       # 冷却窗口，防多会话齐响
    includeSubagents: false # true=子代理完成任务也响
    commandName: bell      # 斜杠命令名（须匹配 /^[a-z][a-z0-9_-]*$/）
    dryRun: false          # true=只记日志不发声（调试用）
```

> ⚠ patch 对 `config` 是**整体替换**而非深合并——覆盖时要把所有键写全。

## 安装 / 更新 / 卸载

一键脚本（推荐），按需选择 profile：

```sh
node scripts/install.mjs --profile desktop --status    # 查看安装状态
node scripts/install.mjs --profile desktop --install   # 装到桌面客户端
node scripts/install.mjs --profile web --install       # 装到 dsh web 服务端
node scripts/install.mjs --profile all --uninstall     # 从两个 profile 卸载
```

安装器自动完成五件事（幂等，可反复重跑；`--dry-run` 只列计划不写盘）：

1. 备份 profile 的 `package.json`（首次运行生成 `package.json.bak`）；
2. **legacy 迁移**：发现指向本插件目录的旧名 `link:` 依赖（如
   `@local/dsh-task-bell`）时自动移除并迁移到新名；
3. 写入 `"dsh-task-bell": "link:<插件目录>"` 到 `dependencies`，并把名字加进
   `dsh.profile.bundles`；
4. 建 `node_modules\dsh-task-bell` → 插件目录的 junction（Windows junction
   免管理员权限）；
5. 自检：重读 JSON、校验 junction 指向、动态 import index.js。

改完代码**重启 DSH** 生效。手动安装等价于上面第 3–4 步；在 profile 目录跑
`pnpm install` 会按 `link:` 依赖自动重建链接。

> **免 clone 安装**（GitHub 直装，无需本地源码）：
>
> ```bash
> dsh plugin add github:stjackin/dsh-task-bell
> ```
>
> 或手动方式：`git clone https://github.com/stjackin/dsh-task-bell.git` 后
> 把上面的插件目录换成 clone 出来的路径即可。
>
> npm 发布受新账号 staging 政策限制（bypass-2FA token 只能 stage 不能 publish），
> 待政策稳定后再上架 `dsh plugin add dsh-task-bell`。

## 换铃声

- 用现成 WAV：配置 `sound: 'D:/Music/xxx.wav'`（16-bit PCM，采样率随意）。
- 自己合成：改 `scripts/make-bell-wav.mjs` 顶部的 `STRIKES`（音高/节奏）、
  `PARTIALS`（音色）、`PEAK`（响度），然后 `node scripts/make-bell-wav.mjs`。

## 排障

- **没声音**：先 `/bell test`；再 `/bell status` 看铃声路径是否存在；
  查 DSH 日志里 `task-bell:` 前缀的行。
- **响铃计数归零**：`/bell status` 的响铃/抑制次数是**自进程启动以来**的统计，
  插件重载或 DSH 重启后清零，属正常现象。
- **第一声延迟几秒**：声卡休眠唤醒属系统行为（本机实测冷启动 ~5-7s，热态 ~1.4s），
  插件侧无法消除；介意的话保持音频设备常活。
- **想确认插件被加载**：启动日志应有 `task-bell: ready (sound=...)`。

## 延伸练习（由易到难）

1. 给「出错结束的轮次」换一种低沉铃声（研究 turn-stopping 之外的 error 事件）。
2. 响铃同时发 Windows 桌面通知（PowerShell + BurntToast 模块）。
3. 写一个客户端插件，在 Web GUI 里显示铃铛图标并支持点击静音。
4. 把 `/bell` 改成可配置多命令：`/bell ring`、`/bell schedule off 22:00` 等。
