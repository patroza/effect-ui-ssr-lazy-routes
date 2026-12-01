// Zero-dependency version audit for package.json, pnpm-workspace.yaml, and .github/workflows/ci.yml.
// Usage: node .agents/skills/update-dependencies/scripts/check-latest.mjs
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../../..", import.meta.url))
const pkgPrPrefix = "https://pkg.pr.new/Effect-TS/ui/"
const effectUiPackages = ["@effect/ui", "@effect/ui-kit", "@effect/ui-devtools"]

/**
 * @typedef {{
 *   readonly pkg: string
 *   readonly current: string
 *   readonly latest: string
 *   readonly published: string
 *   readonly status: string
 * }} AuditRow
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * @param {string} url
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
const fetchWithAgent = (url, init) => {
  const headers = new Headers(init?.headers)
  headers.set("User-Agent", "effect-ui-ssr-lazy-routes-dep-audit")
  return fetch(url, { ...init, headers })
}

/**
 * @param {Response} response
 * @returns {Promise<unknown>}
 */
const readJsonUnknown = async (response) => {
  const text = await response.text()
  /** @type {unknown} */
  const parsed = JSON.parse(text)
  return parsed
}

/**
 * @param {string} name
 * @returns {Promise<{ readonly latest: string; readonly published: string }>}
 */
const fetchNpmLatest = async (name) => {
  const response = await fetchWithAgent(`https://registry.npmjs.org/${encodeURIComponent(name)}`)
  if (!response.ok) {
    return { latest: `error(${String(response.status)})`, published: "-" }
  }
  const raw = await readJsonUnknown(response)
  if (!isRecord(raw)) return { latest: "unknown", published: "-" }
  const distTags = isRecord(raw["dist-tags"]) ? raw["dist-tags"] : {}
  const latest = typeof distTags["latest"] === "string" ? distTags["latest"] : "unknown"
  const times = isRecord(raw["time"]) ? raw["time"] : {}
  const timestamp = typeof times[latest] === "string" ? times[latest] : ""
  return { latest, published: timestamp.length >= 10 ? timestamp.slice(0, 10) : "-" }
}

/**
 * Finds the newest Effect-TS/ui main commit whose all-3 pkg.pr.new tarballs return HTTP 200.
 *
 * @returns {Promise<{ readonly sha: string; readonly published: string }>}
 */
const fetchLatestEffectUiSha = async () => {
  const response = await fetchWithAgent("https://api.github.com/repos/Effect-TS/ui/commits?sha=main&per_page=15")
  if (!response.ok) {
    return { sha: `error(${String(response.status)})`, published: "-" }
  }
  const commits = await readJsonUnknown(response)
  if (!Array.isArray(commits)) return { sha: "unknown", published: "-" }

  for (const commit of commits) {
    if (!isRecord(commit) || typeof commit["sha"] !== "string") continue
    const sha = commit["sha"].slice(0, 7)
    const statuses = await Promise.all(
      effectUiPackages.map(async (pkgName) => {
        const head = await fetchWithAgent(`${pkgPrPrefix}${pkgName}@${sha}`, { method: "HEAD" })
        return head.status
      })
    )
    if (statuses.every((status) => status === 200)) {
      const commitMeta = isRecord(commit["commit"]) ? commit["commit"] : {}
      const committer = isRecord(commitMeta["committer"]) ? commitMeta["committer"] : {}
      const date = typeof committer["date"] === "string" ? committer["date"].slice(0, 10) : "-"
      return { sha, published: date }
    }
  }
  return { sha: "none-found", published: "-" }
}

/**
 * @param {string} repo
 * @returns {Promise<{ readonly tag: string; readonly published: string }>}
 */
const fetchGithubLatestRelease = async (repo) => {
  const response = await fetchWithAgent(`https://api.github.com/repos/${repo}/releases/latest`)
  if (!response.ok) {
    return { tag: `error(${String(response.status)})`, published: "-" }
  }
  const data = await readJsonUnknown(response)
  if (!isRecord(data)) return { tag: "unknown", published: "-" }
  const tag = typeof data["tag_name"] === "string" ? data["tag_name"] : "unknown"
  const published = typeof data["published_at"] === "string" ? data["published_at"].slice(0, 10) : "-"
  return { tag, published }
}

/**
 * Parses the `overrides:` mapping from `pnpm-workspace.yaml` without external YAML libraries.
 *
 * @param {string} yamlText
 * @returns {ReadonlyArray<readonly [string, string]>}
 */
const parseWorkspaceOverrides = (yamlText) => {
  /** @type {Array<readonly [string, string]>} */
  const entries = []
  let inOverrides = false
  for (const line of yamlText.split(/\r?\n/)) {
    if (/^overrides:\s*$/.test(line)) {
      inOverrides = true
      continue
    }
    if (inOverrides && /^\S/.test(line)) {
      break
    }
    if (!inOverrides) continue
    const match = /^\s+["']?([^"':]+)["']?:\s*(.+?)\s*$/.exec(line)
    if (match !== null && match[1] !== undefined && match[2] !== undefined) {
      entries.push([match[1], match[2]])
    }
  }
  return entries
}

/**
 * Extracts unique `owner/repo` + `ref` pairs from `uses:` steps in a GitHub Actions workflow.
 *
 * @param {string} workflowText
 * @returns {ReadonlyArray<readonly [string, string]>}
 */
const parseWorkflowActions = (workflowText) => {
  /** @type {Map<string, string>} */
  const seen = new Map()
  for (const line of workflowText.split(/\r?\n/)) {
    const match = /uses:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/[^\s@]+)?@([^\s#]+)/.exec(line)
    if (match !== null && match[1] !== undefined && match[2] !== undefined) {
      if (!seen.has(match[1])) {
        seen.set(match[1], match[2])
      }
    }
  }
  return [...seen.entries()]
}

/**
 * @param {string} versionRange
 * @returns {string}
 */
const stripRangePrefix = (versionRange) => versionRange.replace(/^[~^]/, "")

/**
 * @param {string} key
 * @returns {string}
 */
const normalizeOverrideName = (key) => key.replace(/@\*$/, "")

/**
 * @param {string} value
 * @returns {{ readonly npmName: string; readonly version: string } | undefined}
 */
const parseNpmAlias = (value) => {
  const match = /^npm:(@?[^@]+)@(.+)$/.exec(value)
  if (match === null || match[1] === undefined || match[2] === undefined) return undefined
  return { npmName: match[1], version: match[2] }
}

/**
 * @param {ReadonlyArray<AuditRow>} rows
 */
const printMarkdownTable = (rows) => {
  const headers = /** @type {const} */ (["Package", "Current", "Latest", "Published", "Status"])
  const widths = [
    Math.max(headers[0].length, ...rows.map((r) => r.pkg.length)),
    Math.max(headers[1].length, ...rows.map((r) => r.current.length)),
    Math.max(headers[2].length, ...rows.map((r) => r.latest.length)),
    Math.max(headers[3].length, ...rows.map((r) => r.published.length)),
    Math.max(headers[4].length, ...rows.map((r) => r.status.length))
  ]
  /**
   * @param {ReadonlyArray<string>} cols
   * @returns {string}
   */
  const formatRow = (cols) => `| ${cols.map((col, index) => col.padEnd(widths[index] ?? 0)).join(" | ")} |`

  console.log(formatRow(headers))
  console.log(`| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`)
  for (const row of rows) {
    console.log(formatRow([row.pkg, row.current, row.latest, row.published, row.status]))
  }
}

const main = async () => {
  /** @type {unknown} */
  const pkgJsonRaw = JSON.parse(readFileSync(join(root, "package.json"), "utf8"))
  const pkgJson = isRecord(pkgJsonRaw) ? pkgJsonRaw : {}
  const deps = isRecord(pkgJson["dependencies"]) ? pkgJson["dependencies"] : {}
  const devDeps = isRecord(pkgJson["devDependencies"]) ? pkgJson["devDependencies"] : {}
  const workspaceYaml = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8")
  const ciWorkflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")

  /** @type {Array<AuditRow>} */
  const rows = []

  // 1. @effect/ui* pkg.pr.new snapshots
  const effectUiLatest = await fetchLatestEffectUiSha()
  const allDirect = [...Object.entries(deps), ...Object.entries(devDeps)]
  for (const [name, rawSpec] of allDirect) {
    if (typeof rawSpec !== "string") continue
    if (rawSpec.startsWith(pkgPrPrefix)) {
      const currentSha = rawSpec.slice(rawSpec.lastIndexOf("@") + 1)
      rows.push({
        pkg: name,
        current: currentSha,
        latest: effectUiLatest.sha,
        published: effectUiLatest.published,
        status: currentSha === effectUiLatest.sha ? "up-to-date" : "update available"
      })
      continue
    }
    const npm = await fetchNpmLatest(name)
    const normalized = stripRangePrefix(rawSpec)
    rows.push({
      pkg: name,
      current: rawSpec,
      latest: npm.latest,
      published: npm.published,
      status: normalized === npm.latest ? "up-to-date" : "update available"
    })
  }

  // 2. packageManager (pnpm)
  const packageManager = typeof pkgJson["packageManager"] === "string" ? pkgJson["packageManager"] : ""
  if (packageManager.startsWith("pnpm@")) {
    const currentPnpm = packageManager.slice("pnpm@".length)
    const npm = await fetchNpmLatest("pnpm")
    rows.push({
      pkg: "pnpm (packageManager)",
      current: currentPnpm,
      latest: npm.latest,
      published: npm.published,
      status: currentPnpm === npm.latest ? "up-to-date" : "update available"
    })
  }

  // 3. pnpm-workspace.yaml overrides
  const overrides = parseWorkspaceOverrides(workspaceYaml)
  for (const [rawKey, rawVal] of overrides) {
    const alias = parseNpmAlias(rawVal)
    if (alias !== undefined) {
      const [aliasNpm, vanillaNpm] = await Promise.all([
        fetchNpmLatest(alias.npmName),
        rawKey.startsWith("vite") ? fetchNpmLatest("vite") : Promise.resolve(undefined)
      ])
      const heldNote =
        vanillaNpm !== undefined && vanillaNpm.latest !== aliasNpm.latest
          ? `up-to-date (held on vite-plus-core; vanilla vite is ${vanillaNpm.latest})`
          : alias.version === aliasNpm.latest
            ? "up-to-date"
            : "update available"
      rows.push({
        pkg: `${rawKey} -> ${alias.npmName}`,
        current: alias.version,
        latest: aliasNpm.latest,
        published: aliasNpm.published,
        status: alias.version === aliasNpm.latest ? heldNote : "update available"
      })
      continue
    }

    const pkgName = normalizeOverrideName(rawKey)
    const npm = await fetchNpmLatest(pkgName)
    let status = rawVal === npm.latest ? "up-to-date" : "update available"
    if (
      status === "update available" &&
      (pkgName === "oxlint" || pkgName === "@oxlint/plugins" || pkgName === "tsrs")
    ) {
      status = "update available (check @effect/tsgo compatibility)"
    }
    rows.push({
      pkg: `${pkgName} (override)`,
      current: rawVal,
      latest: npm.latest,
      published: npm.published,
      status
    })
  }

  // 4. GitHub Actions in .github/workflows/ci.yml
  const actions = parseWorkflowActions(ciWorkflow)
  for (const [repo, currentRef] of actions) {
    const release = await fetchGithubLatestRelease(repo)
    rows.push({
      pkg: `${repo} (CI)`,
      current: currentRef,
      latest: release.tag,
      published: release.published,
      status: currentRef === release.tag ? "up-to-date" : "update available"
    })
  }

  printMarkdownTable(rows)
}

await main()
