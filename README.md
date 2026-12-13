# dsh-model-refresh

**English** | [简体中文](README.zh-CN.md)

DeepSeek Harness (DSH) plugin: fetches the latest model list from each configured provider's own `/models` endpoint and **auto-fills model parameters from multiple sources plus live capability probing**, so that every model in the list gets usable parameters wherever possible. Whatever cannot be filled automatically is flagged clearly and has an inline form for filling it in by hand.

## Features

- **Refresh the list (`refresh` / `preview`)**: skips DSH's built-in catalog, which lags behind, and replaces the `models` stored in the config with what each provider returns for its own `baseURL + api + key` (non-chat models such as `tts / asr / embedding / rerank / realtime / whisper / speech / voice` are filtered out by default). A snapshot is saved before anything is overwritten, and parameters can be restored at any time. Models that live probing found retired, or unavailable on the current key / plan, are not added back automatically (flags older than a day are re-probed first, so a model that has come back is added again).
- **Multi-source auto-fill (`fill`)**: only fills fields that are missing in the config; existing fields are never touched. Sources, in order of priority:
  1. **Parameter snapshot** (`snapshots.json`): previous values saved locally before a refresh;
  2. **Endpoint metadata** (`endpoint-meta.json`): raw fields returned by the provider's own `/models` (e.g. Kimi's name, context window, modalities and effort enums);
  3. **Official spec table** (built-in `SPECS`): values checked against official docs and live endpoints;
  4. **DSH built-in catalog** (the provider's own `<provider>.json`);
  5. **models.dev** (`modelsdev.json`; free and key-less, cached locally for 24 hours, entries with `output >= context` are dropped automatically);
  6. **Other providers' built-in catalogs** (`catalog-other`): matches same-named models across catalogs and takes the most common value;
  7. **Sibling-based `compat` inference**: for new models that are not in the catalog, infers the DSH-allowed `compat` fields from other models of the same provider (multi-effort vs. toggle style);
  8. **Live probing** (`probes.json`, cached for 30 days): for models that still lack something, sends lightweight test requests on demand:
     - **Max output cap**: sends an oversized `max_tokens` and parses the real cap out of the endpoint's 400 error (also used to clamp static values that are too large);
     - **Thinking efforts**: sends an invalid effort and parses the legal values from the 400 error, or inspects a 200 response for thinking output (a simple prompt that happens not to trigger thinking never turns thinking off);
     - **Vision check**: sends a 128×128 solid-colour PNG and asks for the background colour, trying blue, red and orange in turn; two correct answers count as "supports image input", two wrong answers as "does not" (this rules out text models that silently ignore the image and guess; pure green is deliberately not used because some vendors' vision models misreport it as black). An endpoint that rejects images outright (400) also counts as "does not";
     - **Unavailability detection**: when the endpoint reports a model as retired (404 / 410) or the current key / plan as lacking access (401 / 403), probing stops at once, the model gets a "retired" / "no access" tag in the list together with a suggestion to remove it; if a whole provider is rejected by the same error (e.g. quota exhausted), a single line with the reason is shown.
- **Explicit probing and config check (`probe`)**: runs all three live tests on every model of one or all providers and compares each result with the current config. Results come in two kinds: **conflicts** (using the current config would fail — the configured max output is above the endpoint's real cap, a configured reasoning level is rejected by the endpoint in a real request, image capability does not match) with a suggested value and one-click apply, and **notes** (harmless — the endpoint's cap is higher than configured, or it also accepts more reasoning levels) that are listed without pushing a change. The allowed-level list in an endpoint's error message can be incomplete, so a level only counts as rejected when a real request with that level was refused.
- **Prune unusable models (`prune`)**: models that live probing found retired ("no longer available") or unavailable on the current key / plan are flagged in the UI. "Prune unusable models" re-probes each one first and removes only those still blocked (ones that work again are kept and unflagged); if the endpoint rejects the key as a whole (quota used up, network down) nothing can be confirmed and nothing is removed. Works for one provider or for all.
- **Manual fill with safe verification (`set`)**: fields that cannot be filled automatically (e.g. the context window of a completely unknown model) are prominently marked as missing in both the UI and the tool output, and can be filled in through an inline form on the settings page. After every write the plugin makes DSH re-parse the config and checks the result; if any model is rejected or a field does not take effect as written, the config is rolled back to what it was before the write.

## Install

```bash
dsh plugin --profile web add github:DarkDarkdDarkWine/dsh-model-refresh   # straight from GitHub
dsh plugin --profile web add /path/to/dsh-model-refresh                    # local checkout
```

Replace `web` with the name of your profile. On DSH Desktop the host side picks up a newly added plugin with the next message (refresh the window if the settings page does not show up); updating a copy that is already loaded takes effect after restarting the app.

## Entry points

1. **Web settings page**: open **Settings → Model list refresh**.
2. **Agent tool**: just ask the assistant — "refresh the model list", "fill in the missing model parameters", "probe whether my models can see images", "change the context window of model X to 262144". It calls `model_list_refresh` with one of eight actions: `refresh` / `preview` / `status` / `fill` / `probe` / `set` / `restore` / `prune`.

## Optional plugin config (`cordis.patch.yml`)

```yaml
- id: dsh-model-refresh
  name: dsh-model-refresh
  config:
    # Extra model-id patterns to exclude (case-insensitive regex)
    exclude:
      - '^legacy-'
    # Probe models that are still missing something after fill/refresh (default: true)
    probe: true
    # Query the public models.dev catalog cache (default: true)
    modelsDev: true
```

## Host-side cache directory

All local state lives in `<DSH_HOME>/dsh-model-refresh/` (files are created with mode `0600`):

- `snapshots.json`: parameter snapshots taken before a refresh;
- `endpoint-meta.json`: raw metadata returned by each provider's `/models`;
- `modelsdev.json`: slimmed 24-hour cache of models.dev;
- `probes.json`: live probe results (valid for 30 days); the retired / not-entitled flags in it are valid for one day, after which the model is re-probed.

## Development

```bash
npm test
```

The suite drives the real plugin code against a fake DSH host — no network access, no changes to your real config. It needs DSH's built-in model catalog: by default those files are read straight out of the installed DSH Desktop's `app.asar`. If the app lives somewhere else, point `DSH_APP_ASAR` at its `app.asar`, or set `DSH_MODEL_REFRESH_CATALOG_ROOT` to an already-extracted app root.

## License

[MIT](LICENSE)
