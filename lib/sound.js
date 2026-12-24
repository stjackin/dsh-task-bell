/**
 * Fire-and-forget bell playback for dsh-task-bell.
 *
 * Design notes (the "why"):
 * - Node has no built-in audio output, so we delegate to the OS:
 *   - Windows: `powershell.exe` + `System.Media.SoundPlayer.PlaySync()`.
 *     PlaySync() blocks the helper process until the WAV finishes, which
 *     avoids the classic race where the spawned process exits before the
 *     sound plays. `-WindowStyle Hidden` + `windowsHide: true` keeps it
 *     invisible; `stdio: 'ignore'` + `unref()` keeps the host unblocked.
 *   - macOS: `afplay` (built in).
 *   - Linux: `paplay` (PulseAudio/PipeWire), falling back to `aplay` (ALSA).
 * - Every failure path degrades to a `logger.warn` instead of throwing:
 *   a notification plugin must never break the agent loop that fired it.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

/**
 * Resolve the configured `sound` setting to a concrete playback target.
 * - 'default' / undefined → the bundled assets/bell.wav (defaultWav)
 * - 'system'              → the OS notification sound (no file needed)
 * - anything else         → treated as a WAV path (absolute, or resolved
 *                           against process.cwd())
 * @returns {{ kind: 'file', path: string } | { kind: 'system' }}
 */
export function resolveSoundTarget(settings, defaultWav) {
  const choice = settings?.sound
  if (choice === 'system') return { kind: 'system' }
  if (choice === undefined || choice === 'default' || choice === '') {
    return { kind: 'file', path: defaultWav }
  }
  return { kind: 'file', path: isAbsolute(choice) ? choice : resolve(choice) }
}

/**
 * Play the bell without blocking the caller. Errors are reported through
 * `logger.warn` (optional) and never thrown.
 * @param {object} settings normalized plugin settings (uses .sound)
 * @param {string} defaultWav path of the bundled fallback WAV
 * @param {{ warn?: (msg: string) => void, info?: (msg: string) => void }} [logger]
 */
export function playBell(settings, defaultWav, logger) {
  const target = resolveSoundTarget(settings, defaultWav)
  try {
    switch (process.platform) {
      case 'win32':
        return playWindows(target, logger)
      case 'darwin':
        return playUnix(target, ['afplay'], darwinSystemSound(), logger)
      default:
        return playLinux(target, logger)
    }
  } catch (error) {
    logger?.warn?.(`task-bell: playback error: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function darwinSystemSound() {
  return '/System/Library/Sounds/Glass.aiff'
}

/**
 * Windows: one short-lived PowerShell process per ring.
 * Custom WAV → SoundPlayer.PlaySync(); 'system' → SystemSounds.Exclamation.
 * If a custom WAV is missing on disk we degrade to the system sound with a
 * warning rather than failing silently.
 */
function playWindows(target, logger) {
  let active = target
  if (active.kind === 'file' && !existsSync(active.path)) {
    logger?.warn?.(`task-bell: sound file not found: ${active.path} — falling back to system sound`)
    active = { kind: 'system' }
  }
  const script = active.kind === 'file'
    ? `(New-Object System.Media.SoundPlayer '${active.path.replaceAll("'", "''")}').PlaySync()`
    // SystemSound has no PlaySync (only SoundPlayer does); Play() is async,
    // so keep the helper alive briefly to avoid cutting the sound off.
    : '[System.Media.SystemSounds]::Exclamation.Play(); Start-Sleep -Milliseconds 800'
  const powershell = systemRooted('System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script], {
    stdio: 'ignore',
    windowsHide: true,
  })
  child.on('error', (error) => {
    logger?.warn?.(`task-bell: playback failed: ${error.message}`)
  })
  child.unref()
}

/** macOS/Linux: spawn the given player binaries; 'system' maps to a stock sound. */
function playUnix(target, players, systemSoundPath, logger) {
  const args = target.kind === 'file' ? [target.path] : [systemSoundPath]
  trySpawnChain(players, args, 0, logger)
}

/**
 * Candidate paths for the Linux "system" sound (freedesktop sound theme).
 * paplay/aplay require an actual file argument — invoking them bare produces
 * silence, so 'system' must resolve to a real file first.
 */
export const LINUX_SYSTEM_SOUND_CANDIDATES = [
  '/usr/share/sounds/freedesktop/stereo/bell.oga',
  '/usr/share/sounds/freedesktop/stereo/complete.oga',
]

/** First existing candidate path, or null when no system sound is installed. */
export function findLinuxSystemSound(exists = existsSync) {
  return LINUX_SYSTEM_SOUND_CANDIDATES.find((p) => exists(p)) ?? null
}

/** Linux: paplay (Pulse/PipeWire) with an aplay (ALSA) fallback. */
function playLinux(target, logger) {
  if (target.kind === 'file') {
    if (!existsSync(target.path)) {
      logger?.warn?.(`task-bell: sound file not found: ${target.path} — skipping playback`)
      return
    }
    trySpawnChain(['paplay', 'aplay'], [target.path], 0, logger)
    return
  }
  // 'system': resolve a real freedesktop sound file; bare paplay/aplay is silent.
  const systemSound = findLinuxSystemSound()
  if (!systemSound) {
    logger?.warn?.('task-bell: no freedesktop system sound found (tried: '
      + LINUX_SYSTEM_SOUND_CANDIDATES.join(', ') + ') — skipping playback')
    return
  }
  trySpawnChain(['paplay', 'aplay'], [systemSound], 0, logger)
}

/**
 * Try each player in order until one spawns successfully (spawn errors are
 * asynchronous, so we also handle the 'error' event by falling through).
 */
function trySpawnChain(players, args, index, logger) {
  if (index >= players.length) {
    logger?.warn?.('task-bell: no audio player found on this system (tried: ' + players.join(', ') + ')')
    return
  }
  const child = spawn(players[index], args, { stdio: 'ignore' })
  child.on('error', () => {
    child.unref?.()
    trySpawnChain(players, args, index + 1, logger)
  })
  child.unref()
}

/** Build an absolute path under %SystemRoot% (C:\Windows by default). */
function systemRooted(...parts) {
  const root = process.env.SystemRoot ?? 'C:\\Windows'
  return `${root}\\${parts.join('\\')}`
}
