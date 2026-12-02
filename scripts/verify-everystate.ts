import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { Schema } from "effect"
import * as JsonString from "../src/lib/jsonString.ts"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const TLA_DIR = join(ROOT, "verification/tla")
const EVERYSTATE_BIN = resolve(ROOT, "node_modules/.bin/everystate")

const CheckResultJsonSchema = JsonString.jsonString(
  Schema.Struct({
    status: Schema.String,
    name: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
    generated: Schema.Finite,
    distinct: Schema.Finite,
    queue: Schema.Finite,
    depth: Schema.Finite
  })
)

const ConformResultJsonSchema = JsonString.jsonString(
  Schema.Struct({
    status: Schema.String,
    name: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
    line: Schema.optionalKey(Schema.Finite),
    observations: Schema.Finite,
    ignored: Schema.Finite,
    matched: Schema.Finite,
    candidates: Schema.Finite
  })
)

const decodeCheckJson = Schema.decodeUnknownSync(CheckResultJsonSchema)
const decodeConformJson = Schema.decodeUnknownSync(ConformResultJsonSchema)

const lastLine = (text: string): string => {
  const lines = text
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const last = lines[lines.length - 1]
  if (last === undefined) {
    throw new Error("Expected JSON output from everystate, received empty stdout")
  }
  return last
}

interface ExecOutcome {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
}

const runEverystate = (args: ReadonlyArray<string>, cwd: string = TLA_DIR): ExecOutcome => {
  const start = performance.now()
  const res = spawnSync(EVERYSTATE_BIN, args, { cwd, encoding: "utf8" })
  const durationMs = performance.now() - start
  if (res.error !== undefined) {
    throw res.error
  }
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    durationMs
  }
}

const assertExit = (label: string, res: ExecOutcome, expected: number): void => {
  if (res.status !== expected) {
    throw new Error(
      `${label}: expected exit ${String(expected)}, got ${String(res.status)}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
    )
  }
}

const summaryRows: Array<{
  readonly name: string
  readonly verdict: string
  readonly details: string
  readonly ms: string
}> = []

// 1. Model-check WarehouseWorkflow.tla (Fixed)
{
  const res = runEverystate(["-workers", "auto", "-lncheck", "final", "-json", "WarehouseWorkflow.tla"])
  assertExit("WarehouseWorkflow", res, 0)
  const parsed = decodeCheckJson(lastLine(res.stdout))
  if (parsed.status !== "ok" || parsed.generated !== 135_533 || parsed.distinct !== 31_045 || parsed.depth !== 23) {
    throw new Error(`WarehouseWorkflow unexpected result: ${JSON.stringify(parsed)}`)
  }
  summaryRows.push({
    name: "WarehouseWorkflow.cfg",
    verdict: "PASSED (exit 0)",
    details: `generated=${String(parsed.generated)}, distinct=${String(parsed.distinct)}, depth=${String(parsed.depth)}`,
    ms: `${res.durationMs.toFixed(1)}ms`
  })
}

// 2. Model-check SsrHydrationQuery.tla
{
  const res = runEverystate(["-workers", "auto", "-lncheck", "final", "-json", "SsrHydrationQuery.tla"])
  assertExit("SsrHydrationQuery", res, 0)
  const parsed = decodeCheckJson(lastLine(res.stdout))
  if (parsed.status !== "ok" || parsed.generated !== 1240 || parsed.distinct !== 654 || parsed.depth !== 10) {
    throw new Error(`SsrHydrationQuery unexpected result: ${JSON.stringify(parsed)}`)
  }
  summaryRows.push({
    name: "SsrHydrationQuery.cfg",
    verdict: "PASSED (exit 0)",
    details: `generated=${String(parsed.generated)}, distinct=${String(parsed.distinct)}, depth=${String(parsed.depth)}`,
    ms: `${res.durationMs.toFixed(1)}ms`
  })
}

// 3. Model-check WarehouseWorkflowBuggy.cfg (negative control — exit 12)
{
  const res = runEverystate([
    "-workers",
    "auto",
    "-json",
    "-config",
    "WarehouseWorkflowBuggy.cfg",
    "WarehouseWorkflow.tla"
  ])
  assertExit("WarehouseWorkflowBuggy", res, 12)
  const parsed = decodeCheckJson(lastLine(res.stdout))
  if (parsed.status !== "invariant" || parsed.name !== "CartRepresentationInv") {
    throw new Error(`WarehouseWorkflowBuggy unexpected result: ${JSON.stringify(parsed)}`)
  }
  summaryRows.push({
    name: "WarehouseWorkflowBuggy.cfg (neg)",
    verdict: `REJECTED (exit 12: ${parsed.name})`,
    details: `generated=${String(parsed.generated)}, distinct=${String(parsed.distinct)}, depth=${String(parsed.depth)}`,
    ms: `${res.durationMs.toFixed(1)}ms`
  })
}

// 4. Trace conformance: warehouse-real-run.jsonl
{
  const tracePath = join(TLA_DIR, "traces/warehouse-real-run.jsonl")
  const res = runEverystate(["conform", "-json", "-trace", tracePath, "WarehouseWorkflow.tla"])
  assertExit("conform warehouse-real-run.jsonl", res, 0)
  const parsed = decodeConformJson(lastLine(res.stdout))
  if (parsed.status !== "conforms" || parsed.matched !== 15) {
    throw new Error(`warehouse-real-run.jsonl unexpected result: ${JSON.stringify(parsed)}`)
  }
  summaryRows.push({
    name: "conform warehouse-real-run.jsonl",
    verdict: "CONFORMS (exit 0)",
    details: `matched=${String(parsed.matched)}/${String(parsed.observations)}, candidates=${String(parsed.candidates)}`,
    ms: `${res.durationMs.toFixed(1)}ms`
  })
}

// 5. Trace conformance: ssr-hydration-real-run.jsonl
{
  const tracePath = join(TLA_DIR, "traces/ssr-hydration-real-run.jsonl")
  const res = runEverystate(["conform", "-json", "-trace", tracePath, "SsrHydrationQuery.tla"])
  assertExit("conform ssr-hydration-real-run.jsonl", res, 0)
  const parsed = decodeConformJson(lastLine(res.stdout))
  if (parsed.status !== "conforms" || parsed.matched !== 10) {
    throw new Error(`ssr-hydration-real-run.jsonl unexpected result: ${JSON.stringify(parsed)}`)
  }
  summaryRows.push({
    name: "conform ssr-hydration-real-run.jsonl",
    verdict: "CONFORMS (exit 0)",
    details: `matched=${String(parsed.matched)}/${String(parsed.observations)}, candidates=${String(parsed.candidates)}`,
    ms: `${res.durationMs.toFixed(1)}ms`
  })
}

// 6. Synthetic negative control traces in temp dir (mismatch exit 20 & invariant exit 12)
const negDir = mkdtempSync(join(tmpdir(), "everystate-neg-"))
try {
  const mismatchTracePath = join(negDir, "warehouse-illegal-mismatch.jsonl")
  writeFileSync(
    mismatchTracePath,
    [
      JSON.stringify({
        state: {
          cartStatus: "Blocked",
          cartBlockReason: "maintenance",
          cartStation: "none",
          nextBatch: 1,
          prevNextBatch: 1,
          cartLastBatch: 0,
          lastCommitPreStatus: "none",
          stationUsed: false
        }
      }),
      JSON.stringify({
        action: "StartPreflightDispatch",
        params: ["op1"],
        state: { cartStatus: "Dispatched", cartBlockReason: "damage" }
      })
    ].join("\n") + "\n"
  )
  const mismatchRes = runEverystate(["conform", "-json", "-trace", mismatchTracePath, "WarehouseWorkflow.tla"])
  assertExit("conform illegal mismatch neg control", mismatchRes, 20)
  const mismatchParsed = decodeConformJson(lastLine(mismatchRes.stdout))
  if (mismatchParsed.status !== "mismatch" || mismatchParsed.line !== 2) {
    throw new Error(`Unexpected mismatch negative control output: ${JSON.stringify(mismatchParsed)}`)
  }
  summaryRows.push({
    name: "conform illegal transition (neg)",
    verdict: "REJECTED (exit 20: mismatch)",
    details: `line=${String(mismatchParsed.line)}, matched=${String(mismatchParsed.matched)}/${String(mismatchParsed.observations)}`,
    ms: `${mismatchRes.durationMs.toFixed(1)}ms`
  })

  const buggyToctouTracePath = join(negDir, "warehouse-buggy-toctou.jsonl")
  writeFileSync(
    buggyToctouTracePath,
    [
      JSON.stringify({
        state: { cartStatus: "Free", cartBlockReason: "none", cartStation: "none", nextBatch: 1, cartLastBatch: 0 }
      }),
      JSON.stringify({
        action: "StartPreflightDispatch",
        params: ["op1"],
        state: { phase: { op1: "PreflightDispatch", op2: "None" } }
      }),
      JSON.stringify({
        action: "ResolvePreflightDispatchOk",
        params: ["op1"],
        state: { phase: { op1: "DispatchDialog", op2: "None" } }
      }),
      JSON.stringify({
        action: "StationCheckout",
        state: { cartStatus: "InUse", cartStation: "PackB", stationUsed: true }
      }),
      JSON.stringify({
        action: "ConfirmDispatch",
        params: ["op1"],
        state: { phase: { op1: "DispatchStream", op2: "None" } }
      }),
      JSON.stringify({ action: "DispatchStep", params: ["op1"], state: { streamStep: { op1: 2, op2: 0 } } }),
      JSON.stringify({ action: "DispatchStep", params: ["op1"], state: { streamStep: { op1: 3, op2: 0 } } }),
      JSON.stringify({ action: "DispatchStep", params: ["op1"], state: { streamStep: { op1: 4, op2: 0 } } }),
      JSON.stringify({
        action: "DispatchStep",
        params: ["op1"],
        state: {
          cartStatus: "Dispatched",
          cartStation: "PackB",
          lastCommitPreStatus: "InUse",
          cartLastBatch: 1,
          nextBatch: 2
        }
      })
    ].join("\n") + "\n"
  )
  const buggyRes = runEverystate([
    "conform",
    "-json",
    "-config",
    "WarehouseWorkflowBuggy.cfg",
    "-trace",
    buggyToctouTracePath,
    "WarehouseWorkflow.tla"
  ])
  assertExit("conform buggy TOCTOU invariant neg control", buggyRes, 12)
  const buggyParsed = decodeConformJson(lastLine(buggyRes.stdout))
  if (buggyParsed.status !== "invariant" || buggyParsed.name !== "CartRepresentationInv") {
    throw new Error(`Unexpected buggy TOCTOU negative control output: ${JSON.stringify(buggyParsed)}`)
  }
  summaryRows.push({
    name: "conform TOCTOU trace on Buggy cfg (neg)",
    verdict: `REJECTED (exit 12: ${buggyParsed.name})`,
    details: `line=${String(buggyParsed.line)}, matched=${String(buggyParsed.matched)}/${String(buggyParsed.observations)}`,
    ms: `${buggyRes.durationMs.toFixed(1)}ms`
  })
} finally {
  rmSync(negDir, { recursive: true, force: true })
}

console.log("\neverystate Verification Summary:")
for (const row of summaryRows) {
  console.log(`- ${row.name}: ${row.verdict} | ${row.details} | ${row.ms}`)
}
console.log(`\n✓ All ${String(summaryRows.length)} everystate model & conformance checks passed.`)
