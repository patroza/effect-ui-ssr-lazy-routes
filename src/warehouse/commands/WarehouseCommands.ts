import { Command } from "@effect/ui"
import { Effect, Layer, Schema, Stream } from "effect"
import { RpcClient, type RpcClientError } from "effect/rpc"
import * as Warehouse from "../domain/Warehouse.ts"
import * as WarehouseRpcs from "../domain/WarehouseRpcs.ts"
import * as GetWarehouseCarts from "../queries/GetWarehouseCarts.ts"

const mapWarehouseRpcError = (
  err: Warehouse.WarehouseDomainError | RpcClientError.RpcClientError
): Warehouse.WarehouseDomainError =>
  err._tag === "RpcClientError" ? new Warehouse.WarehouseTransportError({ reason: "unavailable" }) : err

/** Unblocks a cart with an instant optimistic cache patch and `GetWarehouseCarts` invalidation. */
export class UnblockCart extends Command.Service<UnblockCart>()("warehouse/UnblockCart", {
  args: {
    cartId: Schema.String,
    simulateConflict: Schema.Boolean,
    simulateExpired: Schema.Boolean
  },
  group: ["cartId"],
  mode: "switch",
  success: Warehouse.WarehouseCart,
  error: Warehouse.WarehouseDomainError,
  optimistic: ({ cartId }) => [
    GetWarehouseCarts.GetWarehouseCarts.patch({}, (carts) =>
      carts.map((cart) =>
        cart.id === cartId ? { ...cart, status: "Free" as const, blockReason: null, blockNote: null } : cart
      )
    )
  ],
  invalidates: () => [GetWarehouseCarts.GetWarehouseCarts]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* RpcClient.make(WarehouseRpcs.WarehouseRpcs)
      return ({ cartId, simulateConflict, simulateExpired }) =>
        client.unblockCart({ cartId, simulateConflict, simulateExpired }).pipe(Effect.mapError(mapWarehouseRpcError))
    })
  ).pipe(Layer.provide(RpcClient.layerProtocolHttp({ url: "/rpc/warehouse" })))
}

/** Blocks a cart from a modal `SchemaForm` payload. */
export class BlockCart extends Command.Service<BlockCart>()("warehouse/BlockCart", {
  args: {
    cartId: Schema.String,
    reason: Warehouse.BlockReason,
    note: Schema.String,
    simulateExpired: Schema.Boolean
  },
  group: ["cartId"],
  mode: "switch",
  success: Warehouse.WarehouseCart,
  error: Warehouse.WarehouseDomainError,
  invalidates: () => [GetWarehouseCarts.GetWarehouseCarts]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* RpcClient.make(WarehouseRpcs.WarehouseRpcs)
      return ({ cartId, reason, note, simulateExpired }) =>
        client.blockCart({ cartId, reason, note, simulateExpired }).pipe(Effect.mapError(mapWarehouseRpcError))
    })
  ).pipe(Layer.provide(RpcClient.layerProtocolHttp({ url: "/rpc/warehouse" })))
}

/** Checks cart eligibility before opening the Release `AlertDialog`. */
export class PreflightReleaseCart extends Command.Service<PreflightReleaseCart>()("warehouse/PreflightReleaseCart", {
  args: {
    cartId: Schema.String,
    simulateExpired: Schema.Boolean
  },
  group: ["cartId"],
  mode: "switch",
  success: Warehouse.PreflightReleaseResult,
  error: Warehouse.WarehouseDomainError
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* RpcClient.make(WarehouseRpcs.WarehouseRpcs)
      return ({ cartId, simulateExpired }) =>
        client.preflightReleaseCart({ cartId, simulateExpired }).pipe(Effect.mapError(mapWarehouseRpcError))
    })
  ).pipe(Layer.provide(RpcClient.layerProtocolHttp({ url: "/rpc/warehouse" })))
}

/** Commits cart release after the user confirms the `AlertDialog`, parented via `Command.withParentSpan`. */
export class ReleaseCart extends Command.Service<ReleaseCart>()("warehouse/ReleaseCart", {
  args: {
    cartId: Schema.String,
    simulateExpired: Schema.Boolean
  },
  group: ["cartId"],
  mode: "switch",
  success: Warehouse.ReleaseCartResult,
  error: Warehouse.WarehouseDomainError,
  invalidates: () => [GetWarehouseCarts.GetWarehouseCarts]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* RpcClient.make(WarehouseRpcs.WarehouseRpcs)
      return ({ cartId, simulateExpired }) =>
        client.releaseCart({ cartId, simulateExpired }).pipe(Effect.mapError(mapWarehouseRpcError))
    })
  ).pipe(Layer.provide(RpcClient.layerProtocolHttp({ url: "/rpc/warehouse" })))
}

/** Preflights dispatch warnings before opening `AlertDialog`/`Dialog`. */
export class PreflightDispatchCart extends Command.Service<PreflightDispatchCart>()("warehouse/PreflightDispatchCart", {
  args: {
    cartId: Schema.String,
    simulateConflict: Schema.Boolean,
    simulateExpired: Schema.Boolean
  },
  group: ["cartId"],
  mode: "switch",
  success: Warehouse.PreflightDispatchResult,
  error: Warehouse.WarehouseDomainError
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* RpcClient.make(WarehouseRpcs.WarehouseRpcs)
      return ({ cartId, simulateConflict, simulateExpired }) =>
        client
          .preflightDispatchCart({ cartId, simulateConflict, simulateExpired })
          .pipe(Effect.mapError(mapWarehouseRpcError))
    })
  ).pipe(Layer.provide(RpcClient.layerProtocolHttp({ url: "/rpc/warehouse" })))
}

const dispatchSteps: ReadonlyArray<{ readonly index: number; readonly step: Warehouse.DispatchStepKey }> = [
  { index: 0, step: "validate" },
  { index: 1, step: "reserve" },
  { index: 2, step: "print" },
  { index: 3, step: "erp" }
]

/**
 * Multi-step `stream: true` Command executing the 4 dispatch stages over RPC
 * under a single Command span parented via `Command.withParentSpan`. Supports
 * mid-stream cancellation via `Command.interrupt(DispatchCartBatch, { cartId })`.
 */
export class DispatchCartBatch extends Command.Service<DispatchCartBatch>()("warehouse/DispatchCartBatch", {
  args: {
    cartId: Schema.String,
    auditNote: Schema.String,
    simulateExpired: Schema.Boolean
  },
  group: ["cartId"],
  mode: "switch",
  stream: true,
  success: Warehouse.DispatchStepResult,
  error: Warehouse.WarehouseDomainError,
  invalidates: () => [GetWarehouseCarts.GetWarehouseCarts]
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* RpcClient.make(WarehouseRpcs.WarehouseRpcs)
      return ({ cartId, auditNote, simulateExpired }) =>
        Stream.fromIterable(dispatchSteps).pipe(
          Stream.mapEffect(({ index, step }) =>
            Effect.gen(function* () {
              if (index > 0) yield* Effect.sleep("120 millis")
              return yield* client.dispatchCartStep({ cartId, step, auditNote, simulateExpired })
            }).pipe(Effect.mapError(mapWarehouseRpcError))
          )
        )
    })
  ).pipe(Layer.provide(RpcClient.layerProtocolHttp({ url: "/rpc/warehouse" })))
}

/** Renews the warehouse operator session before replaying a paused Command. */
export class RefreshSession extends Command.Service<RefreshSession>()("warehouse/RefreshSession", {
  args: {},
  success: Schema.Struct({ renewed: Schema.Boolean }),
  error: Warehouse.WarehouseDomainError
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* RpcClient.make(WarehouseRpcs.WarehouseRpcs)
      return () => client.refreshSession().pipe(Effect.mapError(mapWarehouseRpcError))
    })
  ).pipe(Layer.provide(RpcClient.layerProtocolHttp({ url: "/rpc/warehouse" })))
}

export const WarehouseCommandsLayer = Layer.mergeAll(
  UnblockCart.layer,
  BlockCart.layer,
  PreflightReleaseCart.layer,
  ReleaseCart.layer,
  PreflightDispatchCart.layer,
  DispatchCartBatch.layer,
  RefreshSession.layer
)
