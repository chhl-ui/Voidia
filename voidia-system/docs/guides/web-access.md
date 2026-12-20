# 联网与检索

2026-12-18 · Native 运行时

模型有五条联网检索工具入口：免 Key 的 `web_search` 与 `web_fetch`，有 Firecrawl Key 时额外挂载的 `voidia_web_search` 与 `voidia_web_fetch`，以及免 Key 的 `voidia_academic_search`。查询词、目标 URL 和网页正文都按外部数据处理。

## 工具与出站目标

| 工具 | 实际出站 | 行为 |
| --- | --- | --- |
| `web_search` | `html.duckduckgo.com` | 提交关键词，返回标题、链接与摘要；不是原文，需要时用 `web_fetch` 核对。 |
| `web_fetch` | 用户指定的目标站 | 直接读取静态文本。HTML 默认提取正文和复核链接；`format:"raw"` 保留源码。 |
| `voidia_web_search` | `api.firecrawl.dev` | 可选，查询词交给 Firecrawl；按 URL 规范化去重并截断标题和摘要。 |
| `voidia_web_fetch` | `api.firecrawl.dev` | 可选，目标 URL 交给 Firecrawl 代取 Markdown。 |
| `voidia_academic_search` | `export.arxiv.org`、`api.crossref.org` | 按 `arxivId`、`doi` 或 `source` 选择来源，默认同时查两源。 |

免 Key 搜索把搜索词发给 DuckDuckGo；直接读取把 URL 发给目标站；启用可选的 Firecrawl 工具时，查询词或 URL 会发给 Firecrawl。工具说明直接告诉模型这些去向，不把目标站授权当成第三方代取的授权。

## 授权与请求边界

- 真实出站域名只在 `src/authority/web-routes.ts` 登记。同步分类与实际请求共用同一份来源选择，含首尾空格的 `source` 或同时给出的 `arxivId`/`doi` 不会出现“批准一个站、实际请求两个站”。
- `src/runtime/tools/web-http.ts` 在发出请求前只接受无凭据的 http/https 公网地址，并拒绝私网、回环和保留主机名。桌面端默认放行 Firecrawl、arXiv 与 Crossref；DuckDuckGo 和直接读取的目标站仍按域名审批或由 `VOIDIA_NET_ALLOW` 放行。这个同步地址检查只识别主机名与地址字面量，不解析 DNS；Firecrawl 代取时由第三方访问目标站。
- 固定服务不跟随跳转。直接抓取最多跟随 5 次同源跳转；跨源、降级协议、带凭据或指向私网的跳转都停止，不自动发出第二次请求。Firecrawl 的 Bearer Key 不会随跳转转发。
- 超时覆盖连接、跳转和响应读取；会话或回合取消会中止请求并释放响应流。固定服务响应超过 2 MiB 直接报错；直接抓取到上限时只保留预览并说明截断。

## 内容整理

`web_fetch` 不执行脚本，也不请求子资源。解析 HTML 时跳过脚本、样式、模板、导航与页脚，保留标题、段落、列表、表格分隔、代码缩进，并把通过检查的链接附在正文后。空页面、二进制正文和 HTTP 错误单独说明；错误信息不回显服务端正文。

默认单次返回 32,000 字符。`start` 指定续读位置，`maxChars` 在 1 到 32,000 间截断；结果带后续位置时，下一次请求不会再从开头取一遍。

`web_search` 的 `maxResults` 限制在 1 到 20，返回对象区分有后续结果与已到末尾。反爬或限流、无结果和无法识别的页面分别处理；“无法识别”不会被报成“没找到”。Firecrawl 的异常响应、空正文和失败状态也不会伪装成空结果。

学术检索的两个来源并行请求时各自降级：一个失败会在结果中说明，全部失败才报错；整个工具取消时，即使另一个来源已成功也返回取消，不把部分成功当作完整结果。无效的 Atom/Crossref 响应或错误条目不当成零命中。

## 界面状态

所有者工具活动只显示服务名、来源或目标主机，例如“搜索网页 · DuckDuckGo”“读取网页 · docs.example”“检索文献 · arXiv + Crossref”，不复制查询词、URL 路径或参数。旧版宿主发来的任意标题只接受这一固定格式。

桌面状态行只在当前会话、当前回合显示“正在搜索网页”“正在读取网页”或“正在检索文献”。另一个会话交错发来的工具活动不会覆盖当前进度；工具结算、回合完成或中断、连接断开或切换会话后清除。

## 验证边界

离线回归覆盖 URL 与跳转拒绝、私网拦截、响应大小与流取消、分块 UTF-8、HTML 正文与链接、免 Key 搜索的成功/限流/无结果/未知页面、Firecrawl 的错误与密钥边界、双源授权一致性和取消传播，以及所有者工具标题与 Electron 跨会话状态。真实外部站点的可达性取决于本机网络和服务方策略；本轮未把这些离线用例写成外部站点可用性证明。
