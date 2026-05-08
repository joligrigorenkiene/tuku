# Watermark Gallery

一个可运行的 Node.js 图片图库：后台上传图片，生成公开分享链接；访客只能看到服务器动态生成的带水印图片；支持全局水印和单张图片自定义水印。

## 功能

- 管理员登录
- 上传 JPG / PNG / WEBP
- 公开图库链接 `/g/<shareId>`
- 服务器端动态水印，不直接暴露原图路径
- 全局水印 + 单张图片水印覆盖
- 一键重置分享链接

## 本地运行

```bash
npm install
# macOS / Linux
export ADMIN_PASSWORD='your-strong-password'
export COOKIE_SECRET='your-random-cookie-secret'
npm start

# Windows PowerShell
$env:ADMIN_PASSWORD='your-strong-password'
$env:COOKIE_SECRET='your-random-cookie-secret'
npm start
```

打开：`http://localhost:3000/admin`

开发默认密码是 `admin123`，正式使用必须设置 `ADMIN_PASSWORD`。

## 部署建议

- 原图保存在 `data/uploads`，不要把这个目录配置成静态公开目录。
- 生产环境建议放在 Nginx / Caddy 反向代理后面，并启用 HTTPS。
- 如果图片很多，建议把 `data/uploads` 换成对象存储，元数据换成数据库。

## 重要限制

水印只能提高盗图成本，不能阻止别人截图或保存带水印图片。真正的版权保护还需要低分辨率预览、隐藏原图、访问控制和合同/授权流程配合。
