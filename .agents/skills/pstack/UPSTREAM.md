# pstack 的来源与更新

这里的 skill 来自 [cursor/plugins 的 pstack](https://github.com/cursor/plugins/tree/main/pstack)，作者 Lauren Tan，MIT 许可证（见 `LICENSE`）。版本和提交记在 `upstream.json`。取的是同一仓库里 `harness/pstack/claude-code/` 这份：它由上游从 `pstack/` 自动生成，已经去掉只有 Cursor 才能用的部分，链接也不会断。

在会话里用 `/skill <名字>` 或 `/` 菜单加载，例如 `/skill poteto-help`。

## 和上游的区别

全部由 `sync.ts` 完成，除此之外与上游逐字节相同：

- 23 个 `SKILL.md` 里那行“先读 Claude Code 对照表”，换成先读 `NARRAFORK.md`。
- 59 个上游标了 `disable-model-invocation: true` 的 skill，各加一个 `agents/openai.yaml`。NarraFork 不认上游的写法，只认这个文件；没有它，59 条说明会进每个会话的上下文，模型也会自己触发。
- 不带：statechart 和 watch-pr 的测试、指南的插图（改成链到 GitHub）。

`NARRAFORK.md`、`UPSTREAM.md` 和 `sync.ts` 是我们自己的文件，同步时不会动。`bunfig.toml` 让 lint 和格式检查跳过 `skills/`。

`agents/` 里的两个子代理定义只供阅读：NarraFork 只从 `~/.narrafork/subagents/` 加载子代理，`NARRAFORK.md` 写了替代做法。上游的 `automations/` 只能在 Cursor 里跑，没有带。

## 更新

```sh
git clone --depth 1 https://github.com/cursor/plugins <目录>
bun .agents/skills/pstack/sync.ts <目录>
git diff -- .agents/skills/pstack
```

合并前通读 diff：这些文字会直接指挥模型，脚本会在本机运行。再看 `NARRAFORK.md` 的对照表要不要补。
