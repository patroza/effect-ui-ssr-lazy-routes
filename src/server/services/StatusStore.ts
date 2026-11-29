import { Context, Effect, Layer, Ref } from "effect"
import type * as I18n from "../../i18n/I18n.ts"
import * as ApiError from "../../rpc/domain/ApiError.ts"
import type * as Status from "../../status/domain/Status.ts"
import type * as RenderPhase from "../renderPhase.ts"

interface StatusState {
  readonly revision: number
  readonly flakyAttempts: number
}

const servicesByLocale: Readonly<Record<I18n.AppLocale, ReadonlyArray<Status.ServiceCheck>>> = {
  en: [
    { name: "Catalog RPC", healthy: true, latencyMs: 12 },
    { name: "SSR Renderer", healthy: true, latencyMs: 8 },
    { name: "Query Cache", healthy: true, latencyMs: 2 }
  ],
  de: [
    { name: "Katalog-RPC", healthy: true, latencyMs: 12 },
    { name: "SSR-Renderer", healthy: true, latencyMs: 8 },
    { name: "Abfrage-Cache", healthy: true, latencyMs: 2 }
  ]
}

/**
 * `Ref`-backed demo status store for `/status` and `POST /rpc/status`.
 * Supports deterministic SSR failure (`fail-ssr`), SSR failure with browser
 * recovery (`fail-ssr-recover`), and SSR-success -> client-refresh failure +
 * retry recovery (`fail-refresh`) without module-level mutable state.
 */
export class StatusStore extends Context.Service<StatusStore>()(
  "effect-ui-ssr-lazy-routes/server/services/StatusStore",
  {
    make: Effect.gen(function* () {
      const stateRef = yield* Ref.make<StatusState>({ revision: 0, flakyAttempts: 0 })

      const check = Effect.fn("StatusStore.check")(function* (
        mode: Status.StatusMode,
        locale: I18n.AppLocale = "en",
        phase: RenderPhase.Phase = "csr"
      ) {
        if (mode === "fail-ssr") {
          return yield* new ApiError.ApiError({
            message:
              locale === "de" ? "Status-Backend während SSR nicht verfügbar" : "Status backend unavailable during SSR"
          })
        }
        if (mode === "fail-ssr-recover" && phase === "ssr") {
          return yield* new ApiError.ApiError({
            message:
              locale === "de"
                ? "Status-Backend während SSR nicht verfügbar; im Browser erneut versuchen zum Wiederherstellen"
                : "Status backend unavailable during SSR; retry in browser to recover"
          })
        }
        const next = yield* Ref.updateAndGet(stateRef, (state) => {
          if (mode === "fail-refresh") {
            const flakyAttempts = state.flakyAttempts + 1
            const shouldFail = flakyAttempts % 2 === 0
            return {
              revision: shouldFail ? state.revision : state.revision + 1,
              flakyAttempts
            }
          }
          return {
            revision: state.revision + 1,
            flakyAttempts: state.flakyAttempts
          }
        })
        if (mode === "fail-refresh" && next.flakyAttempts % 2 === 0) {
          return yield* new ApiError.ApiError({
            message:
              locale === "de"
                ? "Client-Aktualisierung fehlgeschlagen: Zeitüberschreitung beim Upstream-Status"
                : "Client refresh failed: upstream status timeout"
          })
        }
        const note =
          mode === "fail-ssr-recover"
            ? locale === "de"
              ? "Nach SSR-Fehler im Browser wiederhergestellt"
              : "Recovered in browser after SSR failure"
            : mode === "fail-refresh"
              ? locale === "de"
                ? "SSR erfolgreich; auf Aktualisieren klicken, um einen Aktualisierungsfehler auszulösen"
                : "SSR succeeded; click Refresh to trigger a client refresh error"
              : locale === "de"
                ? "Alle Dienste betriebsbereit"
                : "All services healthy"
        return {
          revision: next.revision,
          mode,
          note,
          services: servicesByLocale[locale]
        } satisfies Status.SystemStatus
      })

      return { check } as const
    })
  }
) {
  static readonly layer = Layer.effect(this, this.make)
}
