# 让用户一键导入你的中转站

写给中转站和 API 网关的维护者。用户点一个按钮，或粘贴一段导入码，就能把你的服务加进 NarraFork，不用手填地址和协议。

导入码里的内容不会直接生效：NarraFork 先列出全部地址，由管理员确认后才保存。

## 内容

一段 JSON：

```json
{
  "providers": [
    {
      "name": "示例中转 Claude",
      "protocol": "anthropic-messages",
      "baseUrl": "https://api.example.com/v1",
      "backupBaseUrls": ["https://hk.example.com/v1"],
      "prefix": "example",
      "apiKey": "sk-..."
    }
  ]
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `providers` | 是 | 1 到 10 个 |
| `name` | 是 | 显示的名字，最长 100 个字符 |
| `protocol` | 是 | `anthropic-messages`、`openai-responses`、`completions-compatible` 或 `gemini-compatible` |
| `baseUrl` | 是 | `http(s)://` 开头，不能带用户名和密码 |
| `backupBaseUrls` | 否 | 同一家服务的其他地址，最多 5 个，路径结构要和 `baseUrl` 一样。`baseUrl` 连不上时按顺序改用 |
| `prefix` | 否 | 建议的模型前缀，已被占用时会自动编号 |
| `apiKey` | 否 | 不填时由用户在确认页填写 |

其他字段会被忽略。代理、证书校验、请求头这类本机设置不能通过导入码修改。

## 导入码

`NFP1.` 加上这段 JSON（UTF-8）的 base64url，不带 `=`：

```js
function narraforkImportCode(config) {
  const bytes = new TextEncoder().encode(JSON.stringify(config));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = btoa(binary);
  return `NFP1.${base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}
```

用户在“设置 → 供应商 → 添加供应商 → 从中转站导入”里粘贴它。聊天软件折行后的导入码也能识别。

## 导入按钮

```js
const link = `web+narrafork:import#${narraforkImportCode(config)}`;
```

用户要先在同一个页面点一次“允许打开导入链接”，浏览器才会用 NarraFork 打开这种链接。没有允许过时，点击不会有反应，所以请在按钮旁边同时放一个“复制导入码”。

- 需要 Chrome、Edge 或 Firefox 的桌面版，并且 NarraFork 用 HTTPS 或 localhost 打开。
- 密钥放在 `#` 之后，不会发给任何服务器。NarraFork 打开链接后会马上把它从地址栏和历史记录里去掉。
