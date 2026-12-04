# 发布到 npm（v0.3.1）

> 状态：0.1.0 / 0.2.x / 0.3.0 已发布，线上当前是 0.3.0；0.3.1 已在仓库就绪（未提交）。下面是发布与验证步骤，GitHub 发布由你负责，npm 由你按本文操作。
> 核实时间：2026-12-04。

## 0. 发布前必须知道的

- npm 上的版本是**不可变**的：同一个版本号发过一次，就不能再覆盖，只能升版本重发。
- 发布需要 npm 账号登录，且账号开启 2FA 时 `npm publish` 会要求一次性验证码。
- 本包是 unscoped 包（`dsh-memory-assistant`），不需要 `--access public`；`publishConfig` 里已写，以防以后改成 scoped。
- `dsh.bundle.patch` 指向的 `cordis.patch.yml` 是**loader patch**（insert 四行插件），不是市场目录文件。这一点很关键：指向非 loader 的 yml 会导致宿主 fail-loud（同类插件踩过）。

## 1. 准备

需要 Node.js + npm（本机 DSH 内置的 node 不带 npm）。先装 Node.js LTS（>=20），或在能用的机器上发布。

```bash
npm login                 # 浏览器/OTP 登录
npm whoami                # 确认登录身份
cd E:\Users\lenovo\Documents\deepseek-harness\default-workspace\memory-assistant
node --test               # 应为 114 tests / 113 pass / 1 skip / 0 fail
npm pack --dry-run        # 看会打进 tarball 的文件清单
```

可选预检（按调研记录，装不装都不阻塞）：`npx publint` 检查 exports/files；`dsh-plugin-toolkit`（0.23.1，Apache-2.0，2026-12 仍活跃）做 DSH 侧预检与等待 npm 生效。

`npm pack --dry-run` 里应出现：`keeper.js`、`guard.js`、`store.js`、`recall.js`、`tooling.js`、`cordis.patch.yml`、`locale/en.json`、`locale/zh.json`、`icon.svg`、`README.md`、`LICENSE`、`package.json`。不应出现 `node_modules/`、`test/`。

## 2. 发布

`package.json` 的版本已改好（0.3.0），发布前确认工作区没有别的未预期改动，然后：

```bash
npm publish
```

- 若报 `E403`：名字被占用或账号无权限；换名字（如加 scope）。
- 若报 OTP：输入 2FA 验证码。
- 若报 `EPUBLISHCONFLICT`：该版本已存在，改版本号。

验证：

```bash
npm view dsh-memory-assistant version
npm view dsh-memory-assistant dist.tarball
```

想在**发布前**先用本地包做一次干净安装测试：`npm pack` 打出一个 `dsh-memory-assistant-0.3.0.tgz`，再用插件管理器装它：

```bash
dsh plugin --profile desktop add "file:C:/path/to/dsh-memory-assistant-0.3.0.tgz"
```

（`mem0/dist/` 里那份 0.1.0 tgz 是历史产物，不再代表当前代码。）

## 3. 发布后本机验证

profile 里装的是 npm 版 0.2.2，升级依赖即可（不需要先卸载）：

```bash
dsh plugin --profile desktop add dsh-memory-assistant@0.3.0
```

重启 DSH 后检查（重启就够，**不需要新开会话**：插件代码、`cordis.patch.yml` 的配置与 persona 都在进程启动时重新加载）：

1. 插件列表出现 `dsh-memory-assistant`，版本 0.3.0，状态 active；
2. 会话预设是 **Memory Assistant**（新建或打开已有会话都行，验证插件版本不需要新会话）；
3. 首轮回复前生成 `my-memories/state.json` 与 `short-term.md`；
4. `memory_write` / `memory_handoff` 工具可见；
5. 0.3.0 的关键行为：把一条 core 条目写成/改成 `always: true`，下一回合注入里出现「常驻约束（硬规则，必须遵守；不是可选背景）」块；再改它的 summary，下一回合注入文本立刻跟着变。这一步就是「可变更的系统提示词」的验收。

**关于共享依赖**：`@deepseek-ai/cordis` 已按官方做法放在 `peerDependencies` + `devDependencies`（不在 `dependencies`）——宿主提供实例，插件只声明兼容范围；本机开发时装在 `node_modules` 里供测试使用。这是发布前就改好的，不靠发出去再修（npm 版本不可覆盖）。

## 4. 后续版本

```bash
npm version patch   # 或 minor / major；会改 package.json 并打 git tag
npm publish
```

版本语义建议：修 bug → patch；新增行为/配置 → minor；改 preset 结构或记忆格式 → major。

## 5. GitHub 之后要补的字段

`package.json` 里已经填好 `repository` / `homepage` / `bugs` 三项（指向 `LitSamB/memory-assistant`），npm 页面会带仓库链接，不需要再补发版本。

给仓库打 topic：`dsh-plugin`、`deepseek-harness`、`memory`、`memory-assistant`，便于市场扫描。

## 6. 可选：市场收录

发布不等于被看见。DSH 生态的常见入口：`awesome-dsh-plugin`（PR）、`dsh-market`（Issue）、按 `dsh-plugin` topic 自动扫描的目录站。需要时按各站模板提交；这一步不阻塞 npm 发布。

## 7. 出问题时的回滚

- 发错内容：`npm deprecate dsh-memory-assistant@<版本> "…"` 标记废弃，升版本重发正确内容（不能删版本）。
- 发错名字/权限：`npm unpublish dsh-memory-assistant@<版本>` 仅限发布后 72 小时内，且同名 24 小时内不能再发；谨慎使用。
