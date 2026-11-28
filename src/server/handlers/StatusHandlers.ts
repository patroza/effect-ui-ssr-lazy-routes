import { Effect } from "effect"
import * as StatusRpcs from "../../status/domain/StatusRpcs.ts"
import * as ServerLocale from "../locale.ts"
import * as StatusStore from "../services/StatusStore.ts"

export const StatusHandlersLayer = StatusRpcs.StatusRpcs.toLayer(
  Effect.gen(function* () {
    const status = yield* StatusStore.StatusStore
    return {
      getStatus: ({ mode }) => Effect.flatMap(ServerLocale.requestLocale, (locale) => status.check(mode, locale))
    }
  })
)
