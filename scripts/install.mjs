#!/usr/bin/env node
/**
 * dsh-task-bell — one-command installer for DSH profiles.
 *
 * Usage:
 *   node scripts/install.mjs [--profile desktop|web|all] [--install|--uninstall|--status] [--dry-run]
 *
 * --install (default, idempotent — safe to re-run):
 *   1. backs up the profile package.json once (package.json.bak)
 *   2. legacy migration: removes any `link:` dependency entry pointing at this
 *      plugin directory under a DIFFERENT name (e.g. @local/dsh-task-bell),
 *      together with its bundles entry and node_modules junction
 *   3. adds `<name>: link:<plugin dir>` to dependencies and the name to
 *      dsh.profile.bundles
 *   4. creates the node_modules junction (Windows junction — no admin needed)
 *   5. verifies: re-reads the JSON, checks the link target, imports index.js
 *
 * --uninstall reverses step 3-4 (backup kept). --status only reports.
 * Restart DSH after installing/uninstalling for changes to take effect.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ALL_PROFILES = ['desktop', 'web']

function fail(msg) { console.error(`✖ ${msg}`); process.exit(1) }
function info(msg) { console.log(msg) }

// ---- args ------------------------------------------------------------------
const argv = process.argv.slice(2)
let mode = 'install'
let dryRun = false
let profilesRoot = path.join(os.homedir(), '.dsh', 'profiles')
const profileList = []
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === '--install') mode = 'install'
  else if (a === '--uninstall') mode = 'uninstall'
  else if (a === '--status') mode = 'status'
  else if (a === '--dry-run') dryRun = true
  else if (a === '--profiles-root') {
    const v = argv[++i]
    if (!v) fail('--profiles-root needs a value')
    profilesRoot = path.resolve(v)
  } else if (a === '--profile') {
    const v = argv[++i]
    if (!v) fail('--profile needs a value: desktop | web | all')
    for (const part of v.split(',')) {
      const t = part.trim()
      if (t === 'all') profileList.push(...ALL_PROFILES)
      else if (ALL_PROFILES.includes(t)) profileList.push(t)
      else fail(`unknown profile "${t}" (choose desktop | web | all)`)
    }
  } else if (a === '--help' || a === '-h') {
    info('usage: node scripts/install.mjs [--profile desktop|web|all] [--install|--uninstall|--status] [--dry-run]')
    process.exit(0)
  } else fail(`unknown argument "${a}"`)
}
const profiles = [...new Set(profileList.length ? profileList : ALL_PROFILES)]

// ---- plugin manifest (source of truth for the package name) ------------------
let pkg
try {
  pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8'))
} catch (e) {
  fail(`cannot read plugin package.json: ${e.message}`)
}
const PKG_NAME = pkg.name
if (!PKG_NAME || PKG_NAME.startsWith('@local/')) fail('plugin package.json still carries a legacy @local name — fix it before installing')
if (!pkg.dsh?.bundle?.patch) fail('plugin package.json is missing the dsh.bundle manifest')
if (!fs.existsSync(path.join(PLUGIN_DIR, 'index.js'))) fail('plugin index.js not found next to package.json')

// ---- helpers -----------------------------------------------------------------
function sameDir(a, b) {
  try { return fs.realpathSync.native(a) === fs.realpathSync.native(b) } catch { return false }
}

/** Inspect a node_modules path: missing / real dir / link (+ its target). */
function linkInfo(linkPath) {
  let st
  try { st = fs.lstatSync(linkPath) } catch { return { exists: false } }
  if (!st.isSymbolicLink()) return { exists: true, isLink: false }
  let target = null
  try { target = fs.readlinkSync(linkPath) } catch { /* keep null */ }
  return { exists: true, isLink: true, target }
}

/** Remove a symlink/junction itself — never touches the target directory. */
function removeLink(linkPath) {
  try {
    fs.unlinkSync(linkPath)
  } catch {
    try { fs.rmdirSync(linkPath) } catch (e) {
      fail(`cannot remove link ${linkPath}: ${e.message} (close DSH and retry, or delete it manually)`)
    }
  }
}

/** Create (or re-point) the junction node_modules/<name> → PLUGIN_DIR. */
function ensureLink(profileDir, name) {
  const linkPath = path.join(profileDir, 'node_modules', ...name.split('/'))
  const existing = linkInfo(linkPath)
  if (existing.exists && existing.isLink && existing.target && sameDir(path.resolve(existing.target), PLUGIN_DIR)) {
    return { created: false, linkPath }
  }
  if (existing.exists && !existing.isLink) {
    fail(`refusing to touch a real directory at ${linkPath} — move it aside manually, then re-run`)
  }
  if (existing.exists && existing.isLink) removeLink(linkPath) // wrong target → replace
  fs.mkdirSync(path.dirname(linkPath), { recursive: true })
  try {
    fs.symlinkSync(PLUGIN_DIR, linkPath, 'junction')
  } catch {
    fs.symlinkSync(PLUGIN_DIR, linkPath, 'dir') // fallback; may need privileges
  }
  return { created: true, linkPath }
}

/** Delete a link if present; return true when something was removed. */
function dropLink(linkPath) {
  const existing = linkInfo(linkPath)
  if (existing.exists && existing.isLink) { removeLink(linkPath); return true }
  return false
}

/** Remove node_modules/<scope> when it became empty after dropping scoped links. */
function pruneEmptyScopeDir(profileDir, name) {
  const parts = name.split('/')
  if (parts.length < 2) return null
  const scopeDir = path.join(profileDir, 'node_modules', parts[0])
  try {
    if (fs.existsSync(scopeDir) && fs.readdirSync(scopeDir).length === 0) {
      fs.rmdirSync(scopeDir)
      return scopeDir
    }
  } catch { /* best effort */ }
  return null
}

// ---- profile inspection ------------------------------------------------------
function inspectProfile(profile) {
  const profileDir = path.join(profilesRoot, profile)
  const state = {
    profile, profileDir,
    exists: fs.existsSync(profileDir),
    hasPkg: false,
    depValue: null,          // dependencies[PKG_NAME]
    bundlesHasName: false,
    legacy: [],              // [{ key, target }] link: deps pointing at PLUGIN_DIR under other names
    junction: { exists: false },
    patchRefsLegacy: false,
  }
  if (!state.exists) return state

  const pkgPath = path.join(profileDir, 'package.json')
  state.hasPkg = fs.existsSync(pkgPath)
  if (state.hasPkg) {
    let pj
    try { pj = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) }
    catch (e) { fail(`profile ${profile}: package.json is not valid JSON — ${e.message}`) }
    const deps = pj.dependencies ?? {}
    state.depValue = deps[PKG_NAME] ?? null
    state.bundlesHasName = (pj.dsh?.profile?.bundles ?? []).includes(PKG_NAME)
    for (const [key, value] of Object.entries(deps)) {
      if (key === PKG_NAME) continue
      if (typeof value === 'string' && value.startsWith('link:')) {
        const target = path.resolve(value.slice('link:'.length).replace(/\//g, path.sep))
        if (sameDir(target, PLUGIN_DIR)) state.legacy.push({ key, target })
      }
    }
  }

  state.junction = linkInfo(path.join(profileDir, 'node_modules', ...PKG_NAME.split('/')))
  if (state.junction.isLink && state.junction.target) {
    state.junction.ok = sameDir(path.resolve(state.junction.target), PLUGIN_DIR)
  }

  const patchPath = path.join(profileDir, 'cordis.patch.yml')
  if (fs.existsSync(patchPath)) {
    const text = fs.readFileSync(patchPath, 'utf8')
    state.patchRefsLegacy = state.legacy.some(({ key }) => text.includes(key))
  }
  return state
}

// ---- status ------------------------------------------------------------------
function printStatus(s) {
  info(`── profile "${s.profile}" (${s.profileDir})`)
  if (!s.exists) { info('   ✖ profile directory does not exist'); return }
  if (!s.hasPkg) { info('   ✖ package.json missing — profile not initialized?'); return }
  const depOk = typeof s.depValue === 'string' && s.depValue.startsWith('link:') && sameDir(path.resolve(s.depValue.slice(5).replace(/\//g, path.sep)), PLUGIN_DIR)
  info(`   dependency ${PKG_NAME}: ${depOk ? `✅ ${s.depValue}` : s.depValue ? `⚠ ${s.depValue} (unexpected value)` : '✖ absent'}`)
  info(`   bundles entry:     ${s.bundlesHasName ? '✅ present' : '✖ missing'}`)
  const j = s.junction
  if (!j.exists) info('   junction:          ✖ missing')
  else if (!j.isLink) info('   junction:          ⚠ real directory at node_modules path (not a link)')
  else info(`   junction:          ${j.ok ? `✅ → ${j.target}` : `⚠ points elsewhere → ${j.target}`}`)
  for (const { key } of s.legacy) info(`   legacy entry:      ⚠ "${key}" still links to this plugin`)
  if (s.patchRefsLegacy) info('   cordis.patch.yml:  ⚠ references a legacy name — see notes below')
  const healthy = depOk && s.bundlesHasName && j.isLink && j.ok && s.legacy.length === 0
  info(`   verdict:           ${healthy ? '✅ healthy' : '⚠ needs attention (run --install)'}`)
}

// ---- install -----------------------------------------------------------------
async function installProfile(s) {
  if (!s.exists) return fail(`profile "${s.profile}" not found under ${profilesRoot}`)
  if (!s.hasPkg) return fail(`profile "${s.profile}" has no package.json — initialize the profile first`)
  const pkgPath = path.join(s.profileDir, 'package.json')

  if (dryRun) {
    info(`── profile "${s.profile}" [dry-run]`)
    for (const { key } of s.legacy) info(`   would remove legacy dependency + bundles entry + junction: ${key}`)
    if (!s.depValue || !s.bundlesHasName) info(`   would add dependency "${PKG_NAME}: link:${PLUGIN_DIR.replace(/\\/g, '/')}" and bundles entry`)
    info(`   would ensure junction node_modules\\${PKG_NAME} → ${PLUGIN_DIR}`)
    return
  }

  // backup once (first run captures the true original)
  const bakPath = `${pkgPath}.bak`
  if (!fs.existsSync(bakPath)) fs.copyFileSync(pkgPath, bakPath)

  const raw = fs.readFileSync(pkgPath, 'utf8')
  const pj = JSON.parse(raw)
  pj.dependencies ??= {}
  pj.dsh ??= {}
  pj.dsh.profile ??= {}
  pj.dsh.profile.bundles ??= []

  // 1. legacy migration: drop old-name entries pointing at this plugin dir
  for (const { key } of s.legacy) {
    delete pj.dependencies[key]
    pj.dsh.profile.bundles = pj.dsh.profile.bundles.filter((b) => b !== key)
    if (dropLink(path.join(s.profileDir, 'node_modules', ...key.split('/')))) {
      info(`   removed legacy junction node_modules\\${key}`)
    }
    const pruned = pruneEmptyScopeDir(s.profileDir, key)
    if (pruned) info(`   removed empty scope dir ${pruned}`)
    info(`   migrated legacy entry "${key}" → "${PKG_NAME}"`)
  }

  // 2. dependency + bundles entry for the current name
  const linkValue = `link:${PLUGIN_DIR.replace(/\\/g, '/')}`
  pj.dependencies[PKG_NAME] = linkValue
  if (!pj.dsh.profile.bundles.includes(PKG_NAME)) pj.dsh.profile.bundles.push(PKG_NAME)

  fs.writeFileSync(pkgPath, JSON.stringify(pj, null, 2) + '\n')

  // 3. junction
  const { created, linkPath } = ensureLink(s.profileDir, PKG_NAME)
  info(`   junction ${created ? 'created' : 'already correct'}: ${linkPath}`)

  // 4. verify
  const recheck = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  if (recheck.dependencies[PKG_NAME] !== linkValue) fail('verification failed: dependency value mismatch after write')
  if (!recheck.dsh.profile.bundles.includes(PKG_NAME)) fail('verification failed: bundles entry missing after write')
  const jl = linkInfo(linkPath)
  if (!jl.isLink || !sameDir(path.resolve(jl.target ?? ''), PLUGIN_DIR)) fail(`verification failed: junction ${linkPath} does not point at the plugin dir`)
  try {
    await import(pathToFileURL(path.join(PLUGIN_DIR, 'index.js')).href)
  } catch (e) {
    fail(`verification failed: index.js did not import — ${e.message}`)
  }
  info(`   ✅ profile "${s.profile}" installed (${PKG_NAME} → ${PLUGIN_DIR})`)
  if (s.patchRefsLegacy) {
    info(`   ⚠ note: ${path.join(s.profileDir, 'cordis.patch.yml')} still references a legacy name;`)
    info(`     update any "name:" field there to "${PKG_NAME}" (id-based config overrides are unaffected).`)
  }
}

// ---- uninstall -----------------------------------------------------------------
function uninstallProfile(s) {
  if (!s.exists) { info(`── profile "${s.profile}": directory does not exist, nothing to do`); return }
  if (!s.hasPkg) { info(`── profile "${s.profile}": no package.json, nothing to do`); return }
  const pkgPath = path.join(s.profileDir, 'package.json')

  if (dryRun) {
    info(`── profile "${s.profile}" [dry-run]`)
    if (s.depValue) info(`   would remove dependency "${PKG_NAME}"`)
    if (s.bundlesHasName) info(`   would remove bundles entry "${PKG_NAME}"`)
    if (s.junction.exists && s.junction.isLink) info(`   would remove junction node_modules\\${PKG_NAME}`)
    for (const { key } of s.legacy) info(`   would remove legacy dependency + bundles entry + junction: ${key}`)
    return
  }

  const bakPath = `${pkgPath}.bak`
  if (!fs.existsSync(bakPath)) fs.copyFileSync(pkgPath, bakPath)

  const pj = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  pj.dependencies ??= {}
  let removed = false
  if (pj.dependencies[PKG_NAME]) { delete pj.dependencies[PKG_NAME]; removed = true }
  const before = (pj.dsh?.profile?.bundles ?? []).length
  if (pj.dsh?.profile?.bundles) {
    pj.dsh.profile.bundles = pj.dsh.profile.bundles.filter((b) => b !== PKG_NAME && !s.legacy.some(({ key }) => key === b))
    if (pj.dsh.profile.bundles.length !== before) removed = true
  }
  for (const { key } of s.legacy) {
    delete pj.dependencies[key]
    if (dropLink(path.join(s.profileDir, 'node_modules', ...key.split('/')))) info(`   removed legacy junction node_modules\\${key}`)
    const pruned = pruneEmptyScopeDir(s.profileDir, key)
    if (pruned) info(`   removed empty scope dir ${pruned}`)
    removed = true
  }
  fs.writeFileSync(pkgPath, JSON.stringify(pj, null, 2) + '\n')

  if (dropLink(path.join(s.profileDir, 'node_modules', ...PKG_NAME.split('/')))) info(`   removed junction node_modules\\${PKG_NAME}`)
  const prunedMain = pruneEmptyScopeDir(s.profileDir, PKG_NAME)
  if (prunedMain) info(`   removed empty scope dir ${prunedMain}`)

  info(removed ? `   ✅ profile "${s.profile}" uninstalled (${PKG_NAME}); backup kept at package.json.bak` : `   profile "${s.profile}": nothing to remove`)
}

// ---- main ----------------------------------------------------------------------
info(`plugin: ${PKG_NAME}@${pkg.version} → ${PLUGIN_DIR}`)
info(`mode: ${mode}${dryRun ? ' (dry-run)' : ''} · profiles: ${profiles.join(', ')}`)
for (const profile of profiles) {
  const s = inspectProfile(profile)
  if (mode === 'status') printStatus(s)
  else if (mode === 'install') await installProfile(s)
  else uninstallProfile(s)
}
if (mode !== 'status') info('\nRestart DSH for changes to take effect.')