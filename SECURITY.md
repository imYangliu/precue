# Security policy · 安全报告

Security fixes target the latest source on `main`. Use matching extension and backend versions. Older snapshots have no separate maintenance branch.

## Report privately · 私下报告

Use **Security → Report a vulnerability** on [GitHub](https://github.com/imYangliu/precue/security) if available. If private reporting is unavailable, ask the [maintainer](https://github.com/imYangliu) for a private channel without disclosing details. A public issue should contain only the request for contact.

请优先使用仓库 Security 页的私密报告功能。如未开放，请先向维护者索取私密联系方式，公开区只留联系请求。请勿公开密钥、配对令牌、Cookie、个人字幕、完整 URL、浏览器资料、原始日志或截图。

Include the commit, Chrome and OS versions, mode, expected behavior, impact and a minimal reproduction using synthetic data. Remove credentials, session URLs, personal captions and identifying details. Coordinate publication privately after a fix is available.

## Protect your setup · 本机防护

- Bind the backend to loopback. Keep `backend/.pansub-token` private. If it is exposed, stop the server, replace the token, restart and update the extension. Rotate exposed provider keys at the provider.
- Use a different key for each trusted endpoint. Avoid logging HTTP authorization and WebSocket handshake headers. Browser protocol encoding is reversible.
- Review automatic sites, subscriptions and trace settings before opening sensitive content. Treat exported files, development logs and test profiles as private. See [Privacy](PRIVACY.md).
- 后端只监听本机。泄漏时立即撤销对应服务商密钥或更换本地令牌。换用服务地址时请重新核对密钥。关闭追踪正文无法收回已导出的文件。
