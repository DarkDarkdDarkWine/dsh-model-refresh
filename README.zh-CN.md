# dsh-model-refresh

语言：**简体中文**｜[English](README.md)

DeepSeek Harness（DSH）插件：从每个已配置 provider 自己的 `/models` 接口拉取最新模型列表，并通过**多来源查询 + 在线能力探测**尽量给所有显示出来的模型自动补齐参数；补不上的明确提醒并提供内联手动填写表单。

## 功能概览

- **刷新列表（`refresh` / `preview`）**：绕过 DSH 内置的滞后目录，直接用每个 provider 自己的 `baseURL + api + key` 请求 `/models` 接口并整体替换配置里的 `models`（默认过滤 `tts / asr / embedding / rerank / realtime / whisper / speech / voice` 等非对话模型）。覆盖前自动保存快照，支持随时「恢复参数」。
- **多来源自动补参数（`fill`）**：只填配置里缺失的字段，已有字段一律不动。来源按优先级依次为：
  1. **参数快照**（`snapshots.json`）：刷新前保存在本地的旧参数；
  2. **接口元数据**（`endpoint-meta.json`）：provider 自己的 `/models` 返回的原始字段（如 Kimi 的名称、上下文窗口、多模态与档位枚举）；
  3. **官方规格表**（内置 `SPECS`）：已按官方文档与接口实测核对过的值；
  4. **DSH 内置目录**（本家 `<provider>.json`）；
  5. **models.dev**（`modelsdev.json`，免费免 Key，本地缓存 24 小时，自动丢弃 `output >= context` 的异常条目）；
  6. **其他厂商内置目录**（`catalog-other`）：跨目录匹配同名模型取众数；
  7. **同家目录兼容字段推断**：目录里没有的新模型，自动按多档/开关类型从同家其他模型推断 DSH 允许的 `compat` 字段；
  8. **在线探测**（`probes.json`，缓存 30 天）：对仍缺项的模型按需发轻量测试请求：
     - **最大输出上限**：发送超大 `max_tokens`，从接口 400 报错里解析真实上限（并用来夹紧静态来源过大的值）；
     - **思考档位**：发送非法档位，从 400 报错枚举里解析合法档位，或从 200 响应观察是否输出思考内容（不会因简单问题未触发思考而误关思考）；
     - **多模态认图**：发送 128×128 纯色 PNG 询问背景色，依次用蓝、红、橙三种颜色提问，两次答对判为支持图片输入，两次答错判为不支持（排除文本模型静默忽略图片后瞎猜；纯绿在部分厂商的视觉模型里会被误报成黑色，所以不用）。接口直接拒绝图片（400）也算不支持。
     - **不可用识别**：接口提示模型已下线（404 / 410）或当前 Key / 套餐无权使用（401 / 403）时立即停止探测，列表里打上「已下线」「无权访问」标签并建议移除；整家都被同一个错误拒绝（如额度用完）时只提示一句原因。
- **显式在线探测与配置核对（`probe`）**：对某家或全部 provider 的所有模型执行三项实测，并逐条和当前配置比对，结果分两类：**冲突**（按当前配置去用会出错，例如配置的最大输出高于接口实际上限、配置的思考档位被接口实测拒绝、图片能力与配置不符）给出建议值并可一键「采用」；**参考信息**（不影响使用，例如接口上限比配置高、接口还接受更多档位）只列出来，想采用再点。接口报错里列出的允许档位不一定全，所以档位冲突只认逐个实测的结果。
- **手动填写与安全核对（`set`）**：自动补不上的字段（例如完全陌生模型的上下文窗口）会在界面和工具输出里醒目标注「缺」，可直接在设置页展开内联表单填完保存。每次写入后都会让 DSH 重新解析核对，一旦有模型被拒绝或字段未按写入值生效，立即自动回滚到写入前的配置。

## 安装

```bash
dsh plugin --profile web add github:DarkDarkdDarkWine/dsh-model-refresh   # 从 GitHub 直接安装
dsh plugin --profile web add /path/to/dsh-model-refresh                    # 本地源码
```

把 `web` 换成你的 profile 名。DSH Desktop 上，新装的插件宿主端随下一条消息加载（设置页没出现就刷新一次窗口）；更新已经加载的副本要重启应用才生效。

## 入口

1. **Web 设置页**：打开 **设置 → 模型列表刷新**。
2. **Agent 工具**：直接对助手说「刷新模型列表」「给缺参数的模型补参数」「在线探测一下我的模型支持看图吗」「把某个模型的上下文改成 262144」等，助手会调用 `model_list_refresh`（支持 `refresh` / `preview` / `status` / `fill` / `probe` / `set` / `restore` 七个动作）。

## 可选插件配置（`cordis.patch.yml`）

```yaml
- id: dsh-model-refresh
  name: dsh-model-refresh
  config:
    # 追加需要排除的模型 id 正则（不区分大小写）
    exclude:
      - '^legacy-'
    # 是否在补参数/刷新时自动对仍缺项的模型发起在线探测（默认 true）
    probe: true
    # 是否查询 models.dev 公共目录缓存（默认 true）
    modelsDev: true
```

## 宿主端缓存目录

所有本地状态均保存在 `<DSH_HOME>/dsh-model-refresh/`（权限 `0600`）：

- `snapshots.json`：刷新前的参数快照；
- `endpoint-meta.json`：provider `/models` 返回的原始元数据；
- `modelsdev.json`：精简后的 `models.dev` 24 小时缓存；
- `probes.json`：在线能力探测结果（30 天有效）。

## 开发

```bash
npm test
```

测试用假的 DSH 宿主驱动真实插件代码：不联网、不改真实配置。测试需要 DSH 内置的模型目录：默认直接从已安装的 DSH Desktop 的 `app.asar` 里读；应用装在别处时，用 `DSH_APP_ASAR` 指向它的 `app.asar`，或用 `DSH_MODEL_REFRESH_CATALOG_ROOT` 指向已解包的应用根目录。

## 许可证

[MIT](LICENSE)
