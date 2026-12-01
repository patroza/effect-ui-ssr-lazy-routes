import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const tlaDir = path.join(rootDir, "specs", "tla")
const specFile = "WarehouseProtocol.tla"
const fixedConfig = "WarehouseProtocol_Fixed.cfg"
const currentMainConfig = "WarehouseProtocol_CurrentMain.cfg"

const defaultJarPath = path.join(os.homedir(), ".cache", "tla", "tla2tools.jar")
const jarPath =
  typeof process.env["TLA2TOOLS_JAR"] === "string" && process.env["TLA2TOOLS_JAR"].trim() !== ""
    ? path.resolve(process.env["TLA2TOOLS_JAR"])
    : defaultJarPath

if (!existsSync(jarPath)) {
  console.error(
    [
      `tla2tools.jar not found at ${jarPath}.`,
      "Download v1.7.4 from https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar",
      "and pass its path via TLA2TOOLS_JAR=/path/to/tla2tools.jar pnpm verify:tla."
    ].join("\n")
  )
  process.exit(1)
}

/**
 * Run TLC on a single `.cfg` file with an isolated temporary `-metadir`.
 *
 * @param {string} configFile
 * @returns {{ readonly status: number; readonly output: string }}
 */
const runTlc = (configFile) => {
  const metadir = mkdtempSync(path.join(os.tmpdir(), "tlc-warehouse-"))
  try {
    const result = spawnSync(
      "java",
      [
        "-XX:+UseParallelGC",
        "-cp",
        jarPath,
        "tlc2.TLC",
        "-workers",
        "auto",
        "-cleanup",
        "-metadir",
        metadir,
        "-config",
        configFile,
        specFile
      ],
      {
        cwd: tlaDir,
        encoding: "utf8"
      }
    )
    if (result.error !== undefined) {
      throw new Error(`Failed to execute java for TLC: ${result.error.message}`)
    }
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`
    return {
      status: result.status ?? 1,
      output
    }
  } finally {
    rmSync(metadir, { recursive: true, force: true })
  }
}

/**
 * Extract the minimal counterexample block from TLC output for concise reporting.
 *
 * @param {string} output
 * @returns {string}
 */
const extractCounterexample = (output) => {
  const lines = output.split(/\r?\n/)
  const startIdx = lines.findIndex((line) => line.includes("is violated"))
  if (startIdx === -1) return output.trim()
  return lines.slice(startIdx).join("\n").trim()
}

console.log(`Running TLC (${fixedConfig})...`)
const fixedResult = runTlc(fixedConfig)
if (fixedResult.status !== 0) {
  console.error(`FAIL: ${fixedConfig} exited with code ${String(fixedResult.status)}`)
  console.error(fixedResult.output)
  process.exit(1)
}
console.log(`PASS: ${fixedConfig} verified with 0 violations.`)

console.log(`Running TLC (${currentMainConfig}) expecting invariant violation...`)
const currentMainResult = runTlc(currentMainConfig)
if (currentMainResult.status === 0 || !currentMainResult.output.includes("is violated")) {
  console.error(
    `FAIL: expected ${currentMainConfig} to fail with an invariant violation, got exit code ${String(currentMainResult.status)}`
  )
  console.error(currentMainResult.output)
  process.exit(1)
}

console.log(`PASS: ${currentMainConfig} reproduced origin/main invariant violation as expected:`)
console.log(extractCounterexample(currentMainResult.output))
