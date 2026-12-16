# Contributing · 参与贡献

Start with [English setup](README.en.md) or [中文环境说明](README.md). For bugs, include the commit, OS, browser version, caption source and a small example with synthetic media or text. Send sensitive reports through [Security](SECURITY.md).

## Change and verify

1. Keep changes focused. Describe the behavior users will see, including new permissions, network destinations, charges or stored data. Update both guides and [Privacy](PRIVACY.md) when the behavior changes.
2. Edit `extension/src/` and `extension/public/`, never generated `extension/dist/`. Use `npm run watch` during development. Reload the unpacked extension and refresh test tabs after rebuilding. The watch server writes local logs.
3. Keep shared model, vocabulary and prompt contracts consistent. Run `npm run verify:shared`. A public checkout does not require Android files.
4. Add regression coverage under `extension/tests/` or `backend/tests/`. Use reserved example domains and synthetic IDs unless the test requires site-specific routing. Never commit profiles, credentials, traffic captures or real transcripts.
5. From the root, run `python3 scripts/scan-secrets.py` and `npm test`. The scanner checks tracked files for common credential formats and sensitive paths. Review new files separately before tracking them. The portable suite does not exercise real MLX inference or paid APIs.
6. Summarize test results, skipped live checks, migration needs and any permission changes in the pull request. Contributions follow [AGPL-3.0-or-later](LICENSE).

请保持改动聚焦，说明行为变化、权限、数据流及费用影响。使用合成数据添加回归测试，提交前检查新增文件并运行上述命令。真实服务测试按需单独执行，在 PR 中区分模拟测试与实测结果。
