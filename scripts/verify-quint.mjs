// Runs Quint typechecking, unit tests, fixed-protocol simulation, and
// counterexample detection against the as-implemented Warehouse protocol model.
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import process from "node:process"

const require = createRequire(import.meta.url)

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Resolve the local `@informalsystems/quint` CLI entrypoint via Node module resolution.
 *
 * @returns {string}
 */
const resolveQuintCli = () => {
  const pkgPath = require.resolve("@informalsystems/quint/package.json")
  /** @type {unknown} */
  const raw = JSON.parse(readFileSync(pkgPath, "utf8"))
  const bin = isRecord(raw) ? raw["bin"] : undefined
  const binRel = isRecord(bin) && typeof bin["quint"] === "string" ? bin["quint"] : undefined
  if (binRel === undefined) {
    throw new Error(`Could not resolve bin.quint from ${pkgPath}`)
  }
  return path.resolve(path.dirname(pkgPath), binRel)
}

const QUINT_CLI = resolveQuintCli()
const SPEC_PATH = path.resolve("specs/quint/warehouse_protocol.qnt")

/**
 * @param {string} label
 * @param {ReadonlyArray<string>} args
 * @param {{ readonly expectFailure?: boolean }} [options]
 */
const runQuint = (label, args, options = {}) => {
  const expectFailure = options.expectFailure === true
  const startMs = Date.now()
  const result = spawnSync(process.execPath, [QUINT_CLI, ...args], {
    encoding: "utf8",
    stdio: "pipe"
  })
  const elapsedMs = Date.now() - startMs

  if (result.error !== undefined) {
    throw new Error(`[verify:quint] ${label} failed to spawn: ${result.error.message}`)
  }

  const exitCode = result.status ?? 1
  if (!expectFailure && exitCode !== 0) {
    process.stderr.write(result.stdout)
    process.stderr.write(result.stderr)
    throw new Error(`[verify:quint] ${label} failed with exit code ${String(exitCode)}`)
  }
  if (expectFailure && exitCode === 0) {
    process.stderr.write(result.stdout)
    throw new Error(`[verify:quint] ${label} unexpectedly passed (expected invariant violation)`)
  }

  const statusTag = expectFailure ? `detected violation (exit ${String(exitCode)})` : "ok"
  process.stdout.write(`[verify:quint] ${label}: ${statusTag} (${String(elapsedMs)}ms)\n`)
}

runQuint("typecheck", ["typecheck", SPEC_PATH])

runQuint("test (warehouse_fixed)", [
  "test",
  "--backend=typescript",
  "--main=warehouse_fixed",
  "--seed=0x1",
  "--verbosity=1",
  SPEC_PATH
])

runQuint("test (warehouse_as_implemented)", [
  "test",
  "--backend=typescript",
  "--main=warehouse_as_implemented",
  "--seed=0x1",
  "--verbosity=1",
  SPEC_PATH
])

runQuint("simulate warehouse_fixed (2000 samples x 25 steps)", [
  "run",
  "--backend=typescript",
  "--main=warehouse_fixed",
  "--invariant=allInvariants",
  "--max-samples=2000",
  "--max-steps=25",
  "--seed=0x1",
  "--verbosity=1",
  SPEC_PATH
])

runQuint(
  "falsify warehouse_as_implemented (cartStatusConsistency)",
  [
    "run",
    "--backend=typescript",
    "--main=warehouse_as_implemented",
    "--invariant=cartStatusConsistency",
    "--max-samples=200",
    "--max-steps=20",
    "--seed=0x1",
    "--verbosity=1",
    SPEC_PATH
  ],
  { expectFailure: true }
)

runQuint(
  "falsify warehouse_as_implemented (noDispatchOfBlockedCart)",
  [
    "run",
    "--backend=typescript",
    "--main=warehouse_as_implemented",
    "--invariant=noDispatchOfBlockedCart",
    "--max-samples=200",
    "--max-steps=20",
    "--seed=0x1",
    "--verbosity=1",
    SPEC_PATH
  ],
  { expectFailure: true }
)
