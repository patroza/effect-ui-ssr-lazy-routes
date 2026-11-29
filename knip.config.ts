import type { KnipConfig } from "knip"
import vibelang from "vibelang/knip"

const config: KnipConfig = {
  entry: ["src/server/serve.ts"],
  project: ["src/**/*.{ts,tsx,vibe,css}", "scripts/**/*.{ts,mjs}", "test/**/*.ts", "config/**/*.mjs"],
  compilers: {
    vibe: vibelang
  },
  ignore: ["**/*.d.vibe.ts"],
  rules: {
    types: "off",
    nsTypes: "off"
  }
}

export default config
