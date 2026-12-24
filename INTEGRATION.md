# Optional panel and action integration

This interface lets a preset or another extension display the existing summary
panel and invoke its manual action. Installing this change does not enable an
integration, change defaults, move a panel, migrate data or start another engine.
The normal extension settings page and floating window remain the default UI.

`window.MeowLargeSummary` is also available as the named ES module export
`integration` from `index.js`. Wait until `getState().ready` is true. Listen to
`meow-large-summary-state` on the Tavern window for subsequent changes, and read
the initial state when attaching a listener. Do not import a second copy under a
cache-busted URL: the installed extension owns initialization.

## State

`getState()` returns a frozen snapshot with `ready`, `enabled`, `autoEnabled`, `busy`,
`paused`, `stage`, `tokens`, `tokensEstimated`, `sourceVersion`, `capabilities`,
`externalRoute` and a short `message`. It contains no
settings object, credentials, chat identity, prompt or summary text. The event
`detail` has the same shape. `tokens: null` means no count is available. When
`tokensEstimated` is true, `tokens` is a Lite estimate from the last input and reply.

Read `autoEnabled` for the saved automatic trigger preference. `paused` reflects
the panel's automatic checks, including pending saves, missing memory, unfinished
jobs, source changes and incomplete hiding. A paused chat may still allow a
manual action. Use `message` for display and open the panel for recovery choices.

## Actions

- `await runManual()` uses the saved mode, template and post-save visibility setting.
- `await runManual({ mode: 'incremental' | 'merged' })` chooses a mode for this run
  only, leaving the user's mode and settings drafts intact.
- `await runManual({ hideAfter: false })` (1.10.0) saves the summary and keeps
  message visibility unchanged. Pass `true` to apply the saved recent-message
  count after verification. Only ordinary summaries can hide messages.
  Check `api.getState().capabilities?.includes('runManual.hideAfter')` before
  relying on this option. Older builds may ignore it and hide messages.
- `await runManual({ operation: 'compact' })` merges existing summaries only.
- `await runManual({ mode, template: '…' })` (1.6.0) uses the given template for
  this run only. It is not saved and does not alter the user's templates, mode or
  drafts. It goes through the same macro expansion, input checks, segmentation,
  save verification and hiding as a normal summary, and a resumed job keeps it.
  Only for ordinary summaries; an empty string or use with `compact`/`compress`
  throws `TypeError`.
- `await runManual({ operation: 'compress', target })` (1.6.0) compresses the
  existing summary to `target` tokens (default: the user's setting, minimum 500).
  The panel's round limit applies (1–6, default 3). Compression stops when the
  target is met or a further round fails to shorten the result. One round can
  require multiple requests. Like `compact`, it never changes message visibility.
- `await setEnabled(boolean)` uses the native switch, cancellation, archive
  activation and confirmed settings-save path. `true` means persistence was
  confirmed; archive cleanup/synchronization may still be busy. Turning off while
  busy is allowed, just like the native switch. A failed save returns `false` and
  retains the native error notice and runtime switch behavior.

Actions return `false` when not ready, disabled or busy, or when the native action
does not complete successfully. Invalid mode/operation/type throws `TypeError`.
All summary checks, locking, save verification and hiding remain in the native
engine. Rebuild, deletion and recovery continue through the original panel.

Jobs started in 1.10.0 check the original messages, their visibility and
the destination summary before resuming. Changing the post-save preference
or the recent-message count alone does not invalidate generated text.
Older jobs retain their original validation rules.

## External route (1.7.0)

`setExternalRoute(route | null)` registers an optional model connection for the
user-selected `external` API mode. `route` is `{ id: string, label: string,
resolve: async () => RouteFields }`. A registration replaces the previous one;
`null` unregisters it. Invalid arguments throw `TypeError`. Successful calls
return `true` and emit `meow-large-summary-state`, even if the label is unchanged.
The registration is memory-only; register again on each page load. It never
changes the user's selected API mode or saves credentials in extension settings.

`RouteFields` accepts the following fields, using the same formats as SillyTavern's
chat-completions backend (other fields are ignored):

- Required: `chat_completion_source`, `model` (nonempty strings).
- Optional: `secret_id`, `custom_url`, `custom_include_headers`, `reverse_proxy`,
  `proxy_password`, `vertexai_region`, `zai_endpoint`, `siliconflow_endpoint`,
  `minimax_endpoint`, `custom_prompt_post_processing`, `max_tokens`, `temperature`.
- Optional `label` is display text for the resolved connection, never sent to the backend.
  Supply a label that contains no credentials.
- Optional `max_input_tokens` (1.10.0) declares a positive integer input limit.
  Since 1.11.0 new summaries default to one request and stop on overflow.
  In this mode the declared limit takes precedence over the user's batch cap.
  Opt-in automatic batching uses the smaller of the two limits.
  The full Tavern prompt also respects the host input budget.
  Without a declared limit, both modes use the user's cap.
  This field is never forwarded to the backend. Use `max_tokens` for the output limit.

The resolver runs when a summary is generated, and its result is pinned for
that run, including its segments. Resuming generation resolves the route
again and verifies its identity, model and generation limits. A completed
1.10.0 job awaiting only a save can retry the write without resolving the route
or requesting another model response.
Only the whitelisted connection fields are accepted. Messages are assembled by
Tavern; `type`, `n`, and streaming remain under the extension's control. If absent,
`max_tokens` defaults to 65536 and `custom_prompt_post_processing` inherits the
assembled request. The backend reads `secret_id` using its normal secrets store.
The source coverage, stream handling, model-specific options, watchdog, worldbook
write verification and hiding are all handled by the existing summary engine.

The user can select **External route** in API settings after a route is registered.
If a saved external route is unregistered, fails to resolve or returns invalid
required fields, the summary stops with an error before contacting a model. The
saved mode remains `external`; there is no fallback to main or secondary.

`getState().capabilities.externalRoute === true` is the feature check. The existing
capabilities list also contains `externalRoute`. `getState().externalRoute` reports
only `{ registered: boolean, label: string }`. No resolved connection fields are
included in state or its events. Older versions have no `setExternalRoute` method.

```js
const api = window.MeowLargeSummary;
if (api?.getState()?.capabilities?.externalRoute) {
    api.setExternalRoute({
        id: 'blueprint-subapi',
        label: '蓝图副 API',
        resolve: () => window.BlueprintSubApi.routeFields(),
    });
}
// When the integration unloads:
// api.setExternalRoute(null);
```

## Embedding

`mount(container)` accepts a connected HTML element in the Tavern document and
returns a boolean. It moves the **same** panel, including its listeners, current
tab, drafts and task controls. It temporarily suppresses the floating launcher
without saving a visibility preference. An already occupied panel refuses a
different container; mounting the same container is idempotent.

`unmount(container)` only releases that container's own mount. It returns the
panel to its original extension settings location and restores the user's
launcher preference. Removing the container automatically releases it too.
Unmounting does not disable the plugin, cancel tasks, save settings, clear drafts
or remove summary records. A preset must release its mount on navigation/unload
and remove its own state listener; it must not destroy the extension.

```js
const api = window.MeowLargeSummary;
const onState = event => renderStatus(event.detail);
window.addEventListener('meow-large-summary-state', onState);
renderStatus(api.getState());
if (api.getState().ready) api.mount(container);

// On leaving the host panel:
api.unmount(container);
window.removeEventListener('meow-large-summary-state', onState);
```

Embedding does not adopt records from a different plugin/preset namespace.
Integrators must resolve their own previous engine's lifecycle and ownership
before switching. Since 1.2.18, `window.MewoLargeSummary` remains an alias of the same API and
`mewo-large-summary-state` is still emitted for existing integrations. New code
should use the corrected names above and subscribe to only one event name.
No settings or summary records are migrated.
