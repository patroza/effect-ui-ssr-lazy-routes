// @vitest-environment node
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer, request, type Server as HttpServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Exit, Layer, Option, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { type Rpc as RpcDef, RpcClient, RpcClientError, type RpcGroup, RpcSerialization } from "effect/rpc"
import { afterAll, beforeAll, describe, expect, it } from "@effect/vitest"
import * as AnalyticsRpcs from "../src/analytics/domain/AnalyticsRpcs.ts"
import * as JsonString from "../src/lib/jsonString.ts"
import * as OrderRpcs from "../src/order/domain/OrderRpcs.ts"
import * as Pages from "../src/pages.ts"
import * as ProductRpcs from "../src/product/domain/ProductRpcs.ts"
import * as ApiError from "../src/rpc/domain/ApiError.ts"
import * as SearchRpcs from "../src/search/domain/SearchRpcs.ts"
import * as Handler from "../src/server/handler.ts"
import * as HttpResponseErrorGuard from "../src/server/httpResponseErrorGuard.ts"
import * as Rpc from "../src/server/rpc.ts"
import * as WarehouseRpcs from "../src/warehouse/domain/WarehouseRpcs.ts"

interface Reply {
  readonly status: number
  readonly headers: Record<string, string | ReadonlyArray<string> | undefined>
  readonly body: string
}

const secret = "TOP-SECRET-OUTSIDE-THE-CLIENT-DIR"
const scriptText = "export const chunk = 1\n"

let root: string
let server: HttpServer
let dev: HttpServer
let appServer: Handler.ManagedNodeHandler
let devAppServer: Handler.ManagedNodeHandler
let port: number
let devPort: number

const listen = async (managed: Handler.ManagedNodeHandler): Promise<[HttpServer, number]> => {
  const instance = createServer(managed.handler)
  await new Promise<void>((resolve) => instance.listen(0, "127.0.0.1", resolve))
  const address = instance.address()
  if (typeof address !== "object" || address === null) throw new Error("no address")
  return [instance, address.port]
}

const assetsFor = () => ({ scripts: [], modulePreloads: [], stylesheets: [] })

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "server-test-"))
  const clientDir = join(root, "client")
  mkdirSync(join(clientDir, "assets"), { recursive: true })
  mkdirSync(join(clientDir, ".vite"), { recursive: true })
  writeFileSync(join(clientDir, "assets", "app-abc123.js"), scriptText)
  writeFileSync(join(clientDir, "robots.txt"), "User-agent: *\n")
  writeFileSync(join(clientDir, ".vite", "manifest.json"), '{"manifest":"private"}')
  writeFileSync(join(root, "secret.txt"), secret)
  appServer = await Handler.createAppServer({ clientDir, assetsFor })
  devAppServer = await Handler.createAppServer({ assetsFor })
  ;[server, port] = await listen(appServer)
  ;[dev, devPort] = await listen(devAppServer)
  // Preload lazy page modules so Vitest's cold on-demand transform does not race the 1s SSR budget on the first GET.
  await Promise.all(Object.values(Pages.pages).map((page) => page.preload()))
})

afterAll(async () => {
  await Promise.all([
    ...[server, dev].map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    appServer.dispose(),
    devAppServer.dispose()
  ])
  rmSync(root, { recursive: true, force: true })
})

/** A raw request: the path goes on the wire exactly as written (`fetch` would normalise `..` away). */
const raw = (path: string, method = "GET", target = port): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: target, path, method }, (res) => {
      const chunks: Array<Buffer> = []
      res.on("data", (chunk: Buffer) => chunks.push(chunk))
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
      )
    })
    req.on("error", reject)
    req.end()
  })

const runRpc = <Rpcs extends RpcDef.Any, A, E>(
  group: RpcGroup.RpcGroup<Rpcs>,
  path: string,
  fn: (client: RpcClient.RpcClient<Rpcs, RpcClientError.RpcClientError>) => Effect.Effect<A, E>,
  target = port
) =>
  Effect.gen(function* () {
    const client = yield* RpcClient.make(group)
    return yield* fn(client)
  }).pipe(
    Effect.scoped,
    Effect.provide(
      RpcClient.layerProtocolHttp({ url: `http://127.0.0.1:${target}${path}` }).pipe(
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(FetchHttpClient.layer)
      )
    )
  )

describe("static files", () => {
  it("serves a hashed asset with an immutable cache header and the security headers", async () => {
    const reply = await raw("/assets/app-abc123.js")
    expect(reply.status).toBe(200)
    expect(reply.body).toBe(scriptText)
    expect(reply.headers["content-type"]).toBe("text/javascript; charset=utf-8")
    expect(reply.headers["cache-control"]).toBe("public, max-age=31536000, immutable")
    expect(reply.headers["x-content-type-options"]).toBe("nosniff")
    expect(reply.headers["content-security-policy"]).toBe(Handler.contentSecurityPolicy)
  })

  it("does not cache other files forever and serves .txt as text/plain", async () => {
    const reply = await raw("/robots.txt")
    expect(reply.status).toBe(200)
    expect(reply.headers["content-type"]).toBe("text/plain; charset=utf-8")
    expect(reply.headers["cache-control"]).toBe("no-cache")
  })

  it("answers HEAD for a file with its length and no body", async () => {
    const reply = await raw("/assets/app-abc123.js", "HEAD")
    expect(reply.status).toBe(200)
    expect(reply.headers["content-length"]).toBe(String(Buffer.byteLength(scriptText)))
    expect(reply.body).toBe("")
  })

  it("falls through to the NotFound page for a missing file", async () => {
    const reply = await raw("/assets/missing.js")
    expect(reply.status).toBe(404)
    expect(reply.body).toContain("Page not found")
  })

  it.each([
    "/../secret.txt",
    "/%2e%2e/secret.txt",
    "/..%2fsecret.txt",
    "/%2e%2e%2fsecret.txt",
    "/assets/../../secret.txt"
  ])("never serves a file outside the client dir (%s)", async (path) => {
    const reply = await raw(path)
    expect([400, 404]).toContain(reply.status)
    expect(reply.body).not.toContain(secret)
  })

  it.each([
    "/.vite/manifest.json",
    "/.VITE/manifest.json",
    "/.Vite/manifest.json",
    "/%2Evite/manifest.json",
    "/assets/.hidden"
  ])("never serves a dotfile path (%s)", async (path) => {
    const reply = await raw(path)
    expect([400, 404]).toContain(reply.status)
    expect(reply.body).not.toContain("private")
  })
})

describe("malformed URLs are the client's fault, never a 500", () => {
  it.each(["/%E0%A4%A", "/products/%E0%A4%A", "/products/%E0%A4%A?q=1", "/assets/%E0%A4%A"])(
    "answers 400 for %s",
    async (path) => {
      const reply = await raw(path)
      expect(reply.status).toBe(400)
      expect(reply.body).toBe("Bad Request")
    }
  )

  it("answers 400 for a request target the URL parser rejects", async () => {
    const reply = await raw("//")
    expect(reply.status).toBe(400)
  })
})

describe("methods", () => {
  it("answers 405 with Allow for POST on non-RPC routes", async () => {
    const reply = await raw("/", "POST")
    expect(reply.status).toBe(405)
    expect(reply.headers["allow"]).toBe("GET, HEAD")
  })

  it("answers HEAD with the GET's content-length and an empty body", async () => {
    const get = await raw("/products")
    const head = await raw("/products", "HEAD")
    expect(head.status).toBe(200)
    expect(Number(head.headers["content-length"])).toBeGreaterThan(0)
    expect(head.headers["content-length"]).toBe(String(Buffer.byteLength(get.body)))
    expect(head.body).toBe("")
  })

  it("counts bytes, not characters, in content-length", async () => {
    const get = await raw("/analytics")
    expect(get.status).toBe(200)
    expect(get.headers["content-length"]).toBe(String(Buffer.byteLength(get.body)))
  })
})

describe("canonical URLs", () => {
  it("301s a trailing slash to the canonical path", async () => {
    const reply = await raw("/products/")
    expect(reply.status).toBe(301)
    expect(reply.headers["location"]).toBe("/products")
  })

  it("302s a URL whose search params were dropped as invalid", async () => {
    const reply = await raw("/products?q=a&q=b")
    expect(reply.status).toBe(302)
    expect(reply.headers["location"]).toBe("/products")
  })

  it("does not redirect a canonical URL", async () => {
    const reply = await raw("/products?q=mug")
    expect(reply.status).toBe(200)
    expect(reply.headers["location"]).toBeUndefined()
  })

  it.each(["//evil.com/", "/%2F%2Fevil.com/", "/.//evil.com/", "/a/..//evil.com/"])(
    "never open-redirects for %s",
    async (path) => {
      const reply = await raw(path)
      expect([400, 404]).toContain(reply.status)
      expect(reply.headers["location"]).toBeUndefined()
    }
  )
})

describe("pages", () => {
  it("renders a page with the security headers", async () => {
    const reply = await raw("/products/42")
    expect(reply.status).toBe(200)
    expect(reply.body).toContain("Field notebook")
    expect(reply.headers["x-content-type-options"]).toBe("nosniff")
    expect(reply.headers["content-security-policy"]).toBe(Handler.contentSecurityPolicy)
    expect(reply.headers["vary"]).toBe("Cookie")
  })

  it("answers 404 for an unknown product, derived from the rendered page", async () => {
    const reply = await raw("/products/999")
    expect(reply.status).toBe(404)
    expect(reply.body).toContain("Unknown product")
  })

  it("answers favicon requests with 204 when no favicon.ico exists, and serves it when present", async () => {
    expect((await raw("/favicon.ico")).status).toBe(204)

    const withFavicon = join(root, "client-with-favicon")
    mkdirSync(withFavicon, { recursive: true })
    writeFileSync(join(withFavicon, "favicon.ico"), "ICO")
    const faviconApp = await Handler.createAppServer({ clientDir: withFavicon, assetsFor })
    const [faviconServer, faviconPort] = await listen(faviconApp)
    try {
      const reply = await raw("/favicon.ico", "GET", faviconPort)
      expect(reply.status).toBe(200)
      expect(reply.headers["content-type"]).toBe("image/x-icon")
      expect(reply.body).toBe("ICO")
    } finally {
      faviconServer.closeAllConnections()
      await new Promise<void>((resolve) => faviconServer.close(() => resolve()))
      await faviconApp.dispose()
    }
  })

  it("the dev handler (no clientDir) sends nosniff but no Content-Security-Policy", async () => {
    const reply = await raw("/", "GET", devPort)
    expect(reply.status).toBe(200)
    expect(reply.headers["x-content-type-options"]).toBe("nosniff")
    expect(reply.headers["content-security-policy"]).toBeUndefined()
  })
})

describe("Effect RPC over HTTP (POST /rpc/{search,product,analytics})", () => {
  it.live("serves searchProducts and getAnalytics over their dedicated per-group HTTP routes", () =>
    Effect.gen(function* () {
      const products = yield* runRpc(SearchRpcs.SearchRpcs, "/rpc/search", (client) =>
        client.searchProducts({ q: "mug" })
      )
      expect(products).toHaveLength(1)
      expect(products[0]?.name).toBe("Enamel camp mug")
      expect(products[0]?.bookmarked).toBe(false)

      const revenue = yield* runRpc(AnalyticsRpcs.AnalyticsRpcs, "/rpc/analytics", (client) =>
        client.getAnalytics({ metric: "revenue" })
      )
      expect(revenue).toHaveLength(12)
      expect(revenue.reduce((sum, point) => sum + point.value, 0)).toBe(237500)

      const orders = yield* runRpc(AnalyticsRpcs.AnalyticsRpcs, "/rpc/analytics", (client) =>
        client.getAnalytics({ metric: "orders" })
      )
      expect(orders.reduce((sum, point) => sum + point.value, 0)).toBe(5664)
    })
  )

  it.live("persists bookmarkProduct mutations across subsequent RPC reads and in-process SSR renders", () =>
    Effect.gen(function* () {
      const before = yield* runRpc(ProductRpcs.ProductRpcs, "/rpc/product", (client) => client.getProduct({ id: "42" }))
      expect(Option.isSome(before)).toBe(true)
      if (Option.isSome(before)) {
        expect(before.value.name).toBe("Field notebook")
        expect(before.value.bookmarked).toBe(false)
      }

      yield* runRpc(ProductRpcs.ProductRpcs, "/rpc/product", (client) => client.bookmarkProduct({ id: "42" }))

      const after = yield* runRpc(ProductRpcs.ProductRpcs, "/rpc/product", (client) => client.getProduct({ id: "42" }))
      expect(Option.isSome(after)).toBe(true)
      if (Option.isSome(after)) {
        expect(after.value.bookmarked).toBe(true)
      }

      // In-process SSR reads from the same server store layer instance.
      const ssrAfter = yield* Effect.promise(() => raw("/products/42"))
      expect(ssrAfter.status).toBe(200)
      expect(ssrAfter.body).toContain("Bookmarked ✓")
    })
  )

  it.live("returns None for an unknown product and fails bookmarkProduct with typed ApiError", () =>
    Effect.gen(function* () {
      const missing = yield* runRpc(ProductRpcs.ProductRpcs, "/rpc/product", (client) =>
        client.getProduct({ id: "999" })
      )
      expect(Option.isNone(missing)).toBe(true)

      const exit = yield* runRpc(ProductRpcs.ProductRpcs, "/rpc/product", (client) =>
        Effect.exit(client.bookmarkProduct({ id: "999" }))
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(String(exit.cause)).toContain('Product "999" not found')
      }
    })
  )

  it("applies security headers to POST /rpc/* responses and handles query strings and non-POST methods cleanly", async () => {
    const response = await fetch(`http://127.0.0.1:${port}/rpc/product?x=1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ _tag: "Request", id: "1", tag: "getProduct", payload: { id: "42" }, headers: [] })
    })
    expect(response.status).toBe(200)
    expect(response.headers.get("x-content-type-options")).toBe("nosniff")
    expect(response.headers.get("content-security-policy")).toBe(Handler.contentSecurityPolicy)
    expect(await response.text()).toContain("Field notebook")

    for (const rpcPath of Rpc.RPC_PATHS) {
      for (const method of ["GET", "HEAD", "PUT"]) {
        const disallowed = await raw(rpcPath, method)
        expect(disallowed.status, `${method} ${rpcPath}`).toBe(405)
        expect(disallowed.headers["allow"], `${method} ${rpcPath}`).toBe("POST")
      }
    }

    for (const path of ["/rpc", "/./rpc/product", "/a/../rpc/search", "/rpc/analytics/.", "/%2e/rpc/product"]) {
      const nonCanonical = await raw(path, "POST")
      expect(nonCanonical.status, `POST ${path}`).toBe(405)
      expect(nonCanonical.headers["allow"], `POST ${path}`).toBe("GET, HEAD")
    }
  })

  it.effect("handles repeated in-process RPC calls cleanly via InProcessRpcClientLayer", () =>
    Effect.gen(function* () {
      const products: Array<string> = []
      for (let index = 0; index < 20; index++) {
        const product = yield* Effect.gen(function* () {
          const client = yield* RpcClient.make(ProductRpcs.ProductRpcs)
          return yield* client.getProduct({ id: "42" })
        }).pipe(Effect.scoped, Effect.provide(RpcClient.layerProtocolHttp({ url: "/rpc/product" })))
        if (Option.isSome(product)) products.push(product.value.name)
      }

      expect(products).toHaveLength(20)
      expect(products.every((name) => name === "Field notebook")).toBe(true)
    }).pipe(
      Effect.provide(
        Rpc.InProcessRpcClientLayer.pipe(
          Layer.provide(Rpc.HandlersLayer.pipe(Layer.provide(Layer.fresh(Rpc.ServerStoresLayer))))
        )
      )
    )
  )

  it.live("round-trips ApiError (with and without optional cause) and RpcClientError through JSON codecs", () =>
    Effect.gen(function* () {
      const apiErrorCodec = JsonString.jsonString(ApiError.ApiError)
      const encodeApiError = Schema.encodeEffect(apiErrorCodec)
      const decodeApiError = Schema.decodeEffect(apiErrorCodec)
      const plain = new ApiError.ApiError({ message: "not found" })
      const decodedPlain = yield* decodeApiError(yield* encodeApiError(plain))
      expect(decodedPlain._tag).toBe("ApiError")
      expect(decodedPlain.message).toBe("not found")
      expect(decodedPlain.cause).toBeUndefined()

      const withCause = new ApiError.ApiError({ message: "upstream failed", cause: new Error("connection reset") })
      const decodedWithCause = yield* decodeApiError(yield* encodeApiError(withCause))
      expect(decodedWithCause._tag).toBe("ApiError")
      expect(decodedWithCause.message).toBe("upstream failed")
      expect(decodedWithCause.cause).toBeInstanceOf(Error)
      expect(decodedWithCause.cause instanceof Error ? decodedWithCause.cause.message : "").toBe("connection reset")

      // Real HTTP transport failure flows straight through as RpcClientError and round-trips through JSON.
      const exit = yield* runRpc(ProductRpcs.ProductRpcs, "/not-an-rpc-endpoint", (client) =>
        Effect.exit(client.getProduct({ id: "42" }))
      )
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const failure = exit.cause.reasons[0]
        expect(failure?._tag).toBe("Fail")
        if (failure?._tag === "Fail") {
          expect(failure.error._tag).toBe("RpcClientError")
          const rpcErrorCodec = JsonString.jsonString(RpcClientError.RpcClientError)
          const encodeRpcError = Schema.encodeEffect(rpcErrorCodec)
          const decodeRpcError = Schema.decodeEffect(rpcErrorCodec)
          const roundTripped = yield* decodeRpcError(yield* encodeRpcError(failure.error))
          expect(roundTripped._tag).toBe("RpcClientError")
          expect(roundTripped.message).toBe(failure.error.message)
          expect(roundTripped.message).toContain("Error decoding HTTP response")
        }
      }
    })
  )

  it.live("serves POST /rpc/order (checkOrderCode, validatePromoCode, submitOrder + OrderValidationError)", () =>
    Effect.gen(function* () {
      const taken = yield* runRpc(OrderRpcs.OrderRpcs, "/rpc/order", (client) =>
        client.checkOrderCode({ code: "taken-code" })
      )
      expect(taken.available).toBe(false)
      expect(taken.suggestion).toBe("taken-code-2")

      const promo = yield* runRpc(OrderRpcs.OrderRpcs, "/rpc/order", (client) =>
        client.validatePromoCode({ code: "STUDIO15" })
      )
      expect(promo).toEqual({ valid: true, discountPercent: 15, description: "15% studio discount" })

      const receipt = yield* runRpc(OrderRpcs.OrderRpcs, "/rpc/order", (client) =>
        client.submitOrder({
          order: {
            projectCode: "http-order-1",
            contactEmail: "buyer@studio.test",
            promoCode: "STUDIO15",
            billing: { _tag: "Card", cardholderName: "Ada Lovelace", billingZip: "94107" },
            items: [{ id: "line-1", sku: "MUG-01", quantity: 2, unitPriceDollars: 50 }],
            expedited: false,
            deliveryNote: "",
            acceptTerms: true
          }
        })
      )
      expect(receipt.orderId).toBe("ORD-0001")
      expect(receipt.projectCode).toBe("http-order-1")
      expect(receipt.totalCents).toBe(8500)

      const duplicate = yield* runRpc(OrderRpcs.OrderRpcs, "/rpc/order", (client) =>
        Effect.exit(
          client.submitOrder({
            order: {
              projectCode: "http-order-1",
              contactEmail: "buyer@studio.test",
              promoCode: "",
              billing: { _tag: "Card", cardholderName: "Ada Lovelace", billingZip: "94107" },
              items: [{ id: "line-1", sku: "MUG-01", quantity: 1, unitPriceDollars: 20 }],
              expedited: false,
              deliveryNote: "",
              acceptTerms: true
            }
          })
        )
      )
      expect(Exit.isFailure(duplicate)).toBe(true)
      if (Exit.isFailure(duplicate)) {
        const reason = duplicate.cause.reasons[0]
        expect(reason?._tag).toBe("Fail")
        if (reason?._tag === "Fail") {
          expect(reason.error._tag).toBe("OrderValidationError")
        }
      }
    })
  )

  it("handles POST /locale cookie switching, open-redirect blocking, and localized SSR + RPC headers", async () => {
    const switchRes = await fetch(`http://127.0.0.1:${port}/locale`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "locale=de&next=/warehouse",
      redirect: "manual"
    })
    expect(switchRes.status).toBe(303)
    expect(switchRes.headers.get("location")).toBe("/warehouse")
    expect(switchRes.headers.get("set-cookie")).toContain("locale=de")

    for (const unsafeNext of ["//evil.com/", "/%09/evil.com", "/\t/evil.com"]) {
      const openRedirect = await fetch(`http://127.0.0.1:${port}/locale`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `locale=de&next=${encodeURIComponent(unsafeNext)}`,
        redirect: "manual"
      })
      expect(openRedirect.status, unsafeNext).toBe(303)
      expect(openRedirect.headers.get("location"), unsafeNext).toBe("/")
    }

    const ssrDe = await fetch(`http://127.0.0.1:${port}/warehouse`, {
      headers: { cookie: "locale=de" }
    })
    const htmlDe = await ssrDe.text()
    expect(ssrDe.status).toBe(200)
    expect(htmlDe).toContain('lang="de"')
    expect(htmlDe).toContain('data-i18n-chunk="SENTINEL:i18n-de"')
    expect(htmlDe).toContain("Lager-Command-Konsole")
    expect(htmlDe).toContain("Rollenprüfung")

    // Reverse state: switch DE -> EN via POST /locale and verify English SSR is restored.
    const switchBackRes = await fetch(`http://127.0.0.1:${port}/locale`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "locale=en&next=/warehouse",
      redirect: "manual"
    })
    expect(switchBackRes.status).toBe(303)
    expect(switchBackRes.headers.get("location")).toBe("/warehouse")
    expect(switchBackRes.headers.get("set-cookie")).toContain("locale=en")

    const ssrEn = await fetch(`http://127.0.0.1:${port}/warehouse`, {
      headers: { cookie: "locale=en" }
    })
    const htmlEn = await ssrEn.text()
    expect(ssrEn.status).toBe(200)
    expect(htmlEn).toContain('lang="en"')
    expect(htmlEn).toContain('data-i18n-chunk="SENTINEL:i18n-en"')
    expect(htmlEn).toContain("Warehouse Command Console")
    expect(htmlEn).toContain("Caster inspection")

    // Cookie takes precedence over default browser Accept-Language on RPC calls.
    const statusPayload = JSON.stringify({
      _tag: "Request",
      id: "1",
      tag: "getStatus",
      payload: { mode: "ok" },
      headers: []
    })
    const cookieWinsRpc = await fetch(`http://127.0.0.1:${port}/rpc/status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "locale=de",
        "accept-language": "en-US,en;q=0.9"
      },
      body: statusPayload
    })
    expect(cookieWinsRpc.status).toBe(200)
    expect(await cookieWinsRpc.text()).toContain("Alle Dienste betriebsbereit")

    // Explicit x-app-locale isolates open tabs from cookie switches in other tabs;
    // unsupported values fall through to the locale cookie.
    const explicitEnOverCookieDe = await fetch(`http://127.0.0.1:${port}/rpc/status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-app-locale": "en",
        cookie: "locale=de"
      },
      body: statusPayload
    })
    expect(explicitEnOverCookieDe.status).toBe(200)
    expect(await explicitEnOverCookieDe.text()).toContain("All services healthy")

    const explicitDeOverCookieEn = await fetch(`http://127.0.0.1:${port}/rpc/status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-app-locale": "de",
        cookie: "locale=en"
      },
      body: statusPayload
    })
    expect(explicitDeOverCookieEn.status).toBe(200)
    expect(await explicitDeOverCookieEn.text()).toContain("Alle Dienste betriebsbereit")

    const unknownHeaderFallsThroughToCookie = await fetch(`http://127.0.0.1:${port}/rpc/status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-app-locale": "fr",
        cookie: "locale=de"
      },
      body: statusPayload
    })
    expect(unknownHeaderFallsThroughToCookie.status).toBe(200)
    expect(await unknownHeaderFallsThroughToCookie.text()).toContain("Alle Dienste betriebsbereit")

    // RFC 9110 Accept-Language q-value parsing when no locale cookie is present.
    const frThenDeRpc = await fetch(`http://127.0.0.1:${port}/rpc/status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept-language": "fr,de;q=0.9"
      },
      body: statusPayload
    })
    expect(frThenDeRpc.status).toBe(200)
    expect(await frThenDeRpc.text()).toContain("Alle Dienste betriebsbereit")

    const deZeroQEnRpc = await fetch(`http://127.0.0.1:${port}/rpc/status`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept-language": "de;q=0,en;q=0.5"
      },
      body: statusPayload
    })
    expect(deZeroQEnRpc.status).toBe(200)
    expect(await deZeroQEnRpc.text()).toContain("All services healthy")

    const deOrderRes = await fetch(`http://127.0.0.1:${port}/rpc/order`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "accept-language": "de-DE,de;q=0.9"
      },
      body: JSON.stringify({
        _tag: "Request",
        id: "1",
        tag: "submitOrder",
        payload: {
          order: {
            projectCode: "race-conflict",
            contactEmail: "buyer@studio.test",
            promoCode: "",
            billing: { _tag: "Card", cardholderName: "Ada Lovelace", billingZip: "94107" },
            items: [{ id: "line-1", sku: "MUG-01", quantity: 1, unitPriceDollars: 20 }],
            expedited: false,
            deliveryNote: "",
            acceptTerms: true
          }
        },
        headers: []
      })
    })
    expect(deOrderRes.status).toBe(200)
    expect(await deOrderRes.text()).toContain("wurde vor Abschluss vergeben")
  })

  it.live("serves POST /rpc/warehouse (getWarehouseCarts, preflightDispatchCart, CartInUseError)", () =>
    Effect.gen(function* () {
      const carts = yield* runRpc(WarehouseRpcs.WarehouseRpcs, "/rpc/warehouse", (client) => client.getWarehouseCarts())
      expect(carts).toHaveLength(4)

      const preflight = yield* runRpc(WarehouseRpcs.WarehouseRpcs, "/rpc/warehouse", (client) =>
        client.preflightDispatchCart({ cartId: "cart-101", simulateConflict: false, simulateExpired: false })
      )
      expect(preflight.cartCode).toBe("CART-101")
      expect(preflight.warningCount).toBe(0)

      const inUse = yield* runRpc(WarehouseRpcs.WarehouseRpcs, "/rpc/warehouse", (client) =>
        Effect.exit(client.preflightReleaseCart({ cartId: "cart-204", simulateExpired: false }))
      )
      expect(Exit.isFailure(inUse)).toBe(true)
      if (Exit.isFailure(inUse)) {
        const reason = inUse.cause.reasons[0]
        expect(reason?._tag).toBe("Fail")
        if (reason?._tag === "Fail") {
          expect(reason.error._tag).toBe("CartInUseError")
        }
      }
    })
  )
})

describe("guardHttpResponseWriteErrors", () => {
  it("attaches error listeners to request responses and upgrade sockets", () => {
    const errors: Array<unknown> = []
    const server = HttpResponseErrorGuard.guardHttpResponseWriteErrors(createServer(), (error) => {
      errors.push(error)
    })

    const request = new EventEmitter()
    const response = new EventEmitter()
    server.emit("request", request, response)
    const responseError = new Error("write EPIPE")
    expect(() => response.emit("error", responseError)).not.toThrow()

    const upgradeRequest = new EventEmitter()
    const socket = new EventEmitter()
    server.emit("upgrade", upgradeRequest, socket)
    const socketError = new Error("read ECONNRESET")
    expect(() => socket.emit("error", socketError)).not.toThrow()

    expect(errors).toEqual([responseError, socketError])
  })

  it("swallows stream write errors even when no onError callback is passed", () => {
    const server = HttpResponseErrorGuard.guardHttpResponseWriteErrors(createServer())
    const response = new EventEmitter()
    const socket = new EventEmitter()

    server.emit("request", new EventEmitter(), response)
    server.emit("upgrade", new EventEmitter(), socket)

    expect(() => response.emit("error", new Error("ERR_STREAM_DESTROYED"))).not.toThrow()
    expect(() => socket.emit("error", new Error("EPIPE"))).not.toThrow()
  })
})
