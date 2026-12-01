# State Machines & Lifecycle Diagrams

This document captures the two non-trivial stateful lifecycles in this application using Mermaid `stateDiagram-v2`. Routing (`AppRoute` in [src/routes.ts](../src/routes.ts)) is intentionally omitted because it is already a declarative `Route.union`.

## 1. Warehouse Cart Lifecycle, 4-Step Dispatch & Session Recovery

The server cart lifecycle is enforced algebraically as a `Schema.TaggedUnion` in [src/server/services/WarehouseCartMachine.ts](../src/server/services/WarehouseCartMachine.ts) and executed atomically inside `Ref.modify` by [src/server/services/WarehouseStore.ts](../src/server/services/WarehouseStore.ts). On the client, [src/warehouse/WarehouseState.ts](../src/warehouse/WarehouseState.ts) orchestrates the 4-step dispatch stream and `SessionExpiredError` recovery without dropping in-flight drafts.

```mermaid
stateDiagram-v2
  [*] --> Free : "seed (cart-101, cart-102)"
  [*] --> InUse : "seed (cart-204, station non-null)"
  [*] --> Blocked : "seed (cart-309, reason non-null)"

  state "CartLifecycle (WarehouseCartMachine)" as CartLifecycle {
    Free --> Blocked : "Block (note >= 5 for damage/other)"
    Free --> Free : "Release (clears picks, value, warnings)"
    Free --> Free : "Unblock (no-op / conflict if spot-has-cart)"
    Free --> Dispatching : "PreflightDispatch ok"

    InUse --> Blocked : "Block (drops station)"
    InUse --> InUse : "Unblock / Preflight / Release / DispatchStep rejected"

    Blocked --> Free : "Unblock (drops reason & note)"
    Blocked --> Blocked : "Block (updates reason & note)"
    Blocked --> Blocked : "Preflight / Release / DispatchStep rejected"

    state "4-Step Dispatch Stream" as Dispatching {
      [*] --> Validate : "step 1/4 validate"
      Validate --> Reserve : "step 2/4 reserve (warnings => auditNote >= 5)"
      Reserve --> Print : "step 3/4 print"
      Print --> ErpCommit : "step 4/4 erp (re-validates status & auditNote)"
      ErpCommit --> [*] : "allocates BATCH-XXXX"
    }

    Dispatching --> Dispatched : "erp succeeded (lastBatchId non-null)"
    Dispatching --> Free : "Command.interrupt or pre-erp failure"

    Dispatched --> Blocked : "Block (retains lastBatchId)"
    Dispatched --> Free : "Unblock / Release (retains lastBatchId)"
    Dispatched --> Dispatching : "PreflightDispatch ok"
  }

  state "Session Recovery (WarehouseState)" as SessionRecovery {
    [*] --> ActiveAction : "Unblock / Block / Release / Dispatch"
    ActiveAction --> SessionPrompt : "SessionExpiredError (preserves draft & span)"
    SessionPrompt --> Refreshing : "ConfirmedSessionRefresh"
    SessionPrompt --> RecoveryFailed : "RequestedCloseSessionPrompt (clears sessionPrompt)"
    Refreshing --> ActiveAction : "SucceededSessionRefresh -> replay pending action"
    Refreshing --> RecoveryFailed : "FailedSessionRefresh (clears sessionPrompt)"
  }
```

### Key Invariants Verified in CI

- **Illegal states unrepresentable:** `Free` carries no `station`/`reason`/`note`; `InUse` requires non-null `station`; `Blocked` requires non-null `reason`; `Dispatched` requires non-null `lastBatchId` ([test/formal-warehouse-mbt.test.ts](../test/formal-warehouse-mbt.test.ts)).
- **Atomic TOCTOU protection:** All preflight and mutation checks run inside `Ref.modify` via `WarehouseCartMachine.stepCartMachine`; `Blocked` and `InUse` carts cannot be released or dispatched, and rejected dispatches never consume `BATCH-XXXX` sequence numbers.
- **Modal exclusivity & draft preservation:** When `sessionPrompt !== null`, all underlying dialogs close visually and ignore close requests until the session refresh resolves or is cancelled ([test/formal-state-explorer.test.ts](../test/formal-state-explorer.test.ts)).

---

## 2. SSR, Preload Gate, Hydration & `QueryResult` Boundary

Direct visits render full HTML on the server ([src/server/render.ts](../src/server/render.ts)), serialize models and settled `~query` entries into `#state`, preload the matched lazy route and active locale before hydrating ([src/browser/bootstrap.ts](../src/browser/bootstrap.ts)), and render queries through the flattened `QueryResult.read` boundary ([src/design/queryResult.ts](../src/design/queryResult.ts)).

```mermaid
stateDiagram-v2
  [*] --> ServerRouteResolve : "GET /path"

  state "SSR & Preload Gate" as SsrBoot {
    ServerRouteResolve --> HttpRejectOrRedirect : "400 invalid / 301-302 non-canonical"
    ServerRouteResolve --> ServerRender : "AppRoute.resolve ok"
    ServerRender --> HtmlAndState : "renderToHtml + #state (~query + models)"
    HtmlAndState --> PreloadGate : "browser boot()"
    PreloadGate --> Hydrate : "await preloadRoute(route) + preloadLocale(locale)"
    Hydrate --> Adopted : "HtmlHydrate.hydrateEffect (root.adopted, 0 refetches)"
  }

  Adopted --> QueryBoundary : "page reads QueryResult.read(h.queries.*)"

  state "QueryResult Boundary (src/design/queryResult.ts)" as QueryBoundary {
    [*] --> Initial : "cold CSR nav (no ~query seed)"
    [*] --> Ready : "SSR hydrated with settled ~query"
    [*] --> Failure : "SSR 503 failure (data-http-status 503)"

    Initial --> Ready : "RPC query succeeded"
    Initial --> Failure : "RPC query failed (no previousSuccess)"

    Failure --> Failure : "Retry clicked (waiting = true)"
    Failure --> Ready : "Retry succeeded"

    Ready --> ReadyRefreshing : "Query.invalidate / visibility / reconnect"
    ReadyRefreshing --> Ready : "refresh succeeded (fresh data)"
    ReadyRefreshing --> ReadyWithRefreshError : "Failure with previousSuccess (keeps stale data + refreshErrorBanner)"
    ReadyWithRefreshError --> ReadyRefreshing : "Retry refresh"
  }
```

### Key Invariants Verified in CI

- **Zero-flash hydration:** `preloadRoute` and `preloadLocale` always resolve before `HtmlHydrate.hydrateEffect`, so adopted DOM nodes match server nodes by identity (`toBe`) with `0` client refetches ([test/hydration.test.ts](../test/hydration.test.ts)).
- **Total `QueryResult` partitioning:** Every `Query.Result` maps to exactly one of `Initial`, `Failure`, or `Ready`, preserving `previousSuccess` across failed client refreshes while marking initial SSR failures with `data-http-status="503"` ([test/formal-properties.test.ts](../test/formal-properties.test.ts), [test/query-result.test.ts](../test/query-result.test.ts)).
