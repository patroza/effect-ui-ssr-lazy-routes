import { transformWithOxc, type Plugin } from "vite-plus"
import * as Compiler from "./compiler.ts"

const stripQuery = (id: string): string => {
  const queryIndex = id.indexOf("?")
  return queryIndex === -1 ? id : id.slice(0, queryIndex)
}

/**
 * Minimal Vite plugin that compiles `.tsrx` modules directly to TypeScript targeting
 * `@effect/ui`'s `h.*` builder API (zero runtime wrapper), then strips TypeScript
 * syntax via Vite's built-in Oxc transform so dev, SSR, client build, and Vitest
 * all receive standard ESM JavaScript.
 */
export const tsrxEffectUiPlugin = (options: Compiler.CompileOptions = {}): Plugin => ({
  name: "tsrx-effect-ui",
  enforce: "pre",
  async transform(code, id) {
    const filePath = stripQuery(id)
    if (!filePath.endsWith(".tsrx")) return null
    const compiled = Compiler.compileTsrxToEffectUi(code, filePath, options)
    const stripped = await transformWithOxc(compiled.code, `${filePath}.ts`, { lang: "ts" })
    return {
      code: stripped.code,
      map: stripped.map
    }
  }
})
