import { describe, expect, it } from "@effect/vitest"
import * as Compiler from "../scripts/tsrx-effect-ui/compiler.ts"
import * as Typecheck from "../scripts/tsrx-effect-ui/typecheck.ts"

describe("tsrx-effect-ui compiler", () => {
  it("compiles intrinsic elements, attributes, key, events, and zero runtime imports", () => {
    const source = `
import type { Html } from "@effect/ui/html"
export const view = (h: Html.H<"Clicked">, busy: boolean) => @{
  const label = "Save"
  <section key="card" id="main-card" class="stack" data-page-chunk="X" aria-busy={String(busy)}>
    <button onClick={() => "Clicked"} on:dblclick={() => "Clicked"} disabled={busy}>{label}</button>
  </section>
}
`
    const { code } = Compiler.compileTsrxToEffectUi(source, "sample.tsrx")

    expect(code).not.toContain("@tsrx/")
    expect(code).toContain(
      'h.section.key("card").id("main-card").class("stack").attr("data-page-chunk", "X").attr("aria-busy", String(busy))'
    )
    expect(code).toContain(
      'h.button.on("click", () => "Clicked").on("dblclick", () => "Clicked").disabled(busy).children(label)'
    )
    expect(code).toContain('const label = "Save"\nreturn h.section')
  })

  it("compiles @if / @else if / @else into typed ternary branches", () => {
    const source = `
import type { Html } from "@effect/ui/html"
export const view = (h: Html.H<never>, state: "loading" | "error" | "ok") => @{
  @if (state === "loading") {
    <p>Loading</p>
  } @else if (state === "error") {
    <p class="error">Failed</p>
  } @else {
    <div>Ready</div>
  }
}
`
    const { code } = Compiler.compileTsrxToEffectUi(source, "if.tsrx")

    expect(code).toContain('state === "loading" ? h.p.children("Loading")')
    expect(code).toContain('state === "error" ? h.p.class("error").children("Failed")')
    expect(code).toContain('h.div.children("Ready")')
  })

  it("compiles @for with key + @empty and injects implicit .key(...) on the item element", () => {
    const source = `
import type { Html } from "@effect/ui/html"
export const view = (h: Html.H<never>, items: ReadonlyArray<{ readonly id: string; readonly name: string }>) => @{
  <ul>
    @for (const item of items; index i; key item.id) {
      <li>{item.name}</li>
    } @empty {
      <li data-testid="empty">None</li>
    }
  </ul>
}
`
    const { code } = Compiler.compileTsrxToEffectUi(source, "for.tsrx")

    expect(code).toContain("const tsrxItems = Array.from(items)")
    expect(code).toContain('tsrxItems.length === 0 ? h.li.attr("data-testid", "empty").children("None")')
    expect(code).toContain("tsrxItems.map((item, i) => h.li.key(item.id).children(item.name))")
  })

  it("passes strict effect-tsgo typecheck on valid .tsrx and preserves Effect R requirements", () => {
    const source = `
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { Context } from "effect"

class ThemeService extends (null as unknown as Context.ServiceClass<ThemeService, "ThemeService", { readonly name: string }>) {}

type Msg = { readonly _tag: "Clicked" }

export const renderWithRequirement = (
  h: Html.H<Msg>,
  child: View.Content<Msg, ThemeService>
): View.Content<Msg, ThemeService> => @{
  <section class="stack">
    <button onClick={() => ({ _tag: "Clicked" } as const)}>Go</button>
    {child}
  </section>
}
`
    const result = Typecheck.typecheckIsolatedTsrx("probe-valid", source)
    expect(result.ok, result.output).toBe(true)
  })

  it("rejects invalid HTML tags during effect-tsgo typecheck", () => {
    const source = `
import type { Html } from "@effect/ui/html"
export const badTag = (h: Html.H<never>) => @{
  <divv>Not a real HTML tag</divv>
}
`
    const result = Typecheck.typecheckIsolatedTsrx("probe-bad-tag", source)
    expect(result.ok).toBe(false)
    expect(result.output).toContain("divv")
  })

  it("rejects invalid attributes during effect-tsgo typecheck", () => {
    const source = `
import type { Html } from "@effect/ui/html"
export const badAttr = (h: Html.H<never>) => @{
  <div aria-busy={123}>Wrong attr type</div>
}
`
    const result = Typecheck.typecheckIsolatedTsrx("probe-bad-attr", source)
    expect(result.ok).toBe(false)
    expect(result.output).toContain("number")
  })

  it("rejects wrong Msg type on event handlers during effect-tsgo typecheck", () => {
    const source = `
import type { Html } from "@effect/ui/html"
type PageMsg = { readonly _tag: "Allowed" }
export const badMsg = (h: Html.H<PageMsg>) => @{
  <button onClick={() => ({ _tag: "Forbidden" } as const)}>Click</button>
}
`
    const result = Typecheck.typecheckIsolatedTsrx("probe-bad-msg", source)
    expect(result.ok).toBe(false)
    expect(result.output).toContain("Forbidden")
  })
})
