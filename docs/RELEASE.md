# ForkAgent 开源发布与升级规范（GitHub Releases）

## 升级源解析顺序
`FORKAGENT_GITHUB_REPO` 环境变量 > `forkagent.yml` 的 `update.github_repo` > 自动识别 `git remote origin` 的 `github.com/<owner>/<repo>` > 回退标准 Git 分支升级。

## 标准发版流程
1. 更新 `package.json` 的 `version`（SemVer）并核对 `CHANGELOG.md`；
2. 运行 `bun run typecheck && bun test` 全绿（可选 `bun run build` 本地验证单文件编译）；
3. 中文提交后打标签并推送：`git tag vX.Y.Z && git push origin main --tags`（双端仓库通过 `sync-push.sh --tag vX.Y.Z` 同步）；
4. `.github/workflows/release.yml` 自动跑测试并跨平台编译发布 macOS（arm64/x64）、Linux（x64）、Windows（x64）单文件二进制至 GitHub Releases，客户端通过 `--upgrade` / `/upgrade` 即可原子升级与一键 `rollback`。

## 升级兼容红线
任何升级改动不得破坏已有 `~/.forkagent/`（全局配置、偏好、升级状态、按天日志、`projects/<id>/` 下的树形 JSONL 会话、长期记忆、Plan、Goal、快照）磁盘格式，新增字段一律提供向后兼容默认值。
