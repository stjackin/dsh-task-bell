#!/usr/bin/env node
/**
 * Standalone smoke test for dsh-task-bell — no DSH host required.
 * Run: node test/smoke.mjs   (exits non-zero on failure)
 *
 * Drives the real apply() with a fake cordis context that mimics the parts of
 * the live services this plugin touches:
 *  - event listeners captured from ctx.on()
 *  - a command registry that THROWS on duplicate names (like @deepseek-ai/
 *    dsh-scope NamedEntries.insert) and returns a real unregister disposer
 *    (like @deepseek-ai/dsh-commands register())
 *  - ctx.effect() running the body immediately and collecting the returned
 *    cleanup, with ctx.dispose() running cleanups in reverse (like a cordis
 *    fiber unload) — this is what makes the HMR-reload regression test real.
 * Uses dryRun so no sound is ever played here.
 */
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import { findLinuxSystemSound, LINUX_SYSTEM_SOUND_CANDIDATES } from '../lib/sound.js'

/** Minimal fake cordis context; optionally share a command registry across
 *  instances to simulate the commands service surviving a plugin reload. */
function makeCtx(sharedRegistry) {
  const listeners = new Map()
  const commands = []
  const effects = []
  const warnings = []
  const infos = []
  const commandRegistry = sharedRegistry ?? new Map()
  const ctx = {
    listeners, commands, effects, warnings, infos, commandRegistry,
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    logger: { info: (m) => infos.push(m), warn: (m) => warnings.push(m) },
    effect(fn, label) {
      const cleanup = fn() // cordis runs the body; a returned function is the disposer
      const entry = { label, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      effects.push(entry)
      return () => entry.cleanup?.()
    },
    dispose() {
      for (let i = effects.length - 1; i >= 0; i--) {
        try { effects[i].cleanup?.() } catch { /* best effort */ }
      }
    },
  }
  ctx.commands = {
    register(def) {
      if (commandRegistry.has(def.name)) {
        throw new Error(`command "${def.name}" is already registered`)
      }
      commandRegistry.set(def.name, def)
      commands.push(def)
      return () => { commandRegistry.delete(def.name) }
    },
  }
  ctx.registeredCommands = commands
  return ctx
}

function rootAgent(id = 'root-1') {
  return { session: { header: { id, isSeeded: false } } }
}
function subAgent(id = 'child-1') {
  return { session: { header: { id, isSeeded: false, parentSession: 'root-1', origin: 'subagent', delegationDepth: 1 } } }
}

function fire(ctx, agent) {
  const fns = ctx.listeners.get('agent/turn-stopping') ?? []
  assert.ok(fns.length > 0, 'plugin registered no agent/turn-stopping listener')
  for (const fn of fns) fn({ agent, turn: 1, signal: new AbortController().signal })
}

function runCommand(ctx, rawInput) {
  assert.equal(ctx.registeredCommands.length, 1, 'expected exactly one registered command')
  const def = ctx.registeredCommands[0]
  const invocation = {
    commandId: 'test-cmd-id', agent: rootAgent(), rawInput,
    attachments: [], signal: new AbortController().signal,
  }
  return def.handler(invocation)
}

const results = []
function check(name, fn) {
  try { fn(); results.push(['PASS', name, '']) }
  catch (e) { results.push(['FAIL', name, e.message]) }
}

// 1. Root-agent turn → one ring (counted via /bell status).
check('root turn rings once', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true })
  fire(ctx, rootAgent())
  const out = runCommand(ctx, 'status')
  assert.equal(out.kind, 'success')
  assert.match(out.text, /响铃 1 次/)
})

// 2. Subagent turn → silent by default.
check('subagent turn is silent by default', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true })
  fire(ctx, subAgent())
  assert.match(runCommand(ctx, 'status').text, /响铃 0 次/)
})

// 3. includeSubagents → subagent rings too.
check('includeSubagents lets subagents ring', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true, includeSubagents: true })
  fire(ctx, subAgent())
  assert.match(runCommand(ctx, 'status').text, /响铃 1 次/)
})

// 4. Cooldown collapses rapid double-fires into one ring.
check('cooldown suppresses the second ring', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true, cooldownMs: 60_000 })
  fire(ctx, rootAgent('root-a'))
  fire(ctx, rootAgent('root-b'))
  const text = runCommand(ctx, 'status').text
  assert.match(text, /响铃 1 次/)
  assert.match(text, /冷却抑制 1 次/)
})

// 5. enabled=false → silent.
check('enabled:false is silent', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true, enabled: false })
  fire(ctx, rootAgent())
  assert.match(runCommand(ctx, 'status').text, /响铃 0 次/)
})

// 6. /bell on|off toggles at runtime.
check('on/off toggles runtime state', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true })
  assert.equal(runCommand(ctx, 'off').kind, 'success')
  fire(ctx, rootAgent())
  assert.match(runCommand(ctx, 'status').text, /已关闭/)
  assert.match(runCommand(ctx, 'status').text, /响铃 0 次/)
  runCommand(ctx, 'on')
  fire(ctx, rootAgent())
  assert.match(runCommand(ctx, 'status').text, /响铃 1 次/)
})

// 7. /bell test plays (dry-run → no sound) and counts.
check('test command works under dryRun', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true })
  const out = runCommand(ctx, 'test')
  assert.equal(out.kind, 'success')
  assert.match(out.text, /dry-run/)
})

// 8. Unknown argument → error result with usage.
check('unknown arg returns usage error', () => {
  const ctx = makeCtx()
  apply(ctx, {})
  const out = runCommand(ctx, 'bogus')
  assert.equal(out.kind, 'error')
  assert.match(out.text, /用法/)
})

// 9. Invalid commandName falls back to "bell" with a warning.
check('invalid commandName falls back to bell', () => {
  const ctx = makeCtx()
  apply(ctx, { commandName: 'Bell!!' })
  assert.equal(ctx.registeredCommands[0].name, 'bell')
  assert.ok(ctx.warnings.some((w) => w.includes('commandName')), 'expected a warning')
})

// 10. A throwing listener path never escapes (defensive): simulate a
// malformed agent payload (missing session) — must not throw.
check('malformed agent payload is tolerated', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true })
  fire(ctx, {}) // no .session at all
  assert.match(runCommand(ctx, 'status').text, /响铃 0 次/)
})

// --- regression tests for the v0.2.0 bug fixes -----------------------------

// 11. Bug A: nullish payload must not throw. The old listener destructured
// { agent } in its parameter list — OUTSIDE any try — and cordis dispatches
// listeners in a bare Reflect.apply loop (cordis src/events.ts), so a TypeError
// there would surface into the agent loop.
check('nullish turn-stopping payload does not throw', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true })
  const fns = ctx.listeners.get('agent/turn-stopping')
  for (const bad of [undefined, null]) {
    for (const fn of fns) fn(bad) // old code threw TypeError right here
  }
  assert.match(runCommand(ctx, 'status').text, /响铃 0 次/)
})

// 12. Bug B: HMR reload. The commands service outlives the plugin; register()'s
// effect is owned by the service context, so cleanup must be wired to the
// plugin's own fiber via ctx.effect(). Dispose → command unregistered →
// re-apply registers cleanly instead of throwing "already registered".
check('plugin unload unregisters command; reload does not collide', () => {
  const registry = new Map() // survives plugin reload, like the host service
  const ctx1 = makeCtx(registry)
  apply(ctx1, { dryRun: true })
  assert.equal(registry.has('bell'), true)
  ctx1.dispose() // cordis fiber unload → effect cleanup → unregister
  assert.equal(registry.has('bell'), false, 'effect cleanup must unregister the command')
  const ctx2 = makeCtx(registry) // HMR reload with a fresh plugin context
  apply(ctx2, { dryRun: true }) // old code: threw "command already registered"
  assert.equal(registry.has('bell'), true)
})

// 13. Bug B resilience: if the name is squatted by someone else and register()
// throws, apply() must degrade to a warning — the plugin still loads and the
// bell listener still works.
check('duplicate command name degrades to warning, plugin still loads', () => {
  const registry = new Map()
  registry.set('bell', { name: 'bell' }) // squatted by another plugin
  const ctx = makeCtx(registry)
  apply(ctx, { dryRun: true }) // must not throw
  assert.ok(ctx.warnings.some((w) => w.includes('command registration failed')), 'expected a warning')
  fire(ctx, rootAgent()) // listener still functional
  assert.ok(ctx.infos.some((m) => m.includes('dry-run')), 'listener should still run')
})

// 14. Bug D: numeric-string cooldownMs ("5000", e.g. from YAML) is coerced;
// junk falls back to the default WITH a warning instead of failing silently.
check('cooldownMs numeric string is coerced', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true, cooldownMs: '5000' })
  assert.match(runCommand(ctx, 'status').text, /冷却：5000ms/)
  const ctx2 = makeCtx()
  apply(ctx2, { dryRun: true, cooldownMs: 0 })
  assert.match(runCommand(ctx2, 'status').text, /冷却：0ms/)
})

check('invalid cooldownMs falls back to default with a warning', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true, cooldownMs: 'abc' })
  assert.match(runCommand(ctx, 'status').text, /冷却：1000ms/)
  assert.ok(ctx.warnings.some((w) => w.includes('cooldownMs')), 'expected a warning')
  const ctx2 = makeCtx()
  apply(ctx2, { dryRun: true, cooldownMs: -5 })
  assert.match(runCommand(ctx2, 'status').text, /冷却：1000ms/)
})

// 15. Bug E: the Linux 'system' sound must resolve to a real freedesktop file
// (bare paplay/aplay is silent). The resolver is injectable for testing.
check('linux system sound maps to a real file', () => {
  const first = LINUX_SYSTEM_SOUND_CANDIDATES[0]
  assert.equal(findLinuxSystemSound((p) => p === first), first)
  assert.equal(findLinuxSystemSound(() => true), first)
  assert.equal(findLinuxSystemSound(() => false), null)
})

// 16. Bug F: the command handler tolerates a missing invocation object or
// rawInput (old code did `invocation.rawInput` unguarded).
check('command handler tolerates nullish invocation', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true })
  const def = ctx.registeredCommands[0]
  assert.equal(def.handler(undefined).kind, 'success') // empty arg → status report
  assert.equal(def.handler({}).kind, 'success')
})

// 17. The command cleanup is wired through ctx.effect with a label (visible in
// cordis effect diagnostics), not left dangling.
check('command cleanup is wired via ctx.effect with a label', () => {
  const ctx = makeCtx()
  apply(ctx, { dryRun: true })
  assert.equal(ctx.effects.length, 1)
  assert.match(String(ctx.effects[0].label), /task-bell/)
})

let failed = 0
for (const [status, name, message] of results) {
  console.log(`${status === 'PASS' ? '✅' : '❌'} ${name}${message ? ` — ${message}` : ''}`)
  if (status === 'FAIL') failed++
}
console.log(`\n${results.length - failed}/${results.length} checks passed`)
process.exit(failed > 0 ? 1 : 0)