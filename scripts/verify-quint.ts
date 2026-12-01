// Verifies all Quint specifications (`quint test` + `quint run` 1,000 samples x 20 steps)
// and guarantees that deterministic committed ITF traces match fresh Quint output cleanly.
//
//   node scripts/verify-quint.ts [--write]
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import * as QuintItf from "./lib/quint-itf.ts"

const root = fileURLToPath(new URL("..", import.meta.url))
const quintCli = join(root, "node_modules/@informalsystems/quint/dist/src/cli.js")
const writeMode = process.argv.includes("--write")
const DETERMINISTIC_SEED = "0x5155494e54"
const MAX_SAMPLES = 1000
const MAX_STEPS = 20

interface SpecTarget {
  readonly name: string
  readonly path: string
  readonly invariant: string
}

const specs: ReadonlyArray<SpecTarget> = [
  {
    name: "warehouse_workflow",
    path: "verification/quint/warehouse_workflow.qnt",
    invariant: "allInvariants"
  },
  {
    name: "ssr_hydration_query",
    path: "verification/quint/ssr_hydration_query.qnt",
    invariant: "allInvariants"
  }
]

const runQuint = (args: ReadonlyArray<string>): { readonly durationMs: number; readonly output: string } => {
  const startedAt = performance.now()
  const output = execFileSync(process.execPath, [quintCli, ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  })
  return {
    durationMs: Math.round(performance.now() - startedAt),
    output
  }
}

const extractInt = (pattern: RegExp, text: string): number => {
  const match = pattern.exec(text)
  return match?.[1] === undefined ? 0 : Number(match[1])
}

interface SummaryRow {
  readonly spec: string
  readonly testsPassing: number
  readonly testMs: number
  readonly samples: number
  readonly runMs: number
}

const rows: Array<SummaryRow> = []

for (const spec of specs) {
  const testResult = runQuint(["test", "--backend=typescript", `--seed=${DETERMINISTIC_SEED}`, spec.path])
  const testsPassing = extractInt(/(\d+)\s+passing\b/, testResult.output)
  assert.ok(testsPassing > 0, `expected passing Quint tests in ${spec.path}`)

  const runResult = runQuint([
    "run",
    "--backend=typescript",
    `--max-samples=${MAX_SAMPLES}`,
    `--max-steps=${MAX_STEPS}`,
    `--seed=${DETERMINISTIC_SEED}`,
    `--invariant=${spec.invariant}`,
    spec.path
  ])
  assert.ok(
    runResult.output.includes("No violation found"),
    `expected no invariant violation in ${spec.path}:\n${runResult.output}`
  )
  rows.push({
    spec: spec.name,
    testsPassing,
    testMs: testResult.durationMs,
    samples: MAX_SAMPLES,
    runMs: runResult.durationMs
  })
}

const tempDir = mkdtempSync(join(tmpdir(), "quint-itf-verify-"))
try {
  const freshRandomPath = join(tempDir, "warehouse_trace.itf.json")
  runQuint([
    "run",
    "--backend=typescript",
    "--mbt",
    "--max-samples=1",
    `--max-steps=${MAX_STEPS}`,
    `--seed=${DETERMINISTIC_SEED}`,
    "--invariant=allInvariants",
    `--out-itf=${freshRandomPath}`,
    "verification/quint/warehouse_workflow.qnt"
  ])

  const freshScenarioPattern = join(tempDir, "scenario_{test}_{seq}.itf.json")
  runQuint([
    "test",
    "--backend=typescript",
    `--seed=${DETERMINISTIC_SEED}`,
    "--match=conformanceScenarioTest",
    `--out-itf=${freshScenarioPattern}`,
    "verification/quint/warehouse_workflow.qnt"
  ])
  const freshScenarioPath = join(tempDir, "scenario_conformanceScenarioTest_0.itf.json")

  const tracePairs: ReadonlyArray<readonly [label: string, freshPath: string, committedRel: string]> = [
    ["warehouse_trace", freshRandomPath, "verification/quint/traces/warehouse_trace.itf.json"],
    ["warehouse_scenario", freshScenarioPath, "verification/quint/traces/warehouse_scenario.itf.json"]
  ]

  for (const [label, freshPath, committedRel] of tracePairs) {
    const freshTrace = QuintItf.stripVolatileItfMeta(QuintItf.decodeWarehouseItfTrace(readFileSync(freshPath, "utf8")))
    const committedAbs = join(root, committedRel)
    if (writeMode) {
      mkdirSync(dirname(committedAbs), { recursive: true })
      writeFileSync(committedAbs, `${QuintItf.encodeWarehouseItfTrace(freshTrace)}\n`, "utf8")
      console.log(`Wrote ${committedRel} (${freshTrace.states.length} states)`)
    } else {
      const committedTrace = QuintItf.stripVolatileItfMeta(
        QuintItf.decodeWarehouseItfTrace(readFileSync(committedAbs, "utf8"))
      )
      assert.deepStrictEqual(
        freshTrace,
        committedTrace,
        `${committedRel} is out of date vs fresh Quint run; regenerate with: node scripts/verify-quint.ts --write`
      )
      console.log(`✓ Verified ITF trace ${label} (${committedTrace.states.length} states match fresh Quint output)`)
    }
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}

console.log("\nQuint Verification Summary:")
for (const row of rows) {
  console.log(
    `  ${row.spec.padEnd(22)} tests=${row.testsPassing} (${row.testMs}ms)  sim=${row.samples}x${MAX_STEPS} (${row.runMs}ms)`
  )
}
