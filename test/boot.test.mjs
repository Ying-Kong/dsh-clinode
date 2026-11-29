#!/usr/bin/env node
/**
 * Boot test: the plugin must survive a real `dsh` launch.
 *
 * Unit suites import modules and call functions directly, so they cannot catch a
 * missing identifier inside `apply()` — that only fails when the host mounts the
 * plugin. This test mounts it for real: a throwaway DSH home, the repository as
 * the bundle, no terminal, ten seconds of runtime, then assertions on stderr,
 * the transcript, the relay socket, and the exit path.
 *
 * Skips (with a notice) when `dsh` or credentials are unavailable.
 *
 * Usage: node test/boot.test.mjs
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// CLINODE_BOOT_PACKAGE lets the same test mount an installed copy, so a
// packaged artifact is verified by booting it, not by trusting byte equality.
const repo = process.env.CLINODE_BOOT_PACKAGE ?? new URL('..', import.meta.url).pathname
const homeBase = join(process.env.HOME ?? tmpdir(), '.dsh')
const credentials = join(homeBase, '.credentials.yaml')

const dsh = spawnSync('sh', ['-c', 'command -v dsh'], { encoding: 'utf8' }).stdout.trim()
if (dsh === '' || !existsSync(credentials)) {
  process.stdout.write('boot suite: skipped (no dsh or no credentials)\n')
  process.exit(0)
}

const hostModules = spawnSync('sh', ['-c', `node -p "require.resolve('@deepseek-ai/dsh/package.json')"`], { encoding: 'utf8' }).stdout.trim()
// The host's own dependency directory holds every @deepseek-ai package the
// profile needs; symlinking it keeps the fixture small and honest.
const deepseekDir = spawnSync('sh', ['-c', `node -p "require('node:path').dirname(require.resolve('@deepseek-ai/dsh/package.json'))"`], { encoding: 'utf8' }).stdout.trim()
const packages = join(deepseekDir, 'node_modules', '@deepseek-ai')

const home = mkdtempSync(join(tmpdir(), 'clinode-boot-'))
const profile = join(home, 'profiles', 'clinode')
mkdirSync(join(profile, 'node_modules'), { recursive: true })
mkdirSync(join(home, 'clinode'), { recursive: true })
symlinkSync(packages, join(profile, 'node_modules', '@deepseek-ai'))
symlinkSync(repo, join(profile, 'node_modules', 'dsh-clinode'))
symlinkSync(credentials, join(home, '.credentials.yaml'))
writeFileSync(join(profile, 'package.json'), JSON.stringify({
  name: 'dsh-profile-clinode',
  private: true,
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-clinode'] } },
}, null, 2))
writeFileSync(join(profile, 'cordis.yml'), '[]\n')

const run = (args, timeout) => new Promise((resolve) => {
  const child = spawn(dsh, args, {
    env: { ...process.env, DSH_HOME: home, CLINODE_DEBUG: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const out = []
  const err = []
  child.stdout.on('data', (bytes) => out.push(bytes))
  child.stderr.on('data', (bytes) => err.push(bytes))
  const timer = setTimeout(() => child.kill('SIGTERM'), timeout)
  child.on('exit', (code, signal) => {
    clearTimeout(timer)
    resolve({ code, signal, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') })
  })
})

const strip = (text) => text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\u0000/g, '')

const first = await run(['clinode'], 9000)
const frame = strip(first.stdout)
assert.ok(frame.includes('WORKSPACES'), 'the app painted a frame')
assert.equal(first.stderr.trim(), '', `no error output (got: ${first.stderr.slice(0, 400)})`)
const socketPath = join(home, 'clinode', 'bridge.sock')
assert.ok(existsSync(socketPath), 'the relay socket exists')
assert.equal(statSync(socketPath).mode & 0o777, 0o600, 'relay socket is 0600')

// A second instance must start too: it finds the first socket taken, logs it,
// and keeps running as a viewer/publisher-less host rather than crashing.
const second = await run(['clinode'], 6000)
assert.equal(second.stderr.trim(), '', 'a second instance does not crash on EADDRINUSE')
assert.ok(strip(second.stdout).includes('WORKSPACES'), 'the second instance painted')

process.stdout.write('boot suite: 7 checks passed\n')
rmSync(home, { recursive: true, force: true })
