/**
 * dsh-model-refresh — 界面端（v0.5）。
 *
 * 手写 wrapper，不经构建：DSH 用 window.__ModuleLoader__ 加载它，
 * require("react") 由宿主提供。挂一个 settings.section：「模型列表刷新」。
 *
 * 界面端不直接访问外网，也不持有 Key；所有数据与写操作全部走宿主端
 * /dsh-model-refresh/*.json（status / refresh / fill / probe / set / restore）。
 * prune = 清理在线实测不可用的模型（已下线 / 当前 Key 无权使用）。
 */
window.__ModuleLoader__.load({
  id: "dsh-model-refresh",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    const react = require("react");
    const h = react.createElement;
    const useState = react.useState;
    const useEffect = react.useEffect;
    const useCallback = react.useCallback;

    const BASE = "/dsh-model-refresh";

    const FIELD_DEFS = [
      { key: "name", label: "名称" },
      { key: "contextWindow", label: "上下文窗口" },
      { key: "maxTokens", label: "最大输出" },
      { key: "input", label: "输入" },
      { key: "reasoningEfforts", label: "思考档位" },
    ];
    const ALL_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    /** 参数的来源，顺序也是图例的顺序。 */
    const SOURCE_DEFS = [
      { source: "config", label: "已配置" },
      { source: "snapshot", label: "参数快照" },
      { source: "endpoint", label: "接口" },
      { source: "spec", label: "规格表" },
      { source: "catalog", label: "内置目录" },
      { source: "dev", label: "models.dev" },
      { source: "catalog-other", label: "其他目录" },
      { source: "probe", label: "实测" },
      { source: "default", label: "缺（需手动补）" },
    ];
    const SOURCE_LABELS = Object.assign(
      { none: "不用写", sibling: "同家目录" },
      Object.fromEntries(SOURCE_DEFS.map((item) => [item.source, item.label])),
    );

    const CSS = `
.dmr-root { display: flex; flex-direction: column; gap: 12px; }
.dmr-cards { display: flex; flex-direction: column; gap: 12px; }
.dmr-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.dmr-title { font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dmr-desc { margin-top: 4px; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.dmr-btn {
  flex: none; height: 28px; padding: 0 12px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  font-size: 12px; cursor: pointer;
}
.dmr-btn-xs {
  height: 22px; padding: 0 8px; border-radius: 4px; font-size: 11px;
}
.dmr-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dmr-btn:disabled { opacity: 0.55; cursor: default; }
.dmr-btn-primary {
  background: var(--dsw-alias-button-primary-fill, #222); border-color: transparent;
  color: var(--dsw-alias-label-primary-foreground, #fff);
}
.dmr-btn-primary:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, #222));
}
.dmr-btn-warn {
  border-color: var(--dsw-alias-state-warn-primary);
  color: var(--dsw-alias-state-warn-primary);
}
.dmr-card {
  display: flex; flex-direction: column; gap: 8px; padding: 12px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1);
}
.dmr-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.dmr-actions { display: flex; flex: none; gap: 6px; flex-wrap: wrap; }
.dmr-name { font-size: 13px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dmr-meta { font-size: 12px; color: var(--dsw-alias-label-tertiary); word-break: break-all; }
.dmr-tags { display: flex; flex-wrap: wrap; gap: 6px; }
.dmr-tag {
  padding: 1px 6px; border-radius: 4px; font-size: 11px; line-height: 18px;
  background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary);
}
.dmr-tag-add { color: var(--dsw-alias-state-success-primary); }
.dmr-tag-del { color: var(--dsw-alias-state-error-primary); }
.dmr-tag-warn { color: var(--dsw-alias-state-warn-primary); }
.dmr-err { font-size: 12px; line-height: 1.6; color: var(--dsw-alias-state-error-primary); word-break: break-all; }
.dmr-ok { font-size: 12px; line-height: 1.6; color: var(--dsw-alias-state-success-primary); }
.dmr-warn { font-size: 12px; line-height: 1.6; color: var(--dsw-alias-state-warn-primary); word-break: break-all; }
.dmr-hint { font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-tertiary); word-break: break-all; }
.dmr-models { display: flex; flex-wrap: wrap; gap: 6px; }
.dmr-legend { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.dmr-legend-item { display: inline-flex; align-items: center; gap: 4px; }
.dmr-swatch { width: 8px; height: 8px; border-radius: 2px; border: 1px solid var(--dsw-alias-border-l2); }
.dmr-details > summary { font-size: 12px; color: var(--dsw-alias-label-secondary); cursor: pointer; user-select: none; }
.dmr-list { display: flex; flex-direction: column; gap: 10px; margin-top: 8px; }
.dmr-item {
  display: flex; flex-direction: column; gap: 4px; font-size: 12px; line-height: 1.6;
  padding-top: 6px; border-top: 1px dashed var(--dsw-alias-border-l1);
}
.dmr-item:first-child { padding-top: 0; border-top: none; }
.dmr-item-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; }
.dmr-item-title { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.dmr-item-id { font-weight: 500; color: var(--dsw-alias-label-primary); word-break: break-all; }
.dmr-item-notes { display: flex; flex-direction: column; gap: 2px; }
.dmr-chips { display: flex; flex-wrap: wrap; gap: 4px 6px; }
.dmr-chip {
  display: inline-flex; align-items: baseline; gap: 4px; padding: 0 6px; border-radius: 4px;
  border: 1px solid var(--dsw-alias-border-l1); line-height: 18px;
}
.dmr-chip-label { font-size: 11px; color: var(--dsw-alias-label-tertiary); }
.dmr-chip-value { color: var(--dsw-alias-label-primary); word-break: break-all; }
.dmr-chip-config { border-color: var(--dsw-alias-border-l2); }
.dmr-chip-snapshot .dmr-chip-value { color: var(--dsw-alias-state-success-primary); }
.dmr-chip-endpoint .dmr-chip-value { color: #0ea5e9; }
.dmr-chip-spec .dmr-chip-value { color: var(--dsw-alias-accent-primary, #7c5cf6); }
.dmr-chip-catalog .dmr-chip-value { color: var(--dsw-alias-state-info-primary, #3b82f6); }
.dmr-chip-dev .dmr-chip-value { color: #14b8a6; }
.dmr-chip-catalog-other .dmr-chip-value { color: #a855f7; }
.dmr-chip-probe .dmr-chip-value { color: #16a34a; }
.dmr-chip-none { border-style: dashed; }
.dmr-chip-none .dmr-chip-value { color: var(--dsw-alias-label-tertiary); }
.dmr-chip-default { border-color: var(--dsw-alias-state-warn-primary); background: var(--dsw-alias-bg-layer-2); }
.dmr-chip-default .dmr-chip-value { color: var(--dsw-alias-state-warn-primary); font-weight: 500; }
.dmr-diff-row {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  padding: 4px 8px; border-radius: 6px; background: var(--dsw-alias-bg-layer-2);
  border-left: 3px solid var(--dsw-alias-state-warn-primary); font-size: 12px;
}
.dmr-diff-err { border-left-color: var(--dsw-alias-state-error-primary); }
.dmr-diff-note { border-left-color: var(--dsw-alias-label-tertiary); color: var(--dsw-alias-label-secondary); }
.dmr-form {
  display: flex; flex-direction: column; gap: 8px; margin-top: 6px; padding: 10px;
  border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2);
}
.dmr-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; }
.dmr-field { display: flex; flex-direction: column; gap: 3px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.dmr-field-miss > span { color: var(--dsw-alias-state-warn-primary); font-weight: 600; }
.dmr-input {
  height: 28px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: 12px;
}
.dmr-textarea {
  min-height: 54px; padding: 6px 8px; border-radius: 5px; border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; resize: vertical;
}
.dmr-checks { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; font-size: 12px; }
.dmr-check { display: inline-flex; align-items: center; gap: 4px; cursor: pointer; color: var(--dsw-alias-label-primary); }
`;

    let styled = false;
    function ensureStyle() {
      if (styled || typeof document === "undefined") return;
      styled = true;
      const style = document.createElement("style");
      style.setAttribute("data-dsh-model-refresh", "");
      style.textContent = CSS;
      document.head.appendChild(style);
    }

    const text = (cause) => (cause instanceof Error ? cause.message : String(cause));
    const list = (value) => (Array.isArray(value) ? value : []);
    const formatTime = (iso) => {
      const date = new Date(iso);
      return Number.isNaN(date.getTime()) ? String(iso) : date.toLocaleString();
    };
    const formatNumber = (value) => (typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("en-US") : null);
    const fieldLabel = (key) => (FIELD_DEFS.find((item) => item.key === key) || { label: key }).label;
    const fieldLabels = (keys) => list(keys).map(fieldLabel).join("、");

    function displayValue(key, value) {
      if (key === "contextWindow" || key === "maxTokens") {
        const number = formatNumber(value);
        return number === null ? String(value) : number;
      }
      if (key === "input") return Array.isArray(value) ? (value.includes("image") ? "文本+图片" : "仅文本") : String(value);
      if (key === "reasoningEfforts") {
        if (value === false) return "不思考";
        if (value !== null && typeof value === "object") return Object.keys(value).join(" / ");
        return String(value);
      }
      return String(value);
    }

    function SettingsPanel() {
      const [state, setState] = useState({
        loading: true,
        providers: [],
        error: null,
        catalogReadable: false,
        probeEnabled: true,
        modelsDevCachedAt: null,
      });
      const [busy, setBusy] = useState(null);
      const [results, setResults] = useState({});

      const load = useCallback(async () => {
        try {
          const res = await fetch(BASE + "/status.json", {
            headers: { accept: "application/json" },
            cache: "no-store",
          });
          const payload = await res.json();
          if (payload === null || typeof payload !== "object" || payload.ok === false) {
            setState({
              loading: false,
              providers: [],
              error: String((payload && payload.error) || "宿主端返回异常"),
              catalogReadable: false,
              probeEnabled: true,
              modelsDevCachedAt: null,
            });
            return;
          }
          setState({
            loading: false,
            providers: Array.isArray(payload.providers) ? payload.providers : [],
            error: null,
            catalogReadable: payload.catalogReadable === true,
            probeEnabled: payload.probeEnabled !== false,
            modelsDevCachedAt: payload.modelsDevCachedAt || null,
          });
        } catch (cause) {
          setState({
            loading: false,
            providers: [],
            error: "无法连接宿主端：" + text(cause),
            catalogReadable: false,
            probeEnabled: true,
            modelsDevCachedAt: null,
          });
        }
      }, []);

      useEffect(() => {
        ensureStyle();
        void load();
      }, [load]);

      const run = useCallback(
        async (kind, providers) => {
          setBusy({ scope: providers === null ? "all" : providers[0], kind });
          try {
            const res = await fetch(BASE + "/" + kind + ".json", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(kind === "restore" ? { provider: providers[0] } : providers === null ? {} : { providers }),
            });
            const payload = await res.json();
            if (payload === null || typeof payload !== "object" || !Array.isArray(payload.results)) {
              throw new Error(String((payload && payload.error) || "宿主端返回异常"));
            }
            if (payload.ok === false && payload.results.length === 0) {
              throw new Error(String(payload.error || "宿主端没有返回结果"));
            }
            setResults((prev) => {
              const next = Object.assign({}, prev);
              delete next.__transport;
              for (const result of payload.results) {
                next[result.provider] = Object.assign({ kind: result.kind || kind }, result);
              }
              return next;
            });
          } catch (cause) {
            const label = kind === "restore" ? "恢复失败："
              : kind === "prune" ? "清理失败："
              : kind === "fill" ? "补参数失败："
              : kind === "probe" ? "在线探测失败："
              : "刷新失败：";
            setResults((prev) =>
              Object.assign({}, prev, {
                __transport: { provider: "__transport", ok: false, error: label + text(cause) },
              }),
            );
          } finally {
            await load();
            setBusy(null);
          }
        },
        [load],
      );

      /** 手动填写或一键采用实测值：调用 POST /dsh-model-refresh/set.json。 */
      const saveModelParams = useCallback(
        async (providerName, modelId, params) => {
          setBusy({ scope: providerName, kind: "set", id: modelId });
          try {
            const res = await fetch(BASE + "/set.json", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ provider: providerName, id: modelId, params }),
            });
            const payload = await res.json();
            if (!payload || payload.ok !== true) {
              return { ok: false, error: String((payload && payload.error) || "保存失败") };
            }
            setResults((prev) => Object.assign({}, prev, { [providerName]: payload }));
            await load();
            return { ok: true };
          } catch (cause) {
            return { ok: false, error: text(cause) };
          } finally {
            setBusy(null);
          }
        },
        [load],
      );

      const transportError = results.__transport ? results.__transport.error : null;
      const canFillAll = state.providers.some(
        (provider) => provider.counts && (provider.counts.fillable > 0 || (state.probeEnabled && provider.counts.missing > 0)),
      );
      const unusableTotal = state.providers.reduce((sum, provider) => sum + list(provider.unusable).length, 0);

      return h(
        "div",
        { className: "dmr-root" },
        h(
          "div",
          { className: "dmr-head" },
          h(
            "div",
            null,
            h("div", { className: "dmr-title" }, "模型列表刷新"),
            h(
              "div",
              { className: "dmr-desc" },
              "刷新：从每个已配置 provider 自己的接口重新拉取模型列表，整体替换配置里的 models，覆盖前存快照。",
              h("br"),
              "补参数：按参数快照 → 接口元数据 → 官方规格表 → DSH 内置目录 → models.dev → 其他厂商目录 → 在线实测依次补齐缺失字段；已有参数不动，写完让 DSH 核对，不对自动撤回。",
              h("br"),
              "在线探测：实测最大输出上限、思考档位枚举与多模态图片识别，并对照配置标出不一致；自动补不上的字段（如陌生模型的上下文窗口）会标出「缺」，可直接在下面手动填写。",
            ),
          ),
          h(
            "div",
            { className: "dmr-actions" },
            h(
              "button",
              {
                type: "button",
                className: "dmr-btn",
                disabled: busy !== null || state.loading || !canFillAll,
                title: canFillAll ? "给所有 provider 里缺参数的模型补参数，不改列表" : "所有模型参数已齐",
                onClick: () => void run("fill", null),
              },
              busy !== null && busy.kind === "fill" ? (busy.scope === "all" ? "全部补参数中…" : "补参数中…") : "补参数",
            ),
            h(
              "button",
              {
                type: "button",
                className: "dmr-btn",
                disabled: busy !== null || state.loading || state.providers.length === 0,
                title: "对全部 provider 的模型做在线实测（输出上限 / 思考档位 / 多模态认图），并与配置比对",
                onClick: () => void run("probe", null),
              },
              busy !== null && busy.kind === "probe" ? (busy.scope === "all" ? "全部探测中…" : "探测中…") : "在线探测",
            ),
            h(
              "button",
              {
                type: "button",
                className: "dmr-btn dmr-btn-primary",
                disabled: busy !== null || state.loading || state.providers.length === 0,
                onClick: () => void run("refresh", null),
              },
              busy !== null && busy.kind === "refresh" ? (busy.scope === "all" ? "全部刷新中…" : "刷新中…") : "全部刷新",
            ),
            // 「清理不可用模型」只在有在线实测不可用的模型时出现
            unusableTotal > 0
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "dmr-btn",
                    disabled: busy !== null || state.loading,
                    title: "把在线实测已下线 / 当前 Key 无权使用的模型从列表里移除（移除前逐个重新实测确认）",
                    onClick: () => void run("prune", null),
                  },
                  busy !== null && busy.kind === "prune" ? (busy.scope === "all" ? "全部清理中…" : "清理中…") : `清理不可用模型（${unusableTotal}）`,
                )
              : null,
          ),
        ),
        transportError ? h("div", { className: "dmr-err" }, transportError) : null,
        state.error
          ? h(
              "div",
              { className: "dmr-err" },
              state.error + " ",
              h(
                "button",
                { type: "button", className: "dmr-btn", disabled: state.loading, onClick: () => void load() },
                "重试",
              ),
            )
          : null,
        state.loading
          ? h("div", { className: "dmr-hint" }, "加载中…")
          : state.error
            ? null
            : state.providers.length === 0
              ? h("div", { className: "dmr-hint" }, "还没有配置任何 provider。")
              : h(
                  "div",
                  { className: "dmr-cards", "aria-live": "polite" },
                  h(
                    "div",
                    { className: "dmr-legend" },
                    h("span", { key: "lead" }, "参数来源："),
                    SOURCE_DEFS.map((item) =>
                      h(
                        "span",
                        { key: item.source, className: "dmr-legend-item" },
                        h("span", { className: "dmr-swatch dmr-chip-" + item.source }),
                        item.label,
                      ),
                    ),
                    state.catalogReadable
                      ? null
                      : h("span", { key: "nocat" }, "（读不到 DSH 内置目录文件）"),
                  ),
                  state.providers.map((provider) =>
                    h(ProviderCard, {
                      key: provider.provider,
                      provider,
                      result: results[provider.provider],
                      busy: busy !== null && (busy.scope === "all" || busy.scope === provider.provider) ? busy : null,
                      disabled: busy !== null,
                      probeEnabled: state.probeEnabled,
                      onRefresh: () => void run("refresh", [provider.provider]),
                      onFill: () => void run("fill", [provider.provider]),
                      onProbe: () => void run("probe", [provider.provider]),
                      onPrune: () => void run("prune", [provider.provider]),
                      onRestore: () => void run("restore", [provider.provider]),
                      onSaveModel: (modelId, params) => saveModelParams(provider.provider, modelId, params),
                    }),
                  ),
                ),
      );
    }

    /** 一次操作的结果展示。 */
    function Outcome({ result, disabled, onApplyDiff, onPrune }) {
      if (result === undefined || result === null) return null;
      const lines = [];
      const filled = list(result.filled);
      const fillFailed = list(result.fillFailed);
      const missing = list(result.missing);

      if (result.kind === "set") {
        if (result.ok !== true) lines.push(h("div", { key: "e", className: "dmr-err" }, "保存失败：" + String(result.error || "未知错误")));
        else {
          lines.push(
            h("div", { key: "ok", className: "dmr-ok" }, `已保存「${result.id}」的 ${fieldLabels(result.changed) || "参数"}。`),
          );
        }
      } else if (result.kind === "probe") {
        if (result.ok !== true) {
          lines.push(h("div", { key: "e", className: "dmr-err" }, "探测失败：" + String(result.error || "未知错误")));
        } else {
          const diffs = list(result.diffs);
          const probeNotes = list(result.notes);
          const errors = list(result.errors);
          const retired = errors.filter((e) => e && e.retired === true);
          const forbidden = errors.filter((e) => e && e.forbidden === true);
          const failed = errors.filter((e) => !(e && (e.retired === true || e.forbidden === true)));
          lines.push(
            h(
              "div",
              {
                key: "sum",
                className: diffs.length > 0 ? "dmr-warn" : result.blockedReason || (diffs.length === 0 && list(result.learned).length === 0) ? "dmr-err" : "dmr-ok",
              },
              result.blockedReason
                ? `在线探测被接口拒绝：${result.blockedReason}（额度用完、Key 无效或套餐不匹配时会出现）`
                : diffs.length > 0
                  ? `在线探测完成（共 ${result.tested || 0} 个模型）：发现 ${diffs.length} 项实测与配置冲突。`
                  : list(result.learned).length === 0
                    ? `在线探测没有得到结果（共 ${result.tested || 0} 个模型）。`
                    : `在线探测完成（共 ${result.tested || 0} 个模型）：实测与当前配置没有冲突${probeNotes.length > 0 ? `，另有 ${probeNotes.length} 条参考信息` : ""}。`,
            ),
          );
          for (let i = 0; i < diffs.length; i += 1) {
            const d = diffs[i];
            lines.push(
              h(
                "div",
                { key: "d-" + i, className: "dmr-diff-row" + (d.severity === "error" ? " dmr-diff-err" : "") },
                h("span", null, `「${d.id}」${fieldLabel(d.field)}：${d.reason}`),
                d.suggestedParams
                  ? h(
                      "button",
                      {
                        type: "button",
                        className: "dmr-btn dmr-btn-xs",
                        disabled,
                        onClick: () => void onApplyDiff(d.id, d.suggestedParams),
                      },
                      "采用实测值",
                    )
                  : null,
              ),
            );
          }
          if (probeNotes.length > 0) {
            lines.push(h("div", { key: "notes-head", className: "dmr-hint" }, "参考信息（不用改；想采用就点右侧按钮）："));
            for (let i = 0; i < probeNotes.length; i += 1) {
              const d = probeNotes[i];
              lines.push(
                h(
                  "div",
                  { key: "n-" + i, className: "dmr-diff-row dmr-diff-note" },
                  h("span", null, `「${d.id}」${fieldLabel(d.field)}：${d.reason}`),
                  d.suggestedParams
                    ? h(
                        "button",
                        {
                          type: "button",
                          className: "dmr-btn dmr-btn-xs",
                          disabled,
                          onClick: () => void onApplyDiff(d.id, d.suggestedParams),
                        },
                        "采用",
                      )
                    : null,
                ),
              );
            }
          }
          if (retired.length > 0) {
            lines.push(
              h(
                "div",
                { key: "pr", className: "dmr-warn" },
                "接口提示已下线或不可用：" + retired.map((e) => `「${e.id}」`).join("、") + "。",
              ),
            );
          }
          if (forbidden.length > 0) {
            lines.push(
              h(
                "div",
                { key: "pf", className: "dmr-warn" },
                "接口提示当前 Key 或套餐无权使用：" + forbidden.map((e) => `「${e.id}」`).join("、") + "。",
              ),
            );
          }
          if (retired.length + forbidden.length > 0) {
            lines.push(
              h(
                "div",
                { key: "pun", className: "dmr-diff-row" },
                h("span", { className: "dmr-hint" }, "这些模型刷新时不会再自动加回来；想从列表里移除就点右侧按钮。"),
                h(
                  "button",
                  { type: "button", className: "dmr-btn dmr-btn-xs", disabled, onClick: onPrune },
                  "清理不可用模型",
                ),
              ),
            );
          }
          if (failed.length > 0 && !result.blockedReason) {
            lines.push(
              h(
                "div",
                { key: "pe", className: "dmr-hint" },
                "未能测完：" + failed.map((e) => `「${e.id}」${e.error}`).join("；") + "。",
              ),
            );
          }
        }
      } else if (result.kind === "prune") {
        const removed = list(result.removed);
        const kept = list(result.kept);
        const unconfirmed = list(result.unconfirmed);
        if (result.ok !== true && removed.length === 0) {
          lines.push(h("div", { key: "e", className: "dmr-err" }, "清理失败：" + String(result.error || "未知错误")));
        } else {
          lines.push(
            h(
              "div",
              { key: "ok", className: removed.length > 0 ? "dmr-ok" : "dmr-hint" },
              removed.length > 0
                ? `已从列表移除 ${removed.length} 个不可用模型（${removed.map((item) => `「${item.id}」`).join("、")}）。`
                : "没有需要清理的模型。",
            ),
          );
          if (kept.length > 0) {
            lines.push(h("div", { key: "kept", className: "dmr-hint" }, `重新实测已经可用、保留下来的：${kept.map((id) => `「${id}」`).join("、")}。`));
          }
        }
        if (unconfirmed.length > 0) {
          lines.push(
            h(
              "div",
              { key: "unc", className: "dmr-warn" },
              "没法确认、没有移除：" + unconfirmed.map((item) => `「${item.id}」${item.error}`).join("；") + "。",
            ),
          );
        }
      } else if (result.kind === "restore") {
        const restored = list(result.restored);
        if (result.ok !== true) lines.push(h("div", { key: "e", className: "dmr-err" }, "恢复失败：" + String(result.error || "未知错误")));
        else {
          lines.push(
            h(
              "div",
              { key: "ok", className: restored.length > 0 ? "dmr-ok" : "dmr-hint" },
              restored.length > 0 ? `已恢复 ${restored.length} 个模型的参数（${restored.join("、")}）。` : "没有需要恢复的参数。",
            ),
          );
        }
      } else if (result.kind === "fill") {
        if (result.ok !== true) {
          lines.push(h("div", { key: "e", className: "dmr-err" }, "补参数失败：" + String(result.error || "未知错误")));
        } else if (filled.length === 0) {
          lines.push(h("div", { key: "none", className: "dmr-hint" }, "没有需要补的参数。"));
        } else {
          lines.push(
            h(
              "div",
              { key: "ok", className: "dmr-ok" },
              `已补 ${filled.length} 个模型：` +
                filled.map((item) => `「${item.id}」${item.fields.length} 项（${fieldLabels(item.fields)}）`).join("；") +
                "。",
            ),
          );
        }
      } else if (result.ok === true) {
        const added = list(result.added);
        const removed = list(result.removed);
        const after = list(result.after);
        lines.push(
          h(
            "div",
            { key: "sum", className: "dmr-ok" },
            added.length + removed.length === 0
              ? `接口返回 ${after.length} 个模型，与当前配置一致。`
              : `接口返回 ${after.length} 个模型：新增 ${added.length} 个，移除 ${removed.length} 个。`,
          ),
        );
        if (added.length > 0) {
          lines.push(
            h("div", { key: "add", className: "dmr-models" }, added.map((id) => h("span", { key: id, className: "dmr-tag dmr-tag-add" }, "+ " + id))),
          );
        }
        if (removed.length > 0) {
          lines.push(
            h("div", { key: "del", className: "dmr-models" }, removed.map((id) => h("span", { key: id, className: "dmr-tag dmr-tag-del" }, "− " + id))),
          );
        }
        if (filled.length > 0) {
          lines.push(
            h(
              "div",
              { key: "filled", className: "dmr-ok" },
              `已补 ${filled.length} 个模型的参数：` + filled.map((item) => `「${item.id}」${fieldLabels(item.fields)}`).join("；") + "。",
            ),
          );
        }
      } else {
        lines.push(h("div", { key: "e", className: "dmr-err" }, "刷新失败：" + String(result.error || "未知错误")));
      }

      if (result.warning) lines.push(h("div", { key: "warn", className: "dmr-warn" }, String(result.warning)));
      if (fillFailed.length > 0) {
        lines.push(
          h(
            "div",
            { key: "failed", className: "dmr-warn" },
            "补不了的：" + fillFailed.map((item) => `「${item.id}」${String(item.error)}`).join("；") + "。",
          ),
        );
      }
      if (missing.length > 0) {
        lines.push(
          h(
            "div",
            { key: "missing", className: "dmr-warn" },
            "仍需手动填写：" + missing.map((item) => `「${item.id}」${fieldLabels(item.fields)}`).join("；") + "。",
          ),
        );
      }
      return lines.length === 0 ? null : h("div", { className: "dmr-outcome" }, lines);
    }

    function ProviderCard({ provider, result, busy, disabled, probeEnabled, onRefresh, onFill, onProbe, onPrune, onRestore, onSaveModel }) {
      const models = list(provider.models);
      const counts = provider.counts || { fillable: 0, missing: 0, unpinnable: 0, error: 0, diffs: 0 };
      const unusable = list(provider.unusable);
      const entries = typeof provider.entries === "number" ? provider.entries : models.length;
      const restorable = list(provider.restorable);
      const savedAt = provider.snapshot && provider.snapshot.savedAt ? formatTime(provider.snapshot.savedAt) : "";
      const needsAttention = (item) =>
        item.error
        || list(item.missing).length > 0
        || list(item.diffs).length > 0
        || list(item.fill).length > 0
        || item.retired === true
        || item.forbidden === true
        || item.bare === true;
      const attention = models.filter(needsAttention);
      const settled = models.filter((item) => !needsAttention(item));
      const running = busy !== null;
      const label = (kind, textVal) => (running && busy.kind === kind ? textVal : null);
      const canFill = counts.fillable > 0 || (probeEnabled && counts.missing > 0);

      const tags = [
        h("span", { key: "count", className: "dmr-tag" }, entries > 0 ? `${entries} 个模型` : "未配置模型（使用内置列表）"),
      ];
      if (provider.bare > 0) tags.push(h("span", { key: "bare", className: "dmr-tag dmr-tag-warn" }, `${provider.bare} 个只有 id`));
      if (counts.missing > 0) tags.push(h("span", { key: "missing", className: "dmr-tag dmr-tag-warn" }, `${counts.missing} 个需手动补`));
      if (counts.fillable > 0) tags.push(h("span", { key: "fillable", className: "dmr-tag dmr-tag-add" }, `${counts.fillable} 个可以补参数`));
      if (counts.diffs > 0) tags.push(h("span", { key: "diffs", className: "dmr-tag dmr-tag-del" }, `${counts.diffs} 项实测冲突`));
      if (unusable.length > 0) tags.push(h("span", { key: "unusable", className: "dmr-tag dmr-tag-del" }, `${unusable.length} 个不可用`));
      if (provider.api) tags.push(h("span", { key: "api", className: "dmr-tag" }, provider.api));
      if (provider.keyConfigured === false) tags.push(h("span", { key: "key", className: "dmr-tag dmr-tag-warn" }, "未配置 Key"));

      return h(
        "div",
        { className: "dmr-card" },
        h(
          "div",
          { className: "dmr-row" },
          h("div", { className: "dmr-name" }, provider.provider),
          h(
          "div",
          { className: "dmr-actions" },
          unusable.length > 0
            ? h(
                "button",
                {
                  type: "button",
                  className: "dmr-btn",
                  disabled,
                  title: `把在线实测不可用的 ${unusable.length} 个模型从列表里移除（${unusable.join("、")}）；移除前逐个重新实测确认`,
                  onClick: onPrune,
                },
                label("prune", "清理中…") || "清理不可用模型",
              )
            : null,
          restorable.length > 0
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "dmr-btn",
                    disabled,
                    title: `用${savedAt ? savedAt + " 的" : "刷新前的"}快照补回 ${restorable.length} 个模型的参数（${restorable.join("、")}）`,
                    onClick: onRestore,
                  },
                  label("restore", "恢复中…") || "恢复参数",
                )
              : null,
            h(
              "button",
              {
                type: "button",
                className: "dmr-btn",
                disabled: disabled || entries === 0,
                title: "对这家 provider 全部模型实测输出上限、思考档位与多模态认图",
                onClick: onProbe,
              },
              label("probe", "探测中…") || "在线探测",
            ),
            h(
              "button",
              {
                type: "button",
                className: "dmr-btn",
                disabled: disabled || !canFill,
                title: canFill ? "只补参数（含在线探测缺项），不改模型列表" : "没有需要补的参数",
                onClick: onFill,
              },
              label("fill", "补参数中…") || "补参数",
            ),
            h(
              "button",
              { type: "button", className: "dmr-btn", disabled, onClick: onRefresh },
              label("refresh", "刷新中…") || "刷新",
            ),
          ),
        ),
        provider.baseURL ? h("div", { className: "dmr-meta" }, provider.baseURL) : null,
        h("div", { className: "dmr-tags" }, tags),
        h(Outcome, { result, disabled, onApplyDiff: onSaveModel, onPrune }),
        models.length === 0
          ? null
          : h(
              "div",
              { className: "dmr-list" },
              attention.map((item) => h(ModelItem, { key: item.id, item, disabled, onSaveModel })),
              settled.length === 0
                ? null
                : h(
                    "details",
                    { className: "dmr-details" },
                    h("summary", null, `另有 ${settled.length} 个模型参数齐全`),
                    h(
                      "div",
                      { className: "dmr-list" },
                      settled.map((item) => h(ModelItem, { key: item.id, item, disabled, onSaveModel })),
                    ),
                  ),
            ),
      );
    }

    /** 内联手动填写/编辑参数表单。 */
    function EditForm({ item, disabled, onSave, onCancel }) {
      const fields = item.fields || {};
      const missing = list(item.missing);
      const cfgVal = (k) => (fields[k] && fields[k].source === "config" ? fields[k].value : undefined);
      const hintVal = (k) => (fields[k] && fields[k].source !== "default" && fields[k].source !== "none" ? fields[k].value : undefined);

      const initName = cfgVal("name") !== undefined ? String(cfgVal("name")) : (hintVal("name") && hintVal("name") !== item.id ? String(hintVal("name")) : "");
      const initCtx = cfgVal("contextWindow") !== undefined ? String(cfgVal("contextWindow")) : (hintVal("contextWindow") !== undefined ? String(hintVal("contextWindow")) : "");
      const initMax = cfgVal("maxTokens") !== undefined ? String(cfgVal("maxTokens")) : (hintVal("maxTokens") !== undefined ? String(hintVal("maxTokens")) : "");
      const initInput = cfgVal("input") || hintVal("input") || ["text"];
      const initEff = cfgVal("reasoningEfforts") !== undefined ? cfgVal("reasoningEfforts") : hintVal("reasoningEfforts");
      const initMode = initEff === false ? "false" : (initEff && typeof initEff === "object" ? "levels" : "keep");
      const initChecked = initEff && typeof initEff === "object" ? Object.keys(initEff) : ["low", "medium", "high"];
      const initOffNull = initEff && typeof initEff === "object" && initEff.off === null;

      const [nameVal, setNameVal] = useState(initName);
      const [ctxVal, setCtxVal] = useState(initCtx);
      const [maxVal, setMaxVal] = useState(initMax);
      const [hasImage, setHasImage] = useState(Array.isArray(initInput) && initInput.includes("image"));
      const [effMode, setEffMode] = useState(initMode);
      const [checkedLevels, setCheckedLevels] = useState(initChecked);
      const [offNull, setOffNull] = useState(initOffNull);
      const [compatText, setCompatText] = useState(item.compat && item.compat.value ? JSON.stringify(item.compat.value, null, 2) : "");
      const [saving, setSaving] = useState(false);
      const [err, setErr] = useState(null);

      const toggleLevel = (lvl) => {
        setCheckedLevels((prev) => (prev.includes(lvl) ? prev.filter((x) => x !== lvl) : prev.concat(lvl)));
      };

      const submit = async () => {
        setErr(null);
        const params = {};
        if (nameVal.trim().length > 0) params.name = nameVal.trim();
        if (ctxVal.trim().length > 0) {
          const n = Number(ctxVal.trim());
          if (!Number.isSafeInteger(n) || n < 1) { setErr("上下文窗口必须是正整数。"); return; }
          params.contextWindow = n;
        }
        if (maxVal.trim().length > 0) {
          const n = Number(maxVal.trim());
          if (!Number.isSafeInteger(n) || n < 1) { setErr("最大输出必须是正整数。"); return; }
          params.maxTokens = n;
        }
        params.input = hasImage ? ["text", "image"] : ["text"];
        if (effMode === "false") {
          params.reasoningEfforts = false;
        } else if (effMode === "levels") {
          const map = {};
          const nonOff = checkedLevels.filter((l) => l !== "off");
          if (nonOff.length === 0) { setErr("请至少勾选一个 off 以外的思考档位，或选择「不思考」。"); return; }
          for (const lvl of ALL_LEVELS) {
            if (!checkedLevels.includes(lvl)) continue;
            map[lvl] = lvl === "off" && offNull ? null : lvl;
          }
          params.reasoningEfforts = map;
        }
        if (compatText.trim().length > 0) {
          try {
            const parsed = JSON.parse(compatText.trim());
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
              setErr("compat 必须是一个 JSON 对象。");
              return;
            }
            params.compat = parsed;
          } catch (e) {
            setErr("compat 不是合法 JSON：" + text(e));
            return;
          }
        }
        setSaving(true);
        const res = await onSave(item.id, params);
        setSaving(false);
        if (res && res.ok) onCancel();
        else setErr((res && res.error) || "保存失败");
      };

      return h(
        "div",
        { className: "dmr-form" },
        h(
          "div",
          { className: "dmr-form-grid" },
          h(
            "label",
            { className: "dmr-field" },
            h("span", null, "名称（可选）"),
            h("input", {
              className: "dmr-input",
              type: "text",
              placeholder: item.id,
              value: nameVal,
              onChange: (e) => setNameVal(e.target.value),
            }),
          ),
          h(
            "label",
            { className: "dmr-field" + (missing.includes("contextWindow") ? " dmr-field-miss" : "") },
            h("span", null, "上下文窗口" + (missing.includes("contextWindow") ? "（缺）" : "")),
            h("input", {
              className: "dmr-input",
              type: "number",
              min: 1,
              placeholder: "如 1048576 / 262144",
              value: ctxVal,
              onChange: (e) => setCtxVal(e.target.value),
            }),
          ),
          h(
            "label",
            { className: "dmr-field" + (missing.includes("maxTokens") ? " dmr-field-miss" : "") },
            h("span", null, "最大输出" + (missing.includes("maxTokens") ? "（缺）" : "")),
            h("input", {
              className: "dmr-input",
              type: "number",
              min: 1,
              placeholder: "如 131072 / 65536",
              value: maxVal,
              onChange: (e) => setMaxVal(e.target.value),
            }),
          ),
        ),
        h(
          "div",
          { className: "dmr-checks" },
          h(
            "label",
            { className: "dmr-check" },
            h("input", { type: "checkbox", checked: hasImage, onChange: (e) => setHasImage(e.target.checked) }),
            "支持图片输入（多模态）",
          ),
        ),
        h(
          "div",
          { className: "dmr-field" },
          h("span", null, "思考档位"),
          h(
            "div",
            { className: "dmr-checks" },
            h(
              "label",
              { className: "dmr-check" },
              h("input", { type: "radio", name: "eff-" + item.id, checked: effMode === "keep", onChange: () => setEffMode("keep") }),
              "不改动",
            ),
            h(
              "label",
              { className: "dmr-check" },
              h("input", { type: "radio", name: "eff-" + item.id, checked: effMode === "false", onChange: () => setEffMode("false") }),
              "不思考",
            ),
            h(
              "label",
              { className: "dmr-check" },
              h("input", { type: "radio", name: "eff-" + item.id, checked: effMode === "levels", onChange: () => setEffMode("levels") }),
              "支持思考（勾选档位）",
            ),
          ),
          effMode === "levels"
            ? h(
                "div",
                { className: "dmr-checks", style: { marginTop: "4px" } },
                ALL_LEVELS.map((lvl) =>
                  h(
                    "label",
                    { key: lvl, className: "dmr-check" },
                    h("input", { type: "checkbox", checked: checkedLevels.includes(lvl), onChange: () => toggleLevel(lvl) }),
                    lvl,
                  ),
                ),
                checkedLevels.includes("off")
                  ? h(
                      "label",
                      { key: "offnull", className: "dmr-check" },
                      h("input", { type: "checkbox", checked: offNull, onChange: (e) => setOffNull(e.target.checked) }),
                      "off 不发字段（null）",
                    )
                  : null,
              )
            : null,
        ),
        h(
          "details",
          { className: "dmr-details" },
          h("summary", null, "高级：compat 兼容字段（JSON，可选）"),
          h("textarea", {
            className: "dmr-textarea",
            placeholder: '{"thinkingFormat":"openai","supportsReasoningEffort":true}',
            value: compatText,
            onChange: (e) => setCompatText(e.target.value),
          }),
        ),
        err ? h("div", { className: "dmr-err" }, err) : null,
        h(
          "div",
          { className: "dmr-actions" },
          h(
            "button",
            { type: "button", className: "dmr-btn dmr-btn-xs dmr-btn-primary", disabled: disabled || saving, onClick: () => void submit() },
            saving ? "保存中…" : "保存并核对",
          ),
          h(
            "button",
            { type: "button", className: "dmr-btn dmr-btn-xs", disabled: saving, onClick: onCancel },
            "取消",
          ),
        ),
      );
    }

    /** 单个模型：参数芯片 + 实测差异与采用按钮 + 内联手动填写表单。 */
    function ModelItem({ item, disabled, onSaveModel }) {
      const [editing, setEditing] = useState(false);
      const fields = item.fields && typeof item.fields === "object" ? item.fields : {};
      const missing = list(item.missing);
      const diffs = list(item.diffs);
      const probeNotes = list(item.notes);
      const chips = [];

      for (const def of FIELD_DEFS) {
        const field = fields[def.key];
        const source = field && field.source ? field.source : "default";
        if (source === "default" && def.key === "name") continue;
        const value = source === "default"
          ? `缺${def.key === "reasoningEfforts" ? "" : " · 默认 " + displayValue(def.key, field && field.value)}`
          : source === "none"
            ? "不思考"
            : displayValue(def.key, field.value);
        chips.push(
          h(
            "span",
            {
              key: def.key,
              className: "dmr-chip dmr-chip-" + source,
              title: `${def.label}：${SOURCE_LABELS[source] || source}`,
            },
            h("span", { className: "dmr-chip-label" }, def.label),
            h("span", { className: "dmr-chip-value" }, value),
          ),
        );
      }

      const notes = [];
      if (item.error) {
        notes.push(h("span", { key: "error", className: "dmr-err" }, "DSH 不认这个模型：" + String(item.error)));
      } else {
        if (item.fillError) notes.push(h("span", { key: "fillError", className: "dmr-warn" }, String(item.fillError)));
        if (list(item.fill).length > 0) {
          notes.push(h("span", { key: "fill", className: "dmr-ok" }, `点「补参数」补上：${fieldLabels(item.fill)}。`));
        }
        if (item.note) notes.push(h("span", { key: "note", className: missing.length > 0 ? "dmr-warn" : "dmr-hint" }, String(item.note)));
      }

      return h(
        "div",
        { className: "dmr-item" },
        h(
          "div",
          { className: "dmr-item-head" },
          h(
            "div",
            { className: "dmr-item-title" },
            h("span", { className: "dmr-item-id" }, item.id),
            item.bare === true ? h("span", { className: "dmr-tag dmr-tag-warn" }, "只有 id") : null,
            missing.length > 0 ? h("span", { className: "dmr-tag dmr-tag-warn" }, `缺 ${missing.length} 项`) : null,
            item.retired === true
              ? h("span", { className: "dmr-tag dmr-tag-del", title: "在线实测时接口提示该模型已下线或不可用" }, "已下线")
              : null,
            item.forbidden === true
              ? h("span", { className: "dmr-tag dmr-tag-del", title: "在线实测时接口提示当前 Key 或套餐无权使用该模型" }, "无权访问")
              : null,
            item.probe && item.probe.probedAt
              ? h("span", { className: "dmr-tag", title: `上次实测：${formatTime(item.probe.probedAt)}` }, "已实测")
              : null,
          ),
          h(
            "button",
            {
              type: "button",
              className: "dmr-btn dmr-btn-xs" + (missing.length > 0 ? " dmr-btn-warn" : ""),
              disabled,
              onClick: () => setEditing((v) => !v),
            },
            editing ? "收起" : (missing.length > 0 ? "手动填写" : "编辑"),
          ),
        ),
        h("div", { className: "dmr-chips" }, chips),
        diffs.length > 0
          ? diffs.map((d, i) =>
              h(
                "div",
                { key: "diff-" + i, className: "dmr-diff-row" + (d.severity === "error" ? " dmr-diff-err" : "") },
                h("span", null, `${fieldLabel(d.field)}：${d.reason}`),
                d.suggestedParams
                  ? h(
                      "button",
                      {
                        type: "button",
                        className: "dmr-btn dmr-btn-xs",
                        disabled,
                        onClick: () => void onSaveModel(item.id, d.suggestedParams),
                      },
                      "采用实测值",
                    )
                  : null,
              ),
            )
          : null,
        probeNotes.length > 0
          ? probeNotes.map((d, i) =>
              h(
                "div",
                { key: "note-" + i, className: "dmr-diff-row dmr-diff-note" },
                h("span", null, `${fieldLabel(d.field)}：${d.reason}`),
                d.suggestedParams
                  ? h(
                      "button",
                      {
                        type: "button",
                        className: "dmr-btn dmr-btn-xs",
                        disabled,
                        onClick: () => void onSaveModel(item.id, d.suggestedParams),
                      },
                      "采用",
                    )
                  : null,
              ),
            )
          : null,
        notes.length === 0 ? null : h("div", { className: "dmr-item-notes" }, notes),
        editing ? h(EditForm, { item, disabled, onSave: onSaveModel, onCancel: () => setEditing(false) }) : null,
      );
    }

    // ---- 挂载 ----

    function apply(ctx) {
      const wire = (ready) => {
        const register = () => {
          ready.slots.inject("settings.section", () =>
            ready.slots.register(
              {
                name: "settings.section",
                id: "model-refresh",
                order: 65,
                label: () => "模型列表刷新",
              },
              () => react.createElement(SettingsPanel, null),
            ),
          );
        };
        if (typeof ready.effect === "function") ready.effect(register, "dsh-model-refresh: mounts");
        else register();
      };

      if (typeof ctx.inject === "function") {
        ctx.inject(["slots"], wire);
        return;
      }
      if (ctx.slots !== undefined) wire(ctx);
    }

    exports.apply = apply;
    return module.exports;
  },
});
