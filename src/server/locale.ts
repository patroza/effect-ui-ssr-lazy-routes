import { Effect, Option } from "effect"
import { HttpServerRequest } from "effect/http"
import * as I18n from "../i18n/I18n.ts"

const parseExplicitAcceptLanguage = (raw: string | undefined): I18n.AppLocale | undefined => {
  if (raw === undefined) return undefined
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === "" || trimmed === "*") return undefined
  if (trimmed.startsWith("de")) return "de"
  if (trimmed.startsWith("en")) return "en"
  return undefined
}

const localeFromRequest = (req: HttpServerRequest.HttpServerRequest): I18n.AppLocale => {
  const fromHeader = parseExplicitAcceptLanguage(req.headers["accept-language"])
  if (fromHeader !== undefined) return fromHeader
  const cookieLocale = req.cookies["locale"]
  return cookieLocale !== undefined ? I18n.parseLocale(cookieLocale) : I18n.parseLocaleFromCookie(req.headers["cookie"])
}

/**
 * Resolves the active locale for an incoming RPC HTTP request:
 * explicit `Accept-Language` first (set by SSR and hydrated browser fetches),
 * else the `locale` cookie, else `"en"`.
 */
export const requestLocale: Effect.Effect<I18n.AppLocale> = Effect.map(
  Effect.serviceOption(HttpServerRequest.HttpServerRequest),
  Option.match({
    onNone: (): I18n.AppLocale => "en",
    onSome: localeFromRequest
  })
)
