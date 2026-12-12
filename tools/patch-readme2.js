const fs = require("fs");
const p = "README.md";
let t = fs.readFileSync(p, "utf8");
t = t.replace(/1\.1\.0/g, "1.1.1");
const anchor = "> 未签名，Windows 会提示「未知发布者」；运行时需要 WebView2（Win11 自带）。\n";
const add = anchor + `
## 安全设计

- **本地服务令牌**：外壳每次启动生成 32 位随机 token，经环境变量传给本地服务；所有 \`/api/*\` 请求必须带 \`X-FQ-Token\`，且校验 Origin/Referer 必须是 \`http://127.0.0.1:<port>\`，防止本机其他网页跨域调用
- **Cookie 加密**：登录后的 Cookie 用 Windows DPAPI（CurrentUser 作用域）加密保存在 \`data/session.bin\`，只由外壳解密后通过环境变量交给本地服务，进程内存中使用，不落明文；\`session.json\` 只存昵称/头像等非敏感信息
- **服务只监听 127.0.0.1**，不对局域网开放
- **构建路径可配置**：\`FQ_NODE\` / \`FQ_WV2\` / \`FQ_PYEMBED\`，不再硬编码本机路径
- **错误提示可操作**：接口失败会带上 \`hint\`（如「设备被限流，等 30 秒重试」「引擎未启动，检查 app\\\\python」），界面直接展示，而不是只显示「加载失败」
`;
t = t.replace(anchor, add);
fs.writeFileSync(p, t, "utf8");
console.log("ok", t.includes("安全设计"), t.includes("1.1.1"));
