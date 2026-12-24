# 发布 Runbook — dsh-task-bell v0.2.0

> 本文件是「发布操作手册」：从本地完成到在 dsh-market 可被搜到的全部步骤。
> 命令默认在仓库根目录执行。

## 已完成（本地侧）

- [x] Bug 修复 A/B/D/E/F + 18 项回归冒烟测试全绿（`npm test`）
- [x] 改名 `dsh-task-bell`，npm 发布元数据齐备（author / license / repository / keywords / engines / files）
- [x] 一键安装器 `scripts/install.mjs`：desktop / web 双 profile 已迁移（legacy `@local/*` 条目与 junction 已清理，`--status` 双双 ✅ healthy，`package.json.bak` 已备份）
- [x] `npm pack` 清单验证通过（7 个文件；tarball 解包后 `index.js` 可直接 import）
- [x] git 仓库已初始化并打 tag `v0.2.0`；origin 指向 `github.com/stjackin/dsh-task-bell`
- [x] 市场图标生成脚本 `scripts/make-icon.mjs` → `assets/icon-256.png`

## 第 1 步 — 创建 GitHub 仓库并推送

1. 在 GitHub 创建 **public** 仓库 `stjackin/dsh-task-bell`（不要勾选 README / .gitignore 初始化，本地已有）。
2. 给仓库加 `dsh-plugin` topic（awesome-dsh-plugin 收录要求）：
   - Web：Repository → Settings → General → Topics → 输入 `dsh-plugin`；
   - 或 CLI：`gh repo edit stjackin/dsh-task-bell --add-topic dsh-plugin`。
3. 推送：

   ```sh
   git push -u origin main
   git push origin v0.2.0
   ```

> ⚠️ awesome-dsh-plugin 的 CI 会检查**仓库创建满 1 天**。刚建的仓库请等满 24 小时再提 PR（第 4 步）；npm 发布不受此限制。

## 第 2 步 — 发布 npm

```sh
npm login     # 首次需要
npm publish   # 非 scoped 名称，无需 --access
```

**以产物为准，不以输出消息为准**（新包名首发可能出现 `0.0.0-stage` 占位或 tarball 延迟几分钟）：

- 打开 <https://registry.npmjs.org/dsh-task-bell>，确认 `dist-tags.latest` = `0.2.0`；
- 确认其中 `dist.tarball` 的 URL 可直接下载。

**回退方案**：若 `dsh-task-bell` 这个名字已被占用 → 改用 scoped `@stjackin/dsh-task-bell`，同时修改三处：
package.json `name`、cordis.patch.yml 的 `name`、README 安装命令；并在 package.json 加
`"publishConfig": { "access": "public" }`。

## 第 3 步 — 干净 profile 安装验证

```sh
# 钉版本号：dsh plugin add 不会安装 24 小时内发布的版本
dsh plugin --profile <测试用profile> add dsh-task-bell@0.2.0
```

重启后 `/bell status` 应正常显示；满 24 小时后可不带版本号安装。
若走国内镜像（npmmirror）遇到 `ERR_PNPM_TARBALL_EXTRACT`，让镜像重新抓取后等几分钟：

```sh
curl -X PUT https://registry.npmmirror.com/dsh-task-bell/sync
```

## 第 4 步 — 投稿 awesome-dsh-plugin（可选，推荐）

1. Fork `awesome-dsh-plugin/awesome-dsh-plugin`；
2. 新增**一个文件** `data/plugins/stjackin__dsh-task-bell.yml`（草稿见下，直接复制；不要加注释，YAML 里的内容就是数据）；
3. 本地自查（与 CI 同一套校验，出错会打印原因并非零退出）：

   ```sh
   npm ci && node scripts/generate-readme.mjs
   ```

4. 提 PR：只含这一个文件；**不要手改两个 README**（它们由脚本生成，合并后自动重建）。

### 条目草稿 `data/plugins/stjackin__dsh-task-bell.yml`

```yaml
url: https://github.com/stjackin/dsh-task-bell
name: stjackin/dsh-task-bell
category: notify
description:
  en: Rings a bell when the main conversation's agent finishes a turn, with cooldown, runtime on/off and a /bell test command.
  zh: 主对话完成任务时播放铃声，支持冷却、运行时开关与 /bell test 试听。
icon: https://raw.githubusercontent.com/stjackin/dsh-task-bell/main/assets/icon-256.png
```

要点（摘自官方 contributing.md）：

- `description.en` 必填、单行、句号结尾、无营销词、必须与代码行为一致；
- `icon` 必须是 GitHub 托管的位图（png/jpg/jpeg/webp，方形图最佳，约 96px 显示）；SVG 与第三方图床会被拒绝；
- **不要**在条目里写 `npm:` 字段——npm 关联由 registry 自动采集（条件是已发布包的 `repository` 字段指回本仓库，已满足）；
- CI 检查：每 PR ≤3 条目、`dsh.bundle` manifest（已声明）、仓库年龄 ≥1 天、awesome-lint 与站点构建。

### PR 描述草稿

```markdown
### Add dsh-task-bell

Rings a bell when the main conversation's agent finishes a turn (task complete, awaiting input).

- Install: `dsh plugin add dsh-task-bell`
- Zero runtime dependencies; Windows/macOS/Linux playback (PowerShell / afplay / paplay)
- `/bell test|on|off|status` command; cooldown collapses concurrent sessions into one ring
- 18-check standalone smoke suite (`node test/smoke.mjs`)
- Declares the `dsh.bundle` manifest with `cordis.patch.yml`; MIT licensed

Checklist:
- [x] Real working code (not a placeholder)
- [x] `dsh.bundle` manifest in package.json
- [x] `dsh-plugin` topic added to repo
- [x] Description matches behavior
- [x] npm package published, `repository` field points here
```

## 第 5 步 — 合并后验证

- PR 合并后网站 / 市场自动重建；在 dsh-market 或 Discover 里搜 task-bell 确认可见。
- CI 红了：按提示在**同一分支**修复后推送，无需新开 PR。
- `held: author` 标签 = 等待维护者重评审，不是拒绝；推修复后留**一条**评论说明改了什么即可。

## 后续发版（v0.2.x+）

1. 改代码 → `npm test` 全绿；
2. package.json bump version → `git add -A && git commit -m "..." && git tag vX.Y.Z`；
3. `git push && git push --tags`；
4. `npm publish`；
5. 按第 2 步的标准验证 registry 产物。