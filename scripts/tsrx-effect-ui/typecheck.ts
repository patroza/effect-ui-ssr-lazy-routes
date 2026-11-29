// Projects `.tsrx` source into compiled TypeScript and runs `effect-tsgo tsrs --noEmit`
// so all compiled `h.*` expressions, tag names, attributes, `Msg` types, and Effect `R`
// requirements are strictly type-checked.
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import * as Compiler from "./compiler.ts"

const root = import.meta.url.startsWith("file:")
  ? resolve(dirname(fileURLToPath(import.meta.url)), "../..")
  : process.cwd()

const findTsrxFiles = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return findTsrxFiles(full)
    return entry.name.endsWith(".tsrx") ? [full] : []
  })

export interface TypecheckOutput {
  readonly ok: boolean
  readonly output: string
}

/**
 * Compiles a standalone `.tsrx` snippet into an isolated temp directory outside the
 * workspace (avoiding file-watcher churn during parallel Vitest runs) and runs
 * `effect-tsgo tsrs --noEmit -p <tempTsconfig>` against the repo's strict compiler options.
 */
export const typecheckIsolatedTsrx = (basename: string, source: string): TypecheckOutput => {
  const cacheRoot = join(root, "node_modules/.cache/tsrx-effect-ui")
  mkdirSync(cacheRoot, { recursive: true })
  const tempDir = mkdtempSync(join(cacheRoot, "probe-"))
  try {
    const compiled = Compiler.compileTsrxToEffectUi(source, `${basename}.tsrx`)
    const outFile = join(tempDir, `${basename}.ts`)
    const tsconfigPath = join(tempDir, "tsconfig.json")
    writeFileSync(outFile, compiled.code, "utf8")
    writeFileSync(
      tsconfigPath,
      JSON.stringify({
        extends: join(root, "tsconfig.json"),
        compilerOptions: {
          rootDir: tempDir
        },
        include: [outFile]
      }),
      "utf8"
    )
    const result = spawnSync("pnpm", ["exec", "effect-tsgo", "tsrs", "--noEmit", "-p", tsconfigPath], {
      cwd: root,
      encoding: "utf8"
    })
    const output = `${result.stdout}${result.stderr}`.trim()
    return {
      ok: result.status === 0,
      output
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/**
 * Compiles every `.tsrx` file under `src/` into a temporary sibling `.ts` file (preserving
 * relative imports) and runs `effect-tsgo tsrs --noEmit`.
 */
const typecheckWorkspaceTsrx = (files: ReadonlyArray<string>): TypecheckOutput => {
  const createdFiles: Array<string> = []
  try {
    for (const filePath of files) {
      const targetDir = dirname(filePath)
      const basename = filePath.slice(targetDir.length + 1, -".tsrx".length)
      const compiled = Compiler.compileTsrxToEffectUi(readFileSync(filePath, "utf8"), filePath)
      const outPath = join(targetDir, `${basename}.tsrx-check.ts`)
      writeFileSync(outPath, compiled.code, "utf8")
      createdFiles.push(outPath)
    }

    const result = spawnSync("pnpm", ["exec", "effect-tsgo", "tsrs", "--noEmit"], {
      cwd: root,
      encoding: "utf8"
    })
    const output = `${result.stdout}${result.stderr}`.trim()
    return {
      ok: result.status === 0,
      output
    }
  } finally {
    for (const file of createdFiles) {
      rmSync(file, { force: true })
    }
  }
}

const isDirectExecution =
  import.meta.url.startsWith("file:") &&
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectExecution) {
  const files = findTsrxFiles(join(root, "src"))
  if (files.length === 0) {
    console.log("No .tsrx files found under src/.")
    process.exit(0)
  }
  const result = typecheckWorkspaceTsrx(files)
  if (!result.ok) {
    console.error(result.output)
    process.exit(1)
  }
  console.log(`✓ effect-tsgo type-checked ${files.length} compiled .tsrx file(s) with 0 errors.`)
}
