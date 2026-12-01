import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const leanDir = join(root, "verification/lean")
const vectorsPath = join(leanDir, "conformance-vectors.json")
const elanHome = process.env["ELAN_HOME"] ?? "/tmp/elan-lean4-eval"

const ALLOWED_AXIOMS = new Set(["propext", "Classical.choice", "Quot.sound"])
const FORBIDDEN_PATTERN = /\b(sorry|admit|axiom)\b/u

const collectLeanFiles = (dir: string): ReadonlyArray<string> => {
  const entries = readdirSync(dir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))
  const out: Array<string> = []
  for (const entry of entries) {
    if (entry.name === ".lake") continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...collectLeanFiles(full))
    } else if (entry.name.endsWith(".lean")) {
      out.push(full)
    }
  }
  return out
}

const stripLeanComments = (source: string): string => {
  let out = ""
  let i = 0
  let blockDepth = 0
  let inLineComment = false
  let inString = false

  while (i < source.length) {
    const ch = source[i] ?? ""
    const next = source[i + 1] ?? ""

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false
        out += "\n"
      }
      i++
      continue
    }

    if (blockDepth > 0) {
      if (ch === "/" && next === "-") {
        blockDepth++
        i += 2
        continue
      }
      if (ch === "-" && next === "/") {
        blockDepth--
        i += 2
        continue
      }
      if (ch === "\n") out += "\n"
      i++
      continue
    }

    if (inString) {
      out += ch
      if (ch === "\\") {
        if (next !== "") {
          out += next
          i += 2
          continue
        }
      } else if (ch === '"') {
        inString = false
      }
      i++
      continue
    }

    if (ch === '"') {
      inString = true
      out += ch
      i++
      continue
    }

    if (ch === "-" && next === "-") {
      inLineComment = true
      i += 2
      continue
    }

    if (ch === "/" && next === "-") {
      blockDepth = 1
      i += 2
      continue
    }

    out += ch
    i++
  }

  return out
}

const checkNoForbiddenTokens = (files: ReadonlyArray<string>): void => {
  const violations: Array<string> = []
  for (const file of files) {
    const stripped = stripLeanComments(readFileSync(file, "utf8"))
    const lines = stripped.split("\n")
    for (let idx = 0; idx < lines.length; idx++) {
      const match = FORBIDDEN_PATTERN.exec(lines[idx] ?? "")
      if (match !== null) {
        violations.push(`${relative(root, file)}:${idx + 1} contains forbidden keyword "${match[1]}"`)
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`Forbidden Lean proof placeholder(s) found:\n${violations.map((v) => `  - ${v}`).join("\n")}`)
  }
}

interface CommandResult {
  readonly status: number
  readonly stdout: Buffer
  readonly stderr: Buffer
}

const execCommand = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env?: NodeJS.ProcessEnv
): CommandResult => {
  const res = spawnSync(command, args, {
    cwd,
    encoding: "buffer",
    maxBuffer: 16 * 1024 * 1024,
    ...(env === undefined ? {} : { env })
  })
  if (res.error !== undefined) {
    throw res.error
  }
  return {
    status: res.status ?? 1,
    stdout: res.stdout,
    stderr: res.stderr
  }
}

interface LakeRunner {
  readonly label: string
  readonly run: (args: ReadonlyArray<string>) => CommandResult
}

const resolveLakeRunner = (): LakeRunner => {
  const directCheck = spawnSync("lake", ["--version"], { cwd: leanDir, encoding: "utf8" })
  if (directCheck.status === 0) {
    return {
      label: "PATH (lake)",
      run: (args) => execCommand("lake", args, leanDir)
    }
  }

  const nixCheck = spawnSync(
    "nix",
    ["shell", "nixpkgs#elan", "--command", "env", `ELAN_HOME=${elanHome}`, "lake", "--version"],
    { cwd: leanDir, encoding: "utf8" }
  )
  if (nixCheck.status === 0) {
    return {
      label: `nix shell nixpkgs#elan (ELAN_HOME=${elanHome})`,
      run: (args) =>
        execCommand(
          "nix",
          ["shell", "nixpkgs#elan", "--command", "env", `ELAN_HOME=${elanHome}`, "lake", ...args],
          leanDir
        )
    }
  }

  const localLake = join(elanHome, "bin", "lake")
  const envWithElan: NodeJS.ProcessEnv = { ...process.env, ELAN_HOME: elanHome }
  if (!existsSync(localLake)) {
    const install = execCommand(
      "bash",
      [
        "-euo",
        "pipefail",
        "-c",
        "curl https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh -sSf | sh -s -- -y --default-toolchain none --no-modify-path"
      ],
      leanDir,
      envWithElan
    )
    if (install.status !== 0) {
      throw new Error(`Failed to install elan into ${elanHome}:\n${install.stderr.toString("utf8")}`)
    }
  }

  return {
    label: `${localLake} (ELAN_HOME=${elanHome})`,
    run: (args) => execCommand(localLake, args, leanDir, envWithElan)
  }
}

const formatCommandFailure = (label: string, res: CommandResult): string => {
  const out = res.stdout.toString("utf8").trim()
  const err = res.stderr.toString("utf8").trim()
  return [`${label} exited with code ${res.status}`, out, err].filter(Boolean).join("\n")
}

interface AuditedTheorem {
  readonly name: string
  readonly axioms: ReadonlyArray<string>
}

const parseAxiomAudit = (output: string): ReadonlyArray<AuditedTheorem> => {
  if (output.includes("sorryAx")) {
    throw new Error(`AxiomAudit reported sorryAx:\n${output}`)
  }
  if (output.includes("Lean.ofReduceBool") || output.includes("ofReduceBool")) {
    throw new Error(`AxiomAudit reported native_decide (ofReduceBool):\n${output}`)
  }

  const pattern =
    /^(?:info: [^:\n]+:\d+:\d+: )?'([^']+)' (does not depend on any axioms|depends on axioms: \[([^\]]+)\])/gmu
  const audited: Array<AuditedTheorem> = []
  let match = pattern.exec(output)
  while (match !== null) {
    const name = match[1]
    const rawAxioms = match[3]
    if (name !== undefined) {
      const axioms =
        rawAxioms === undefined
          ? []
          : rawAxioms
              .split(",")
              .map((entry) => entry.trim())
              .filter(Boolean)
      for (const ax of axioms) {
        if (!ALLOWED_AXIOMS.has(ax)) {
          throw new Error(`Theorem ${name} depends on disallowed axiom "${ax}"`)
        }
      }
      audited.push({ name, axioms })
    }
    match = pattern.exec(output)
  }

  if (audited.length < 30) {
    throw new Error(`Expected >= 30 audited theorems in AxiomAudit.lean, got ${audited.length}:\n${output}`)
  }
  return audited
}

const main = (): void => {
  const startTotal = performance.now()

  const leanFiles = collectLeanFiles(leanDir)
  if (leanFiles.length === 0) {
    throw new Error(`No .lean files found under ${leanDir}`)
  }
  checkNoForbiddenTokens(leanFiles)

  const lake = resolveLakeRunner()

  const buildStart = performance.now()
  const buildRes = lake.run(["build"])
  const buildMs = Math.round(performance.now() - buildStart)
  if (buildRes.status !== 0) {
    throw new Error(formatCommandFailure("lake build", buildRes))
  }

  const auditStart = performance.now()
  const auditRes = lake.run(["env", "lean", "EffectUiVerify/AxiomAudit.lean"])
  const auditMs = Math.round(performance.now() - auditStart)
  if (auditRes.status !== 0) {
    throw new Error(formatCommandFailure("lake env lean EffectUiVerify/AxiomAudit.lean", auditRes))
  }
  const auditOutput = `${auditRes.stdout.toString("utf8")}\n${auditRes.stderr.toString("utf8")}`
  const audited = parseAxiomAudit(auditOutput)

  const suiteStart = performance.now()
  const suiteRes = lake.run(["exe", "verify-suite"])
  const suiteMs = Math.round(performance.now() - suiteStart)
  if (suiteRes.status !== 0) {
    throw new Error(formatCommandFailure("lake exe verify-suite", suiteRes))
  }

  const committedVectors = readFileSync(vectorsPath)
  if (Buffer.compare(suiteRes.stdout, committedVectors) !== 0) {
    throw new Error(
      `${relative(root, vectorsPath)} is out of sync with \`lake exe verify-suite\` stdout. Regenerate it from verification/lean.`
    )
  }

  const usedAxioms = new Set(audited.flatMap((entry) => entry.axioms))
  const totalMs = Math.round(performance.now() - startTotal)

  console.log(
    `✓ Lean 4 verification passed (${leanFiles.length} .lean files, ${audited.length} theorems, ` +
      `axioms: [${[...usedAxioms].toSorted().join(", ")}], 0 sorryAx) via ${lake.label}`
  )
  console.log(
    `  conformance vectors matched byte-for-byte (${committedVectors.length} bytes) | ` +
      `timings: build=${buildMs}ms audit=${auditMs}ms suite=${suiteMs}ms total=${totalMs}ms`
  )
}

main()
