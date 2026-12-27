# 第三方登录

在身份提供方注册机密 Web 客户端，启用授权码、PKCE S256 和 `openid` 范围，使用 `client_secret_post` 进行客户端认证。将回调精确登记为 `https://shop.example.org/api/oidc/callback`，按真实站点替换域名。仅为 API 进程配置以下环境变量。

- `OIDC_ORIGIN` 为站点 HTTPS 源，例如 `https://shop.example.org`，末尾无斜杠。前端与 API 同源，反向代理保留外部 Host，屏蔽回调查询参数日志。
- `OIDC_ISSUER` 与提供方发现文档中的 HTTPS issuer 完全一致。
- `OIDC_CLIENT_ID` 和 `OIDC_CLIENT_SECRET` 由身份提供方分配。密钥只注入运行环境。

缺少配置时隐藏入口。每个部署配置一个提供方和一个站点源。账号先登录本站，再到账号设置绑定。每个租户内按提供方和主体标识唯一关联，邮箱不参与匹配。授权流程十分钟内有效，回到本站后两分钟内完成登录。启用本站双因素验证时需提供验证码或一次性恢复码。解绑将撤销该账号的其他会话。

集成测试使用 PostgreSQL 和进程内模拟的发现、令牌、签名公钥端点，无需外部账号。
