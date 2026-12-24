/**
 * dsh-task-bell — rings a bell when the main conversation finishes a task.
 *
 * How it works (the learning summary):
 * 1. Trigger: the cordis event `agent/turn-stopping` (dispatch mode: serial —
 *    awaited before the turn boundary commits). It fires exactly when the
 *    model owes no more response: no live tool calls, no pending steering.
 *    For a normal chat turn that is "the assistant finished replying and is
 *    waiting for you" — i.e. task complete.
 * 2. Main-conversation filter: subagent sessions carry `parentSession` and
 *    `origin: 'subagent'` in their session header (written by
 *    @deepseek-ai/dsh-subagent's childSessionMeta()). Root sessions carry
 *    neither, so `header.parentSession === undefined && origin !== 'subagent'`
 *    selects exactly the conversations the user opened in the UI.
 * 3. Sound: fire-and-forget OS playback (see lib/sound.js). The listener
 *    stays synchronous and fast because `agent/turn-stopping` is awaited.
 * 4. Cooldown: concurrent sessions finishing at the same instant collapse
 *    into one ring (configurable `cooldownMs`).
 * 5. Control surface: a `/bell` slash command (test / on / off / status)
 *    registered through the `commands` service.
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { playBell, resolveSoundTarget } from './lib/sound.js'

/** Cordis plugin identity (matches the `id:` in cordis.patch.yml). */
export const name = 'task-bell'
/** Service dependencies: 'commands' provides ctx.commands for /bell. */
export const inject = ['commands']

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_BELL_WAV = join(HERE, 'assets', 'bell.wav')
const COMMAND_NAME_RE = /^[a-z][a-z0-9_-]*$/

const DEFAULTS = Object.freeze({
  enabled: true,
  sound: 'default',
  cooldownMs: 1000,
  includeSubagents: false,
  commandName: 'bell',
  dryRun: false,
})

/**
 * Coerce a config value to a finite non-negative integer.
 * YAML/JSON configs may carry numbers as strings ("5000"); accept those too.
 * Returns undefined for anything unusable (NaN, Infinity, negative, junk)
 * so the caller can fall back to the default and warn.
 * @param {unknown} value raw config value
 * @returns {number | undefined}
 */
function coerceNonNegativeInt(value) {
  if (value === null || value === undefined) return undefined
  const n = typeof value === 'string' ? Number(value.trim()) : value
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return undefined
  return Math.floor(n)
}

/**
 * Validate and normalize user config, falling back to defaults per key.
 * @param {object} [config] raw config from the patch layer
 * @param {(msg: string) => void} [onWarn] warning sink for invalid values
 */
function normalizeSettings(config = {}, onWarn) {
  const rawCooldown = config.cooldownMs
  let cooldownMs = coerceNonNegativeInt(rawCooldown)
  if (cooldownMs === undefined && rawCooldown !== undefined && rawCooldown !== null) {
    onWarn?.(`task-bell: invalid cooldownMs ${JSON.stringify(rawCooldown)}, using default ${DEFAULTS.cooldownMs}ms`)
    cooldownMs = DEFAULTS.cooldownMs
  }
  return {
    enabled: config.enabled !== false,
    sound: typeof config.sound === 'string' && config.sound.length > 0 ? config.sound : DEFAULTS.sound,
    cooldownMs: cooldownMs ?? DEFAULTS.cooldownMs,
    includeSubagents: config.includeSubagents === true,
    commandName: typeof config.commandName === 'string' && config.commandName.length > 0
      ? config.commandName.toLowerCase()
      : DEFAULTS.commandName,
    dryRun: config.dryRun === true,
  }
}

/**
 * A "main conversation" agent: its session has no parent and is not a
 * subagent-origin session. Anything else (subagent trees, internal runs)
 * is filtered out unless the user opts in via includeSubagents.
 */
function isMainConversation(agent) {
  const header = agent?.session?.header
  if (header === undefined || header === null) return false
  return header.parentSession === undefined && header.origin !== 'subagent'
}

/** Human-readable description of the configured sound source. */
function describeSound(settings) {
  if (settings.sound === 'system') return 'system（系统提示音）'
  const target = resolveSoundTarget(settings, DEFAULT_BELL_WAV)
  const exists = existsSync(target.path)
  return `${target.path}${exists ? '' : '（⚠ 文件不存在）'}`
}

/**
 * Plugin entry point. Called by the DSH loader with the scoped context and
 * the resolved config from the patch layer.
 * @param {any} ctx cordis context (events, commands service, logger)
 * @param {object} [config] plugin config from cordis.patch.yml
 */
export function apply(ctx, config) {
  const settings = normalizeSettings(config, (msg) => ctx.logger?.warn?.(msg))
  if (!COMMAND_NAME_RE.test(settings.commandName)) {
    ctx.logger?.warn?.(`task-bell: invalid commandName "${settings.commandName}", falling back to "bell"`)
    settings.commandName = 'bell'
  }
  const state = { lastRingAt: 0, rings: 0, suppressed: 0 }

  // --- the bell itself -----------------------------------------------------
  // cordis emit() dispatches listeners in a bare Reflect.apply loop with no
  // per-listener try/catch (cordis src/events.ts), so EVERYTHING — including
  // reading the payload — must happen inside the try below. Destructuring in
  // the parameter list would throw a TypeError outside it on a nullish payload.
  ctx.on('agent/turn-stopping', (payload) => {
    try {
      const agent = payload?.agent
      if (!settings.enabled) return
      if (!isMainConversation(agent) && !settings.includeSubagents) return
      const now = Date.now()
      if (now - state.lastRingAt < settings.cooldownMs) {
        state.suppressed++
        return
      }
      state.lastRingAt = now
      state.rings++
      if (settings.dryRun) {
        ctx.logger?.info?.('task-bell: dry-run — turn finished, sound skipped')
        return
      }
      playBell(settings, DEFAULT_BELL_WAV, ctx.logger)
    } catch (error) {
      // A notification plugin must never break the agent loop.
      ctx.logger?.warn?.(`task-bell: listener failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })

  // --- /bell control surface ----------------------------------------------
  // commands.register() returns a disposer, but its effect is owned by the
  // commands service's own context (host level), NOT this plugin's fiber —
  // cordis will not auto-clean it on unload/HMR reload. Wire the disposer to
  // our own lifecycle via ctx.effect(): on fiber dispose the cleanup runs,
  // unregistering the command so a reload can register again without hitting
  // the "command already registered" error (@deepseek-ai/dsh-scope NamedEntries).
  try {
    const disposeCommand = ctx.commands.register({
      name: settings.commandName,
      description: '任务完成铃声：test 试听 · on/off 开关 · status 状态',
      handler: (invocation) => handleCommand(invocation, settings, state),
    })
    if (typeof disposeCommand === 'function' && typeof ctx.effect === 'function') {
      ctx.effect(() => () => disposeCommand(), 'task-bell: /bell command')
    }
  } catch (error) {
    // E.g. duplicate registration after an unclean unload — degrade to
    // "no command" instead of failing the whole plugin load.
    ctx.logger?.warn?.(`task-bell: command registration failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  ctx.logger?.info?.(
    `task-bell: ready (sound=${describeSound(settings)}, cooldown=${settings.cooldownMs}ms, `
    + `subagents=${settings.includeSubagents ? 'ring' : 'silent'}, dryRun=${settings.dryRun})`,
  )
}

/**
 * Handle `/bell <arg>`: empty/status → configuration report, test → play now,
 * on/off → runtime toggle (not persisted), anything else → usage error.
 */
function handleCommand(invocation, settings, state) {
  const arg = String(invocation?.rawInput ?? '').trim().toLowerCase()
  switch (arg) {
    case '':
    case 'status':
      return {
        kind: 'success',
        text: [
          '🔔 task-bell 状态',
          `- 开关：${settings.enabled ? '启用' : '已关闭（仅运行时，重启后恢复）'}`,
          `- 铃声：${describeSound(settings)}`,
          `- 冷却：${settings.cooldownMs}ms · 子代理：${settings.includeSubagents ? '也响' : '静音'}`,
          `- 本次启动：响铃 ${state.rings} 次 · 冷却抑制 ${state.suppressed} 次`,
        ].join('\n'),
      }
    case 'test': {
      // Note: `test` intentionally bypasses the cooldown — it is an explicit
      // user action, not a turn-finished notification.
      if (settings.dryRun) return { kind: 'success', text: '🔔 dry-run 模式：跳过实际发声。' }
      playBell(settings, DEFAULT_BELL_WAV, null)
      state.rings++
      return { kind: 'success', text: '🔔 已播放试铃声（没听到？运行 /bell status 查看铃声来源，或检查系统音量）。' }
    }
    case 'on':
      settings.enabled = true
      return { kind: 'success', text: '🔔 已启用（重启后恢复配置文件中的值）。' }
    case 'off':
      settings.enabled = false
      return { kind: 'success', text: '🔔 已关闭（重启后恢复配置文件中的值）。' }
    default:
      return { kind: 'error', text: '用法：/bell [test|on|off|status]' }
  }
}