import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const TLA2TOOLS_URL = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar"
const TLA2TOOLS_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"

const root = fileURLToPath(new URL("..", import.meta.url))
const tlaDir = join(root, "verification/tla")
const cacheDir = join(root, ".cache/tla")
const jarPath = join(cacheDir, "tla2tools-1.7.4.jar")

interface JavaRunner {
  readonly label: string
  readonly command: string
  readonly prefixArgs: ReadonlyArray<string>
}

interface TlcSuite {
  readonly name: string
  readonly module: string
  readonly cfg: string
  readonly expectViolation: boolean
}

interface TlcStats {
  readonly statesGenerated: string
  readonly distinctStates: string
  readonly depth: string
  readonly violation: string | undefined
  readonly traceSteps: number
}

const suites: ReadonlyArray<TlcSuite> = [
  {
    name: "WarehouseWorkflow",
    module: "WarehouseWorkflow.tla",
    cfg: "WarehouseWorkflow.cfg",
    expectViolation: false
  },
  {
    name: "SsrHydrationQuery",
    module: "SsrHydrationQuery.tla",
    cfg: "SsrHydrationQuery.cfg",
    expectViolation: false
  },
  {
    name: "WarehouseWorkflowBuggy (negative control)",
    module: "WarehouseWorkflow.tla",
    cfg: "WarehouseWorkflowBuggy.cfg",
    expectViolation: true
  }
]

const sha256File = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex")

const ensureTlaJar = async (): Promise<void> => {
  if (!existsSync(jarPath)) {
    console.log(`Downloading ${TLA2TOOLS_URL}...`)
    mkdirSync(cacheDir, { recursive: true })
    const response = await fetch(TLA2TOOLS_URL)
    if (!response.ok) {
      throw new Error(`Failed to download tla2tools.jar: HTTP ${String(response.status)} ${response.statusText}`)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    const tmpPath = join(cacheDir, `tla2tools-1.7.4.jar.tmp-${String(process.pid)}`)
    writeFileSync(tmpPath, bytes)
    renameSync(tmpPath, jarPath)
  }

  const digest = sha256File(jarPath)
  if (digest !== TLA2TOOLS_SHA256) {
    rmSync(jarPath, { force: true })
    throw new Error(`tla2tools.jar SHA-256 mismatch: expected ${TLA2TOOLS_SHA256}, got ${digest}`)
  }
}

const resolveJavaRunner = (): JavaRunner => {
  const direct = spawnSync("java", ["-version"], { stdio: "ignore" })
  if (direct.status === 0) {
    return { label: "java (PATH)", command: "java", prefixArgs: [] }
  }
  const nixFallback = spawnSync("nix", ["shell", "nixpkgs#jdk21_headless", "--command", "java", "-version"], {
    stdio: "ignore"
  })
  if (nixFallback.status === 0) {
    return {
      label: "nix shell nixpkgs#jdk21_headless",
      command: "nix",
      prefixArgs: ["shell", "nixpkgs#jdk21_headless", "--command", "java"]
    }
  }
  throw new Error("Java 21+ is required: 'java' not found on PATH and 'nix shell nixpkgs#jdk21_headless' unavailable")
}

const parseTlcOutput = (output: string): TlcStats => {
  const counts = /^(\d+)\s+states generated,\s+(\d+)\s+distinct states found,\s+(\d+)\s+states left on queue\./m.exec(
    output
  )
  const depthMatch = /The depth of the complete state graph search is (\d+)\./.exec(output)
  const violationMatch = /Error:\s+(Invariant\s+\S+\s+is violated\.)/.exec(output)
  const traceStates = output.match(/^State \d+:/gm)
  return {
    statesGenerated: counts?.[1] ?? "?",
    distinctStates: counts?.[2] ?? "?",
    depth: depthMatch?.[1] ?? "-",
    violation: violationMatch?.[1],
    traceSteps: traceStates?.length ?? 0
  }
}

const runSuite = (runner: JavaRunner, suite: TlcSuite): { readonly stats: TlcStats; readonly durationMs: number } => {
  const metaDir = mkdtempSync(join(tmpdir(), "tlc-meta-"))
  const startMs = Date.now()
  try {
    const result = spawnSync(
      runner.command,
      [
        ...runner.prefixArgs,
        "-XX:+UseParallelGC",
        "-cp",
        jarPath,
        "tlc2.TLC",
        "-workers",
        "auto",
        "-cleanup",
        "-metadir",
        metaDir,
        "-config",
        suite.cfg,
        suite.module
      ],
      {
        cwd: tlaDir,
        encoding: "utf8"
      }
    )
    const durationMs = Date.now() - startMs
    if (result.error !== undefined) {
      throw result.error
    }
    const output = `${result.stdout}\n${result.stderr}`
    const stats = parseTlcOutput(output)

    if (suite.expectViolation) {
      const violatedExpected = /Invariant (?:NoDispatchedWhileBlockedOrInUse|CartRepresentationInv) is violated/.test(
        output
      )
      if (result.status === 0 || !violatedExpected) {
        console.error(output)
        throw new Error(
          `${suite.name}: expected non-zero exit with NoDispatchedWhileBlockedOrInUse or CartRepresentationInv violation`
        )
      }
      const traceStart = output.indexOf("Error: The behavior up to this point is:")
      if (traceStart !== -1) {
        const traceEnd = output.indexOf("Progress(", traceStart)
        const traceSnippet = (traceEnd === -1 ? output.slice(traceStart) : output.slice(traceStart, traceEnd)).trim()
        console.log(`\n[Negative control counterexample — ${suite.cfg}]\n${traceSnippet}`)
      }
    } else {
      const passed = result.status === 0 && output.includes("Model checking completed. No error has been found.")
      if (!passed) {
        console.error(output)
        throw new Error(`${suite.name} failed TLC verification (exit ${String(result.status)})`)
      }
    }

    return { stats, durationMs }
  } finally {
    rmSync(metaDir, { recursive: true, force: true })
  }
}

await ensureTlaJar()
const runner = resolveJavaRunner()
console.log(`TLC runner: ${runner.label}`)
console.log(`tla2tools.jar: ${jarPath} (sha256: ${TLA2TOOLS_SHA256})`)

const totalStartMs = Date.now()
const rows: Array<{
  readonly name: string
  readonly outcome: string
  readonly generated: string
  readonly distinct: string
  readonly depth: string
  readonly time: string
}> = []

for (const suite of suites) {
  const { stats, durationMs } = runSuite(runner, suite)
  const outcome = suite.expectViolation
    ? `REJECTED (${stats.violation ?? "violated"}, ${String(stats.traceSteps)}-step trace)`
    : "PASSED (0 errors)"
  rows.push({
    name: suite.name,
    outcome,
    generated: stats.statesGenerated,
    distinct: stats.distinctStates,
    depth: stats.depth,
    time: `${(durationMs / 1000).toFixed(2)}s`
  })
}

const totalSec = ((Date.now() - totalStartMs) / 1000).toFixed(2)
console.log("\nTLA+ / TLC Verification Summary:")
for (const row of rows) {
  console.log(
    `- ${row.name}: ${row.outcome} | generated=${row.generated} | distinct=${row.distinct} | depth=${row.depth} | time=${row.time}`
  )
}
console.log(`\n✓ All ${String(rows.length)} TLC checks passed in ${totalSec}s.`)
