# wenyan

A webpage for consolidating ancient Chinese texts in high school and reviewing for high school students

前台：<https://garywangzh.github.io/wenyan/>

## 众包修订 / 审核（2026-11）

- 普通用户：在任意义项卡片点「报错 / 修订」，或在「＋ 自建词条」里提交新实词；
  提交进入待审队列，**通过前线上仍用现在的版本**。
- 管理员：网页右上「管理」输入口令 → 正文每段出现「＋ 在这一段凿空」，
  可把教材原文里任意字词新增为义项；右上「审核」处理投稿、查看版本、回滚。
- 每次通过都会新增一个不可变版本；驳回、失败、断网都不会改动当前版本。
- 后端源码、接口说明、部署步骤见 [backend/README.md](backend/README.md)。
