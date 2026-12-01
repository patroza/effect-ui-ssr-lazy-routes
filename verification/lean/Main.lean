import EffectUiVerify

open EffectUiVerify.CommandFlow
open EffectUiVerify.QueryResult
open EffectUiVerify.SchemaFormPaths
open EffectUiVerify.WarehouseSafety

namespace ConformanceSuite

inductive JVal where
  | null
  | bool (b : Bool)
  | nat (n : Nat)
  | str (s : String)
  | arr (items : List JVal)
  | obj (fields : List (String × JVal))

def escapeJsonString (s : String) : String :=
  let chars := s.toList.map fun c =>
    if c = '"' then "\\\""
    else if c = '\\' then "\\\\"
    else if c = '\n' then "\\n"
    else if c = '\r' then "\\r"
    else if c = '\t' then "\\t"
    else String.singleton c
  "\"" ++ String.join chars ++ "\""

def indentStr (depth : Nat) : String :=
  String.ofList (List.replicate (depth * 2) ' ')

def isScalar : JVal → Bool
  | .null | .bool _ | .nat _ | .str _ => true
  | .arr _ | .obj _ => false

partial def renderJson (depth : Nat) : JVal → String
  | .null => "null"
  | .bool true => "true"
  | .bool false => "false"
  | .nat n => toString n
  | .str s => escapeJsonString s
  | .arr [] => "[]"
  | .arr items =>
      if items.all isScalar then
        let inline := "[" ++ String.intercalate ", " (items.map (renderJson 0)) ++ "]"
        if (indentStr depth).length + inline.length ≤ 100 then inline
        else
          let inner := items.map (fun item => indentStr (depth + 1) ++ renderJson (depth + 1) item)
          "[\n" ++ String.intercalate ",\n" inner ++ "\n" ++ indentStr depth ++ "]"
      else
        let inner := items.map (fun item => indentStr (depth + 1) ++ renderJson (depth + 1) item)
        "[\n" ++ String.intercalate ",\n" inner ++ "\n" ++ indentStr depth ++ "]"
  | .obj [] => "{}"
  | .obj fields =>
      let inner := fields.map fun (k, v) =>
        indentStr (depth + 1) ++ escapeJsonString k ++ ": " ++ renderJson (depth + 1) v
      "{\n" ++ String.intercalate ",\n" inner ++ "\n" ++ indentStr depth ++ "}"

def jOptStr : Option String → JVal
  | none => .null
  | some s => .str s

-- 1. CommandFlow conformance suite
abbrev CFState := CommandFlowState String String String String String

inductive CFAction where
  | openPrompt (intent draft : String)
  | updateDraft (newDraft : String)
  | cancelPrompt
  | start (intent : String) (progress : Option String)
  | startFromPrompt (progress : Option String)
  | progressed (progress : String)
  | succeeded (intent result : String)
  | failed (intent error : String) (draftOverride : Option String)
  | cancelRunning
  | dismiss
  | restore

def CFAction.apply (preserve : Bool) (s : CFState) : CFAction → CFState
  | .openPrompt intent draft => EffectUiVerify.CommandFlow.openPrompt intent draft
  | .updateDraft newDraft => EffectUiVerify.CommandFlow.updateDraft s (fun _ => newDraft)
  | .cancelPrompt => EffectUiVerify.CommandFlow.cancelPrompt s
  | .start intent prog => EffectUiVerify.CommandFlow.start s intent prog
  | .startFromPrompt prog => EffectUiVerify.CommandFlow.startFromPrompt s prog
  | .progressed prog => EffectUiVerify.CommandFlow.progressed s prog
  | .succeeded intent res => EffectUiVerify.CommandFlow.succeeded intent res
  | .failed intent err d => EffectUiVerify.CommandFlow.failed s intent err d
  | .cancelRunning => EffectUiVerify.CommandFlow.cancelRunning s
  | .dismiss => EffectUiVerify.CommandFlow.dismiss
  | .restore => EffectUiVerify.CommandFlow.restore preserve s

def CFAction.toJson : CFAction → JVal
  | .openPrompt intent draft =>
      .obj [("op", .str "openPrompt"), ("intent", .str intent), ("draft", .str draft)]
  | .updateDraft newDraft =>
      .obj [("op", .str "updateDraft"), ("draft", .str newDraft)]
  | .cancelPrompt =>
      .obj [("op", .str "cancelPrompt")]
  | .start intent prog =>
      .obj [("op", .str "start"), ("intent", .str intent), ("progress", jOptStr prog)]
  | .startFromPrompt prog =>
      .obj [("op", .str "startFromPrompt"), ("progress", jOptStr prog)]
  | .progressed prog =>
      .obj [("op", .str "progressed"), ("progress", .str prog)]
  | .succeeded intent res =>
      .obj [("op", .str "succeeded"), ("intent", .str intent), ("result", .str res)]
  | .failed intent err d =>
      .obj [("op", .str "failed"), ("intent", .str intent), ("error", .str err), ("draft", jOptStr d)]
  | .cancelRunning =>
      .obj [("op", .str "cancelRunning")]
  | .dismiss =>
      .obj [("op", .str "dismiss")]
  | .restore =>
      .obj [("op", .str "restore")]

def cfStateToJson : CFState → JVal
  | .Idle => .obj [("_tag", .str "Idle")]
  | .Prompting intent draft =>
      .obj [("_tag", .str "Prompting"), ("intent", .str intent), ("draft", .str draft)]
  | .Running intent attempt prog =>
      .obj
        [ ("_tag", .str "Running")
        , ("intent", .str intent)
        , ("attempt", .nat attempt)
        , ("progress", jOptStr prog) ]
  | .Succeeded intent result =>
      .obj [("_tag", .str "Succeeded"), ("intent", .str intent), ("result", .str result)]
  | .Failed intent draft error attempt =>
      .obj
        [ ("_tag", .str "Failed")
        , ("intent", .str intent)
        , ("draft", jOptStr draft)
        , ("error", .str error)
        , ("attempt", .nat attempt) ]

def buildCommandFlowTrace (name : String) (preserve : Bool) (actions : List CFAction) : JVal :=
  let (_, stepsJson) :=
    actions.foldl
      (fun (acc : CFState × List JVal) action =>
        let next := action.apply preserve acc.1
        let stepJson := .obj
          [ ("action", action.toJson)
          , ("expected", cfStateToJson next)
          , ("isRunning", .bool (isRunning next))
          , ("isPrompting", .bool (isPrompting next)) ]
        (next, acc.2 ++ [stepJson]))
      (.Idle, [])
  .obj
    [ ("name", .str name)
    , ("preservePromptOnRestore", .bool preserve)
    , ("steps", .arr stepsJson) ]

def commandFlowVectors : List JVal :=
  [ buildCommandFlowTrace "prompt-edit-start-progress-succeed" false
      [ .openPrompt "Dispatch:cart-101" ""
      , .updateDraft "Checked fragile box"
      , .startFromPrompt (some "validate:0/4")
      , .progressed "reserve:2/4"
      , .succeeded "Dispatch:cart-101" "BATCH-0001" ]
  , buildCommandFlowTrace "prompt-fail-preserves-draft-retry-restore" false
      [ .openPrompt "Dispatch:cart-102" "Keep this draft"
      , .failed "Dispatch:cart-102" "CONFLICT" none
      , .start "Dispatch:cart-102" none
      , .failed "Dispatch:cart-102" "TIMEOUT" (some "Updated note")
      , .restore
      , .dismiss ]
  , buildCommandFlowTrace "preserve-prompt-on-restore" true
      [ .openPrompt "Block:cart-101" "Handle bent"
      , .restore
      , .cancelPrompt ]
  , buildCommandFlowTrace "running-restore-resets-even-when-preserving-prompt" true
      [ .openPrompt "Release:cart-101" "draft"
      , .startFromPrompt (some "step-1")
      , .restore ]
  , buildCommandFlowTrace "cancel-running-and-guards" false
      [ .start "Unblock:cart-309" none
      , .cancelRunning
      , .start "Unblock:cart-309" (some "init")
      , .progressed "done"
      , .succeeded "Unblock:cart-309" "OK"
      , .restore ] ]

-- 2. QueryResult conformance suite
abbrev QAsync := AsyncResult String String

def qAsyncToJson : QAsync → JVal
  | .Initial waiting =>
      .obj [("_tag", .str "Initial"), ("waiting", .bool waiting)]
  | .Success value waiting =>
      .obj [("_tag", .str "Success"), ("value", .str value), ("waiting", .bool waiting)]
  | .Failure cause waiting prev =>
      .obj
        [ ("_tag", .str "Failure")
        , ("cause", .str cause)
        , ("waiting", .bool waiting)
        , ("previousSuccess", jOptStr prev) ]

def qStateToJson (r : QAsync) : JVal :=
  let qs := read r
  let base := match qs with
    | .Initial waiting =>
        [ ("_tag", .str "Initial")
        , ("waiting", .bool waiting)
        , ("data", .null)
        , ("hasRefreshFailure", .bool false) ]
    | .Failure _ waiting =>
        [ ("_tag", .str "Failure")
        , ("waiting", .bool waiting)
        , ("data", .null)
        , ("hasRefreshFailure", .bool false) ]
    | .Ready data waiting refreshFailure =>
        [ ("_tag", .str "Ready")
        , ("waiting", .bool waiting)
        , ("data", .str data)
        , ("hasRefreshFailure", .bool refreshFailure.isSome) ]
  .obj
    (base ++
      [ ("isInitial", .bool (isInitial qs))
      , ("isFailure", .bool (isFailure qs))
      , ("isReady", .bool (isReady qs))
      , ("ssrStatus", .nat (ssrStatus r)) ])

def buildQueryVector (name : String) (input : QAsync) : JVal :=
  .obj
    [ ("name", .str name)
    , ("input", qAsyncToJson input)
    , ("expected", qStateToJson input) ]

def queryResultVectors : List JVal :=
  [ buildQueryVector "initial-not-waiting" (.Initial false)
  , buildQueryVector "initial-waiting" (.Initial true)
  , buildQueryVector "success-settled" (.Success "Revision 1" false)
  , buildQueryVector "success-revalidating" (.Success "Revision 2" true)
  , buildQueryVector "failure-cold-not-waiting" (.Failure "SSR offline" false none)
  , buildQueryVector "failure-cold-waiting" (.Failure "SSR offline" true none)
  , buildQueryVector "failure-refresh-preserves-data-settled" (.Failure "Refresh timeout" false (some "Revision 1"))
  , buildQueryVector "failure-refresh-preserves-data-retrying" (.Failure "Refresh timeout" true (some "Revision 1")) ]

-- 3. SchemaFormPaths conformance suite
structure SFModel where
  edited : List Path
  touched : List Path
  serverErrors : ErrorMap

inductive SFOp where
  | update (path : String)
  | removeArrayItem (arrayPath : String) (index : Nat)
  | moveArrayItem (arrayPath : String) (fromIndex toIndex : Nat)

def SFOp.apply (m : SFModel) : SFOp → SFModel
  | .update pathStr =>
      let p := parsePath pathStr
      { edited := addUnique m.edited p
        touched := m.touched
        serverErrors := dropServerErrorsUnder m.serverErrors p }
  | .removeArrayItem arrStr idx =>
      let a := parsePath arrStr
      let mapper := fun p => reindexAfterRemove p a idx
      { edited := addUnique (remapPathList m.edited mapper) a
        touched := remapPathList m.touched mapper
        serverErrors := remapErrorRecord m.serverErrors a mapper }
  | .moveArrayItem arrStr fromIdx toIdx =>
      let a := parsePath arrStr
      let mapper := fun p => some (reindexAfterMove p a fromIdx toIdx)
      { edited := addUnique (remapPathList m.edited mapper) a
        touched := remapPathList m.touched mapper
        serverErrors := remapErrorRecord m.serverErrors a mapper }

def SFOp.toJson : SFOp → JVal
  | .update pathStr =>
      .obj [("op", .str "update"), ("path", .str pathStr)]
  | .removeArrayItem arrStr idx =>
      .obj [("op", .str "removeArrayItem"), ("arrayPath", .str arrStr), ("index", .nat idx)]
  | .moveArrayItem arrStr fromIdx toIdx =>
      .obj
        [ ("op", .str "moveArrayItem")
        , ("arrayPath", .str arrStr)
        , ("fromIndex", .nat fromIdx)
        , ("toIndex", .nat toIdx) ]

def errorMapToJson (errors : ErrorMap) : JVal :=
  .arr (errors.map fun (p, msgs) =>
    .obj [("path", .str (renderPath p)), ("messages", .arr (msgs.map .str))])

def sfModelToJson (m : SFModel) : JVal :=
  .obj
    [ ("edited", .arr (m.edited.map (fun p => .str (renderPath p))))
    , ("touched", .arr (m.touched.map (fun p => .str (renderPath p))))
    , ("serverErrors", errorMapToJson m.serverErrors) ]

def buildSchemaFormVector (name : String) (editedStrs touchedStrs : List String)
    (serverErrs : List (String × List String)) (ops : List SFOp) : JVal :=
  let initModel : SFModel :=
    { edited := editedStrs.map parsePath
      touched := touchedStrs.map parsePath
      serverErrors := serverErrs.map fun (k, v) => (parsePath k, v) }
  let finalModel := ops.foldl SFOp.apply initModel
  .obj
    [ ("name", .str name)
    , ("initial", sfModelToJson initModel)
    , ("ops", .arr (ops.map SFOp.toJson))
    , ("expected", sfModelToJson finalModel) ]

def schemaFormVectors : List JVal :=
  [ buildSchemaFormVector "drop-descendants-preserve-sibling-prefix"
      [] []
      [ ("item", ["Root item error"])
      , ("item.sku", ["Bad item sku"])
      , ("items.0", ["Row 0 error"])
      , ("items.0.sku", ["Row 0 sku error"]) ]
      [.update "item"]
  , buildSchemaFormVector "remove-index-0-shifts-and-drops"
      ["items.0.sku", "items.1.sku", "projectCode"]
      ["items.1.sku", "items.2.quantity"]
      [ ("items.0.sku", ["Server error row 0"])
      , ("items.2.sku", ["Server error row 2"])
      , ("items", ["Array-level error"])
      , ("projectCode", ["Taken"]) ]
      [.removeArrayItem "items" 0]
  , buildSchemaFormVector "remove-middle-index-1-with-multi-digit-index"
      ["items.0.sku", "items.1.sku", "items.2.sku", "items.12.sku"]
      ["items.0.sku", "items.1.sku", "items.12.sku"]
      [ ("items.0.sku", ["Err 0"])
      , ("items.1.sku", ["Err 1"])
      , ("items.2.sku", ["Err 2"])
      , ("items.12.sku", ["Err 12"]) ]
      [.removeArrayItem "items" 1]
  , buildSchemaFormVector "move-forward-then-inverse-roundtrip"
      ["items.0.sku", "items.1.sku"]
      ["items.0.sku", "items.1.sku", "items.2.quantity"]
      [ ("items.0.sku", ["Err A"])
      , ("items.1.sku", ["Err B"])
      , ("items.2.quantity", ["Err C"]) ]
      [.moveArrayItem "items" 0 2, .moveArrayItem "items" 2 0]
  , buildSchemaFormVector "move-backward-and-self-noop"
      ["items.1.sku", "items.3.sku"]
      ["items.1.sku", "items.2.sku", "items.3.sku"]
      [ ("items.1.sku", ["Err 1"])
      , ("items.2.sku", ["Err 2"])
      , ("items.3.sku", ["Err 3"]) ]
      [.moveArrayItem "items" 3 1, .moveArrayItem "items" 1 1] ]

-- 4. WarehouseSafety conformance suite
def storeCommandToJson : StoreCommand → JVal
  | .unblockCart cartId simConflict simExpired =>
      .obj
        [ ("op", .str "unblockCart")
        , ("cartId", .str cartId)
        , ("simulateConflict", .bool simConflict)
        , ("simulateExpired", .bool simExpired) ]
  | .blockCart cartId reason note simExpired =>
      .obj
        [ ("op", .str "blockCart")
        , ("cartId", .str cartId)
        , ("reason", .str reason.asString)
        , ("note", .str note)
        , ("simulateExpired", .bool simExpired) ]
  | .preflightReleaseCart cartId simExpired =>
      .obj
        [ ("op", .str "preflightReleaseCart")
        , ("cartId", .str cartId)
        , ("simulateExpired", .bool simExpired) ]
  | .releaseCart cartId simExpired =>
      .obj
        [ ("op", .str "releaseCart")
        , ("cartId", .str cartId)
        , ("simulateExpired", .bool simExpired) ]
  | .preflightDispatchCart cartId simConflict simExpired =>
      .obj
        [ ("op", .str "preflightDispatchCart")
        , ("cartId", .str cartId)
        , ("simulateConflict", .bool simConflict)
        , ("simulateExpired", .bool simExpired) ]
  | .dispatchCartStep cartId step auditNote simExpired =>
      .obj
        [ ("op", .str "dispatchCartStep")
        , ("cartId", .str cartId)
        , ("step", .str step.asString)
        , ("auditNote", .str auditNote)
        , ("simulateExpired", .bool simExpired) ]

def cartToJson (c : CartState) : JVal :=
  .obj
    [ ("id", .str c.id)
    , ("code", .str c.code)
    , ("station", jOptStr c.station)
    , ("status", .str c.status.asString)
    , ("pickCount", .nat c.pickCount)
    , ("valueCents", .nat c.valueCents)
    , ("warningCount", .nat c.warningCount)
    , ("blockReason", jOptStr (c.blockReason.map BlockReason.asString))
    , ("blockNote", jOptStr c.blockNote)
    , ("lastBatchId", jOptStr c.lastBatchId) ]

def storeErrorToJson : StoreError → JVal
  | .SessionExpired action =>
      .obj [("_tag", .str "SessionExpiredError"), ("action", .str action)]
  | .UnknownCart cartId =>
      .obj [("_tag", .str "ApiError"), ("message", .str s!"Unknown cart \"{cartId}\"")]
  | .ResourceCheckoutConflict reason resourceType resourceName =>
      .obj
        [ ("_tag", .str "ResourceCheckoutConflictError")
        , ("reason", .str reason.asString)
        , ("resourceType", .str resourceType.asString)
        , ("resourceName", .str resourceName) ]
  | .CartInUse cartCode station =>
      .obj [("_tag", .str "CartInUseError"), ("cartCode", .str cartCode), ("station", .str station)]
  | .BlockedCart cartCode =>
      .obj [("_tag", .str "ApiError"), ("message", .str s!"Cart {cartCode} is blocked")]
  | .ValidationError "block-note-too-short" =>
      .obj
        [ ("_tag", .str "ApiError")
        , ("message", .str "Notes are required (min 5 characters) for damage or other reasons") ]
  | .ValidationError "audit-note-too-short" =>
      .obj
        [ ("_tag", .str "ApiError")
        , ("message", .str "Audit note must be at least 5 characters when warnings are present") ]
  | .ValidationError code =>
      .obj [("_tag", .str "ApiError"), ("message", .str code)]

def storeOutcomeToJson : StoreOutcome → JVal
  | .cart c =>
      .obj [("kind", .str "cart"), ("cart", cartToJson c)]
  | .preflightRelease r =>
      .obj
        [ ("kind", .str "preflightRelease")
        , ("cartId", .str r.cartId)
        , ("cartCode", .str r.cartCode)
        , ("pickCount", .nat r.pickCount) ]
  | .released r =>
      .obj
        [ ("kind", .str "released")
        , ("cart", cartToJson r.cart)
        , ("clearedPicks", .nat r.clearedPicks) ]
  | .preflightDispatch r =>
      .obj
        [ ("kind", .str "preflightDispatch")
        , ("cartId", .str r.cartId)
        , ("cartCode", .str r.cartCode)
        , ("pickCount", .nat r.pickCount)
        , ("valueCents", .nat r.valueCents)
        , ("warningCount", .nat r.warningCount) ]
  | .dispatchStep r =>
      .obj
        [ ("kind", .str "dispatchStep")
        , ("step", .str r.step.asString)
        , ("completed", .nat r.completed)
        , ("total", .nat r.total)
        , ("batchId", jOptStr r.batchId) ]

def buildWarehouseTrace (name : String) (cmds : List StoreCommand) : JVal :=
  let (finalState, stepsJson) :=
    cmds.foldl
      (fun (acc : StoreState × List JVal) cmd =>
        let (nextState, res) := cmd.exec acc.1
        let outcomeJson := match res with
          | .ok okVal => .obj [("ok", .bool true), ("value", storeOutcomeToJson okVal)]
          | .error errVal => .obj [("ok", .bool false), ("error", storeErrorToJson errVal)]
        let stepJson := .obj
          [ ("command", storeCommandToJson cmd)
          , ("outcome", outcomeJson) ]
        (nextState, acc.2 ++ [stepJson]))
      (initialStore, [])
  .obj
    [ ("name", .str name)
    , ("steps", .arr stepsJson)
    , ("finalCarts", .arr (finalState.carts.map cartToJson)) ]

def warehouseVectors : List JVal :=
  [ buildWarehouseTrace "toctou-block-mid-dispatch-rejects-and-preserves-batch"
      [ .preflightDispatchCart "cart-101" false false
      , .dispatchCartStep "cart-101" .validate "" false
      , .blockCart "cart-101" .damage "Forklift dent" false
      , .dispatchCartStep "cart-101" .reserve "" false
      , .dispatchCartStep "cart-101" .erp "Attempt" false
      , .unblockCart "cart-101" false false
      , .dispatchCartStep "cart-101" .erp "Supervisor cleared" false ]
  , buildWarehouseTrace "toctou-block-before-release-rejects"
      [ .preflightReleaseCart "cart-102" false
      , .blockCart "cart-102" .inventory "Cycle count" false
      , .releaseCart "cart-102" false
      , .preflightReleaseCart "cart-309" false
      , .unblockCart "cart-102" false false
      , .releaseCart "cart-102" false ]
  , buildWarehouseTrace "inuse-cart-guards-and-validation"
      [ .unblockCart "cart-204" false false
      , .preflightReleaseCart "cart-204" false
      , .releaseCart "cart-204" false
      , .dispatchCartStep "cart-204" .validate "" false
      , .blockCart "cart-101" .damage "no" false
      , .dispatchCartStep "cart-102" .validate "ok" false ]
  , buildWarehouseTrace "session-expired-unknown-cart-and-batch-sequence"
      [ .unblockCart "cart-999" false false
      , .dispatchCartStep "cart-101" .validate "" true
      , .dispatchCartStep "cart-101" .erp "Clean" false
      , .dispatchCartStep "cart-102" .validate "Checked warnings" false
      , .dispatchCartStep "cart-102" .erp "Checked warnings" false ] ]

def rootSuiteJson : JVal :=
  .obj
    [ ("leanToolchain", .str "leanprover/lean4:v4.36.0")
    , ("commandFlow", .arr commandFlowVectors)
    , ("queryResult", .arr queryResultVectors)
    , ("schemaFormPaths", .arr schemaFormVectors)
    , ("warehouseStore", .arr warehouseVectors) ]

end ConformanceSuite

def main : IO Unit := do
  IO.println (ConformanceSuite.renderJson 0 ConformanceSuite.rootSuiteJson)
