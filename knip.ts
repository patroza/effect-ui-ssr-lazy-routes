import type { KnipConfig } from "knip"
import * as Compiler from "./scripts/tsrx-effect-ui/compiler.ts"

const config: KnipConfig = {
  entry: ["src/server/serve.ts"],
  project: ["src/**/*.{ts,tsx,tsrx,css}", "scripts/**/*.{ts,mjs}", "test/**/*.ts", "config/**/*.mjs"],
  // Arbitrary-extension `.d.tsrx.ts` files provide static module types for `allowArbitraryExtensions`
  // while Vite + Knip compile the sibling `.tsrx` source directly.
  ignore: ["**/*.d.tsrx.ts"],
  compilers: {
    tsrx: (text, filename) => Compiler.compileTsrxToEffectUi(text, filename).code
  },
  rules: {
    types: "off",
    nsTypes: "off"
  }
}

export default config
