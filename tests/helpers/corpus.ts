/**
 * Self-generating oracle corpora.
 *
 * Every corpus lives under the gitignored `.corpus/` directory at the
 * repo root — nothing is ever expected to pre-exist in /tmp or
 * anywhere else. A cold clone generates what it needs on the first
 * test run and hits the cache afterwards.
 *
 * When a corpus cannot be generated (a missing reference tool, a
 * failed oracle build) the suite FAILS loudly with the cause named —
 * silent skips are how oracle gates quietly stop running.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** The absolute path of a corpus directory under `.corpus/`. */
export function corpusPath(name: string): string {
  return join(repoRoot, '.corpus', name)
}

/**
 * Run a committed generator script (python3 for `.py`, bash for
 * `.sh`). The scripts default their output to the same `.corpus/`
 * location, so no arguments are needed.
 */
export function runScript(name: string, args: string[] = []): void {
  const path = join(repoRoot, 'scripts', name)
  const cmd = name.endsWith('.py') ? 'python3' : 'bash'
  execFileSync(cmd, [path, ...args], { stdio: 'inherit', maxBuffer: 1 << 28 })
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Ensure a corpus exists, generating it exactly once even when
 * several spec files reach for it in parallel workers: a mkdir-based
 * lock arbitrates the winner (which generates and drops the `.ready`
 * marker), everyone else waits for the marker. Generation failures
 * propagate — the lock is cleaned up and the next waiter retries, so
 * a missing tool fails every worker with the same loud error.
 */
export function ensureCorpus(name: string, generate: () => void): string {
  const dir = corpusPath(name)
  const ready = join(dir, '.ready')
  if (existsSync(ready)) return dir

  const lock = join(repoRoot, '.corpus', `.${name}.lock`)
  mkdirSync(dirname(lock), { recursive: true })
  let locked = false
  try {
    mkdirSync(lock)
    locked = true
  } catch {
    locked = false // another worker is generating
  }

  if (locked) {
    try {
      generate()
      if (!existsSync(dir)) {
        throw new Error(`the generator wrote nothing into ${dir}`)
      }
      writeFileSync(ready, new Date().toISOString())
    } catch (err) {
      throw new Error(`generating the '${name}' corpus failed: ${(err as Error).message}`)
    } finally {
      rmSync(lock, { recursive: true, force: true })
    }
    return dir
  }

  // A waiter: the winner may take minutes on a cold machine (the
  // opus corpus builds its instrumented oracle first). If the lock
  // vanished without a marker the winner failed — take over and
  // retry ourselves (which re-raises the failure loudly).
  const deadline = Date.now() + 30 * 60_000
  while (!existsSync(ready)) {
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for the '${name}' corpus — another worker was generating it; ` +
          'a stale lock from a killed run is possible (rm -rf .corpus resets)',
      )
    }
    if (!existsSync(lock)) return ensureCorpus(name, generate)
    sleep(250)
  }
  return dir
}
