import { WEB_UI_SCRIPT_APP } from "./web-ui/client-app.ts";
import { WEB_UI_SCRIPT_CORE } from "./web-ui/client-core.ts";
import { WEB_UI_STYLES } from "./web-ui/styles.ts";
import { WEB_UI_BODY } from "./web-ui/template.ts";

/**
 * ForkAgent 零构建、零第三方依赖内嵌 Web UI（Tokyo Night 暗夜风格）：
 * - 左侧历史会话侧边栏（新建 / 刷新 / 切换回放 / 折叠）
 * - 实时流式 Markdown 渲染（标题、代码块+一键复制、表格、列表、引用、行内代码、链接，防 XSS）
 * - 完整多模态图片发送：浏览器直接 Cmd+V / Ctrl+V 贴截图、拖拽图片、点击选图，支持缩略图预览、一键删除与 Lightbox 放大
 * - 折叠式思考过程卡片 & 工具调用执行卡片 & 上下文预算进度条
 */
export const WEB_UI_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ForkAgent Web UI</title>
<style>${WEB_UI_STYLES}</style>
</head>
<body>${WEB_UI_BODY}<script>${WEB_UI_SCRIPT_CORE}
${WEB_UI_SCRIPT_APP}</script>
</body>
</html>`;
