# Verification by runtime

## SDK 2

- Inspect the current host, SDK and installed versions. Verify the source directory with `plugin_verify`. Capture the rendered slots, simulated actions, problems and unchecked behavior.
- In the desktop, install the source folder and preview before enabling. Check the request against the manifest. In preview, controls are disabled.
- Enable and exercise controls, including persistence after restart, validation errors, refused actions, unavailable services and absence of a trusted project. Check actual output and the scope of side effects.
- Install a higher version with the same id. Check retained settings, switching back and rejection of a faulty version. Disable while idle and during an action. Verify that panels and effects disappear. Uninstall only disposable test copies.
- In the source repository, build the desktop main and renderer, then run `pnpm --filter @lcode/desktop smoke:studio` for the three shipped examples. The test uses a disposable profile, simulated dialogs and a local model server.

## Trusted legacy plugins

Run the following only for reviewed, trusted code. An isolated data directory does not isolate Node execution.

## 1. Manifest parses and validates

```sh
node -e "JSON.parse(require('fs').readFileSync('lcode.json','utf8')); console.log('json ok')"
```

Then check by eye (the schema is closed — unknown fields reject):

- [ ] `id` matches `^[a-z0-9]+(?:[.-][a-z0-9]+)+$` (at least two segments, lowercase)
- [ ] `version` is semver
- [ ] `engines.lcode` is a range the host satisfies
- [ ] `entry` is a **relative** path that exists
- [ ] `permissions` present (empty `{}` if none)
- [ ] `contributes` present

## 2. Entry loads in plain Node

```sh
node --input-type=module -e "import('file:///ABSOLUTE/PATH/src/index.js').then(m => console.log('exports:', Object.keys(m)))"
```

Expect `exports: [ 'activate' ]` (plus `deactivate` if you export it).

If this fails, the plugin will never load. Common causes: TypeScript source pointed at by `entry`,
a missing dependency, or a syntax error only the bundler accepted.

## 3. `contributes` matches registrations

Read `src/index.js` and list every `registerTool` / `registerPromptSection` call. Compare against
`lcode.json`:

```
registerTool({name:'hello'})        → contributes.tools must contain "hello"
registerPromptSection('rules', ...) → contributes.promptSections must contain "rules"
ctx.on('session/end',...) → activation.events must contain "session/end"
```

A mismatch is not a warning — the host throws at activation.

## 4. Permissions cover what the code does

- [ ] Every `fs` path the plugin opens is inside `permissions.fs.read` / `.write`
- [ ] Every hostname is in `permissions.network.domains`
- [ ] Every executable is in `permissions.spawn.allow`

Start empty and add only what you actually use. A plugin requesting `**` is one the user will refuse.

## 5. Disposers exist for everything you created

Grep your entry for `setInterval`, `setTimeout`, `spawn`, `watch`, `createServer`, `addEventListener`.
Each needs a matching cleanup in the disposer:

```js
export async function activate(ctx) {
  const timer = setInterval(tick, 1000)
  const child = spawn('long-running')
  return () => {
    clearInterval(timer)
    child.kill()
  }
}
```

## 6. Install into a scratch profile and load

Use `plugin_verify` with approval, then the normal installer in a separate test profile. Copying a folder into the installed directory does not register it. Enable only after review. Confirm the following.

- [ ] The plugin appears in the plugin list with state `active` (not `failed`)
- [ ] The tool appears in the model's tool list
- [ ] Its prompt section (if any) appears in the assembled system prompt
- [ ] The plugin log has no error lines
- [ ] Disabling and re-enabling it works

**This step is the only one that proves it works.** Steps 1–5 are cheap filters; step 6 is the
real test.

## 7. Exercise the tool

Ask the model to use it, or call it directly if the host offers a way. Confirm:

- [ ] Success returns `{ ok: true, value }` with the shape you documented
- [ ] Failure returns `{ ok: false, error: { code, message } }` — not a thrown exception
- [ ] The model actually invokes it from the description alone (if not, rewrite the description)

## Common failures and where they hide

| Symptom | Check |
|---|---|
| Plugin `failed` immediately | Step 2 (entry loads) and top-level `ctx` use |
| Plugin `active`, no tool visible | Step 3 (`contributes`) |
| Tool visible, call errors with denial | Step 4 (permissions) |
| Tool works, then plugin dies | Unhandled rejection; check the log |
| Works locally, fails after install | Absolute paths, or a dependency not shipped |
| Works until restart, then gone | Registered at module top level instead of in `activate` |

## What not to claim

Do not report "the plugin works" from any of these alone:

- TypeScript compiles
- Unit tests pass (they do not exercise the host handshake)
- The manifest validates (it says nothing about the code)

Only step 6, plus one real tool invocation, supports the claim.
