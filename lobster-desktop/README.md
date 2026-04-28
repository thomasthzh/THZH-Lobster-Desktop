# Lobster Desktop

## 开发运行
```bash
npm install
npm run dev
```

## 打包 macOS 应用（目录版）
```bash
npm run package:mac
```

产物路径：
- `release/mac-arm64/Lobster Desktop.app`

## 核心功能
- 顶部 OpenClaw 网关开关（开启/关闭/重启）
- 左下齿轮设置（网关信息、用户注册）
- 底栏工作区（插件特化扩展）
- Outlook Mail 四栏工作区
  - 左：文件夹
  - 中：邮件列表（发件人/主题/时间/未读）
  - 右：邮件详情
  - 最右：OpenClaw 会话与预设指令

## 邮箱登录流程
1. 在 Mail 工作区点“网页登录”
2. 在弹出 Outlook 页面完成登录
3. 点“刷新”读取文件夹
4. 点某个文件夹读取邮件列表
5. 点某条邮件查看详情
