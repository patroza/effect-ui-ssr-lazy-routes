import { Context, Effect, Option } from "effect"

/** Server-only execution phase distinguishing in-process SSR from HTTP/CSR RPC calls. */
export type Phase = "ssr" | "csr"

/**
 * Server-only Effect service provided during `Render.renderPageEffect` (`"ssr"`).
 * Never derived from any client-supplied HTTP header.
 */
export class RenderPhase extends Context.Service<RenderPhase, Phase>()(
  "effect-ui-ssr-lazy-routes/server/renderPhase"
) {}

/** Resolves the active render phase, defaulting to `"csr"` when absent. */
export const current: Effect.Effect<Phase> = Effect.map(
  Effect.serviceOption(RenderPhase),
  Option.getOrElse((): Phase => "csr")
)

/** Convenience boolean helper for SSR phase checks (defaults to `false` when absent). */
export const isSsr: Effect.Effect<boolean> = Effect.map(current, (phase) => phase === "ssr")
