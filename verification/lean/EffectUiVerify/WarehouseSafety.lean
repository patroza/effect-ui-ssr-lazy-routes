namespace EffectUiVerify.WarehouseSafety

def trimString (s : String) : String :=
  let dropFront := fun (cs : List Char) => cs.dropWhile Char.isWhitespace
  String.ofList ((dropFront (dropFront s.toList).reverse).reverse)

inductive CartStatus where
  | Free
  | InUse
  | Blocked
  | Dispatched
  deriving Repr, DecidableEq, BEq

def CartStatus.asString : CartStatus → String
  | .Free => "Free"
  | .InUse => "InUse"
  | .Blocked => "Blocked"
  | .Dispatched => "Dispatched"

inductive BlockReason where
  | maintenance
  | damage
  | inventory
  | other
  deriving Repr, DecidableEq, BEq

def BlockReason.asString : BlockReason → String
  | .maintenance => "maintenance"
  | .damage => "damage"
  | .inventory => "inventory"
  | .other => "other"

inductive DispatchStep where
  | validate
  | reserve
  | print
  | erp
  deriving Repr, DecidableEq, BEq

def DispatchStep.asString : DispatchStep → String
  | .validate => "validate"
  | .reserve => "reserve"
  | .print => "print"
  | .erp => "erp"

def DispatchStep.completedCount : DispatchStep → Nat
  | .validate => 1
  | .reserve => 2
  | .print => 3
  | .erp => 4

structure CartState where
  id : String
  code : String
  station : Option String
  status : CartStatus
  pickCount : Nat
  valueCents : Nat
  warningCount : Nat
  blockReason : Option BlockReason
  blockNote : Option String
  lastBatchId : Option String
  deriving Repr, DecidableEq, BEq

structure StoreState where
  carts : List CartState
  nextBatchNumber : Nat
  deriving Repr, DecidableEq, BEq

inductive ConflictReason where
  | spotHasCart
  | resourceInUse
  deriving Repr, DecidableEq, BEq

def ConflictReason.asString : ConflictReason → String
  | .spotHasCart => "spot-has-cart"
  | .resourceInUse => "resource-in-use"

inductive ConflictResourceType where
  | cart
  | packingStation
  deriving Repr, DecidableEq, BEq

def ConflictResourceType.asString : ConflictResourceType → String
  | .cart => "cart"
  | .packingStation => "packing-station"

inductive StoreError where
  | SessionExpired (action : String)
  | UnknownCart (cartId : String)
  | ResourceCheckoutConflict (reason : ConflictReason) (resourceType : ConflictResourceType) (resourceName : String)
  | CartInUse (cartCode : String) (station : String)
  | BlockedCart (cartCode : String)
  | ValidationError (code : String)
  deriving Repr, DecidableEq, BEq

structure PreflightReleaseResult where
  cartId : String
  cartCode : String
  pickCount : Nat
  deriving Repr, DecidableEq, BEq

structure ReleaseCartResult where
  cart : CartState
  clearedPicks : Nat
  deriving Repr, DecidableEq, BEq

structure PreflightDispatchResult where
  cartId : String
  cartCode : String
  pickCount : Nat
  valueCents : Nat
  warningCount : Nat
  deriving Repr, DecidableEq, BEq

structure DispatchStepResult where
  step : DispatchStep
  completed : Nat
  total : Nat
  batchId : Option String
  deriving Repr, DecidableEq, BEq

def WellFormedCart (c : CartState) : Prop :=
  (c.status ≠ .Blocked → c.blockReason = none) ∧
  (c.status ≠ .InUse → c.station = none)

def WellFormedStore (s : StoreState) : Prop :=
  ∀ c ∈ s.carts, WellFormedCart c

def pad4 (n : Nat) : String :=
  let s := toString n
  if s.length = 1 then "000" ++ s
  else if s.length = 2 then "00" ++ s
  else if s.length = 3 then "0" ++ s
  else s

def formatBatchId (n : Nat) : String :=
  "BATCH-" ++ pad4 n

def seedCarts : List CartState :=
  [ { id := "cart-101"
      code := "CART-101"
      station := none
      status := .Free
      pickCount := 6
      valueCents := 14500
      warningCount := 0
      blockReason := none
      blockNote := none
      lastBatchId := none }
  , { id := "cart-102"
      code := "CART-102"
      station := none
      status := .Free
      pickCount := 4
      valueCents := 8900
      warningCount := 2
      blockReason := none
      blockNote := none
      lastBatchId := none }
  , { id := "cart-204"
      code := "CART-204"
      station := some "Packstation B"
      status := .InUse
      pickCount := 8
      valueCents := 21200
      warningCount := 0
      blockReason := none
      blockNote := none
      lastBatchId := none }
  , { id := "cart-309"
      code := "CART-309"
      station := none
      status := .Blocked
      pickCount := 0
      valueCents := 0
      warningCount := 0
      blockReason := some .maintenance
      blockNote := some "Caster inspection"
      lastBatchId := none } ]

def initialStore : StoreState :=
  { carts := seedCarts, nextBatchNumber := 1 }

def applyUnblockCart (c : CartState) (simulateConflict simulateExpired : Bool) :
    Except StoreError CartState :=
  if simulateExpired then .error (.SessionExpired "unblockCart")
  else if simulateConflict then
    .error (.ResourceCheckoutConflict .spotHasCart .packingStation "Bay-A2")
  else if c.status = .InUse then
    .error (.ResourceCheckoutConflict .resourceInUse .cart c.code)
  else
    .ok { c with status := .Free, station := none, blockReason := none, blockNote := none }

def applyBlockCart (c : CartState) (reason : BlockReason) (note : String) (simulateExpired : Bool) :
    Except StoreError CartState :=
  let trimmed := trimString note
  if simulateExpired then .error (.SessionExpired "blockCart")
  else if (reason = .damage ∨ reason = .other) ∧ trimmed.length < 5 then
    .error (.ValidationError "block-note-too-short")
  else
    .ok
      { c with
        status := .Blocked
        station := none
        blockReason := some reason
        blockNote := if trimmed = "" then none else some trimmed }

def applyPreflightReleaseCart (c : CartState) (simulateExpired : Bool) :
    Except StoreError PreflightReleaseResult :=
  if simulateExpired then .error (.SessionExpired "releaseCart")
  else if c.status = .InUse then
    .error (.CartInUse c.code (c.station.getD "Packstation"))
  else if c.status = .Blocked then
    .error (.BlockedCart c.code)
  else
    .ok { cartId := c.id, cartCode := c.code, pickCount := c.pickCount }

def applyReleaseCart (c : CartState) (simulateExpired : Bool) :
    Except StoreError ReleaseCartResult :=
  if simulateExpired then .error (.SessionExpired "releaseCart")
  else if c.status = .InUse then
    .error (.CartInUse c.code (c.station.getD "Packstation"))
  else if c.status = .Blocked then
    .error (.BlockedCart c.code)
  else
    let nextCart : CartState :=
      { c with
        status := .Free
        station := none
        pickCount := 0
        valueCents := 0
        warningCount := 0
        blockReason := none
        blockNote := none }
    .ok { cart := nextCart, clearedPicks := c.pickCount }

def applyPreflightDispatchCart (c : CartState) (simulateConflict simulateExpired : Bool) :
    Except StoreError PreflightDispatchResult :=
  if simulateExpired then .error (.SessionExpired "dispatchCart")
  else if simulateConflict || c.status = .InUse then
    .error (.ResourceCheckoutConflict .resourceInUse .cart c.code)
  else if c.status = .Blocked then
    .error (.BlockedCart c.code)
  else
    .ok
      { cartId := c.id
        cartCode := c.code
        pickCount := c.pickCount
        valueCents := c.valueCents
        warningCount := c.warningCount }

def applyDispatchCartStep (c : CartState) (nextBatchNumber : Nat) (step : DispatchStep)
    (auditNote : String) (simulateExpired : Bool) :
    Except StoreError (CartState × Nat × DispatchStepResult) :=
  let trimmed := trimString auditNote
  if simulateExpired then .error (.SessionExpired s!"dispatchCart:{step.asString}")
  else if c.status = .InUse then
    .error (.ResourceCheckoutConflict .resourceInUse .cart c.code)
  else if c.status = .Blocked then
    .error (.BlockedCart c.code)
  else if step = .validate ∧ c.warningCount > 0 ∧ trimmed.length < 5 then
    .error (.ValidationError "audit-note-too-short")
  else
    match step with
    | .erp =>
        let id := formatBatchId nextBatchNumber
        let nextCart : CartState :=
          { c with
            status := .Dispatched
            station := none
            blockReason := none
            blockNote := if trimmed = "" then none else some trimmed
            lastBatchId := some id }
        .ok (nextCart, nextBatchNumber + 1, { step := step, completed := 4, total := 4, batchId := some id })
    | _ =>
        .ok (c, nextBatchNumber, { step := step, completed := step.completedCount, total := 4, batchId := none })

def unguardedDispatchErp (c : CartState) (auditNote : String) (batchId : String) : CartState :=
  let trimmed := trimString auditNote
  { c with
    status := .Dispatched
    lastBatchId := some batchId
    blockNote := if trimmed = "" then c.blockNote else some trimmed }

def replaceCart (carts : List CartState) (cartId : String) (nextCart : CartState) : List CartState :=
  carts.map (fun entry => if entry.id = cartId then nextCart else entry)

inductive StoreCommand where
  | unblockCart (cartId : String) (simulateConflict simulateExpired : Bool)
  | blockCart (cartId : String) (reason : BlockReason) (note : String) (simulateExpired : Bool)
  | preflightReleaseCart (cartId : String) (simulateExpired : Bool)
  | releaseCart (cartId : String) (simulateExpired : Bool)
  | preflightDispatchCart (cartId : String) (simulateConflict simulateExpired : Bool)
  | dispatchCartStep (cartId : String) (step : DispatchStep) (auditNote : String) (simulateExpired : Bool)
  deriving Repr, DecidableEq, BEq

inductive StoreOutcome where
  | cart (cart : CartState)
  | preflightRelease (res : PreflightReleaseResult)
  | released (res : ReleaseCartResult)
  | preflightDispatch (res : PreflightDispatchResult)
  | dispatchStep (res : DispatchStepResult)
  deriving Repr, DecidableEq, BEq

def StoreCommand.exec (s : StoreState) : StoreCommand → StoreState × Except StoreError StoreOutcome
  | .unblockCart cartId simConflict simExpired =>
      if simExpired then (s, .error (.SessionExpired "unblockCart"))
      else match s.carts.find? (fun c => c.id = cartId) with
        | none => (s, .error (.UnknownCart cartId))
        | some c =>
            match applyUnblockCart c simConflict simExpired with
            | .error e => (s, .error e)
            | .ok nextC => ({ s with carts := replaceCart s.carts cartId nextC }, .ok (.cart nextC))
  | .blockCart cartId reason note simExpired =>
      if simExpired then (s, .error (.SessionExpired "blockCart"))
      else if (reason = .damage ∨ reason = .other) ∧ (trimString note).length < 5 then
        (s, .error (.ValidationError "block-note-too-short"))
      else match s.carts.find? (fun c => c.id = cartId) with
        | none => (s, .error (.UnknownCart cartId))
        | some c =>
            match applyBlockCart c reason note simExpired with
            | .error e => (s, .error e)
            | .ok nextC => ({ s with carts := replaceCart s.carts cartId nextC }, .ok (.cart nextC))
  | .preflightReleaseCart cartId simExpired =>
      if simExpired then (s, .error (.SessionExpired "releaseCart"))
      else match s.carts.find? (fun c => c.id = cartId) with
        | none => (s, .error (.UnknownCart cartId))
        | some c =>
            match applyPreflightReleaseCart c simExpired with
            | .error e => (s, .error e)
            | .ok res => (s, .ok (.preflightRelease res))
  | .releaseCart cartId simExpired =>
      if simExpired then (s, .error (.SessionExpired "releaseCart"))
      else match s.carts.find? (fun c => c.id = cartId) with
        | none => (s, .error (.UnknownCart cartId))
        | some c =>
            match applyReleaseCart c simExpired with
            | .error e => (s, .error e)
            | .ok res => ({ s with carts := replaceCart s.carts cartId res.cart }, .ok (.released res))
  | .preflightDispatchCart cartId simConflict simExpired =>
      if simExpired then (s, .error (.SessionExpired "dispatchCart"))
      else match s.carts.find? (fun c => c.id = cartId) with
        | none => (s, .error (.UnknownCart cartId))
        | some c =>
            match applyPreflightDispatchCart c simConflict simExpired with
            | .error e => (s, .error e)
            | .ok res => (s, .ok (.preflightDispatch res))
  | .dispatchCartStep cartId step auditNote simExpired =>
      if simExpired then (s, .error (.SessionExpired s!"dispatchCart:{step.asString}"))
      else match s.carts.find? (fun c => c.id = cartId) with
        | none => (s, .error (.UnknownCart cartId))
        | some c =>
            match applyDispatchCartStep c s.nextBatchNumber step auditNote simExpired with
            | .error e => (s, .error e)
            | .ok (nextC, nextBatch, res) =>
                ({ carts := replaceCart s.carts cartId nextC, nextBatchNumber := nextBatch }, .ok (.dispatchStep res))

theorem seedCarts_wellFormed : WellFormedStore initialStore := by
  intro c hc
  simp only [initialStore, seedCarts, List.mem_cons, List.not_mem_nil, or_false] at hc
  rcases hc with rfl | rfl | rfl | rfl <;> simp [WellFormedCart]

theorem unblockCart_preserves_wellFormed (c c' : CartState) (simConflict simExpired : Bool)
    (h : applyUnblockCart c simConflict simExpired = .ok c') : WellFormedCart c' := by
  unfold applyUnblockCart at h
  split at h <;> (try cases h) <;> split at h <;> (try cases h) <;> split at h <;> (try cases h) <;> simp [WellFormedCart]

theorem blockCart_preserves_wellFormed (c c' : CartState) (reason : BlockReason) (note : String)
    (simExpired : Bool) (h : applyBlockCart c reason note simExpired = .ok c') : WellFormedCart c' := by
  unfold applyBlockCart at h
  dsimp only at h
  split at h <;> (try cases h) <;> split at h <;> (try cases h) <;> simp [WellFormedCart]

theorem releaseCart_preserves_wellFormed (c : CartState) (res : ReleaseCartResult) (simExpired : Bool)
    (h : applyReleaseCart c simExpired = .ok res) : WellFormedCart res.cart := by
  unfold applyReleaseCart at h
  split at h <;> (try cases h) <;> split at h <;> (try cases h) <;> split at h <;> (try cases h) <;> simp [WellFormedCart]

theorem dispatchCartStep_preserves_wellFormed (c c' : CartState) (n n' : Nat) (step : DispatchStep)
    (note : String) (simExpired : Bool) (res : DispatchStepResult)
    (hwf : WellFormedCart c)
    (h : applyDispatchCartStep c n step note simExpired = .ok (c', n', res)) : WellFormedCart c' := by
  unfold applyDispatchCartStep at h
  dsimp only at h
  split at h <;> try cases h
  split at h <;> try cases h
  split at h <;> try cases h
  split at h <;> try cases h
  cases step with
  | erp =>
      simp at h
      rcases h with ⟨rfl, _, _⟩
      simp [WellFormedCart]
  | validate | reserve | print =>
      simp at h
      rcases h with ⟨rfl, _, _⟩
      exact hwf

theorem replaceCart_preserves_wellFormed (carts : List CartState) (cartId : String) (nextCart : CartState)
    (hcarts : ∀ c ∈ carts, WellFormedCart c) (hnext : WellFormedCart nextCart) :
    ∀ c ∈ replaceCart carts cartId nextCart, WellFormedCart c := by
  intro c hc
  simp only [replaceCart, List.mem_map] at hc
  rcases hc with ⟨entry, hentry, rfl⟩
  split
  · exact hnext
  · exact hcarts entry hentry

theorem storeCommand_preserves_wellFormed (s : StoreState) (cmd : StoreCommand)
    (hs : WellFormedStore s) : WellFormedStore (cmd.exec s).1 := by
  cases cmd with
  | unblockCart cartId simConflict simExpired =>
      simp only [StoreCommand.exec]
      split
      · exact hs
      · cases hfind : s.carts.find? (fun c => c.id = cartId) with
        | none => dsimp only; exact hs
        | some c =>
            dsimp only
            cases happly : applyUnblockCart c simConflict simExpired with
            | error _ => dsimp only; exact hs
            | ok nextC =>
                dsimp only
                exact replaceCart_preserves_wellFormed s.carts cartId nextC hs
                  (unblockCart_preserves_wellFormed c nextC simConflict simExpired happly)
  | blockCart cartId reason note simExpired =>
      simp only [StoreCommand.exec]
      split
      · exact hs
      · split
        · exact hs
        · cases hfind : s.carts.find? (fun c => c.id = cartId) with
          | none => dsimp only; exact hs
          | some c =>
              dsimp only
              cases happly : applyBlockCart c reason note simExpired with
              | error _ => dsimp only; exact hs
              | ok nextC =>
                  dsimp only
                  exact replaceCart_preserves_wellFormed s.carts cartId nextC hs
                    (blockCart_preserves_wellFormed c nextC reason note simExpired happly)
  | preflightReleaseCart cartId simExpired =>
      simp only [StoreCommand.exec]
      split
      · exact hs
      · cases hfind : s.carts.find? (fun c => c.id = cartId) with
        | none => dsimp only; exact hs
        | some c =>
            dsimp only
            cases happly : applyPreflightReleaseCart c simExpired with
            | error _ | ok _ => dsimp only; exact hs
  | releaseCart cartId simExpired =>
      simp only [StoreCommand.exec]
      split
      · exact hs
      · cases hfind : s.carts.find? (fun c => c.id = cartId) with
        | none => dsimp only; exact hs
        | some c =>
            dsimp only
            cases happly : applyReleaseCart c simExpired with
            | error _ => dsimp only; exact hs
            | ok res =>
                dsimp only
                exact replaceCart_preserves_wellFormed s.carts cartId res.cart hs
                  (releaseCart_preserves_wellFormed c res simExpired happly)
  | preflightDispatchCart cartId simConflict simExpired =>
      simp only [StoreCommand.exec]
      split
      · exact hs
      · cases hfind : s.carts.find? (fun c => c.id = cartId) with
        | none => dsimp only; exact hs
        | some c =>
            dsimp only
            cases happly : applyPreflightDispatchCart c simConflict simExpired with
            | error _ | ok _ => dsimp only; exact hs
  | dispatchCartStep cartId step auditNote simExpired =>
      simp only [StoreCommand.exec]
      split
      · exact hs
      · cases hfind : s.carts.find? (fun c => c.id = cartId) with
        | none => dsimp only; exact hs
        | some c =>
            dsimp only
            have hc : WellFormedCart c := hs c (List.mem_of_find?_eq_some hfind)
            cases happly : applyDispatchCartStep c s.nextBatchNumber step auditNote simExpired with
            | error _ => dsimp only; exact hs
            | ok triple =>
                dsimp only
                exact replaceCart_preserves_wellFormed s.carts cartId triple.1 hs
                  (dispatchCartStep_preserves_wellFormed c triple.1 s.nextBatchNumber triple.2.1
                    step auditNote simExpired triple.2.2 hc happly)

theorem releaseCart_rejects_inUse_or_blocked (c : CartState) (simExpired : Bool)
    (hbad : c.status = .InUse ∨ c.status = .Blocked) :
    ∃ err, applyReleaseCart c simExpired = .error err := by
  unfold applyReleaseCart
  split
  · exact ⟨_, rfl⟩
  · split
    · exact ⟨_, rfl⟩
    · split
      · exact ⟨_, rfl⟩
      · rename_i hnotInUse hnotBlocked
        rcases hbad with hInUse | hBlocked
        · exact absurd hInUse hnotInUse
        · exact absurd hBlocked hnotBlocked

theorem dispatchCartStep_rejects_inUse_or_blocked (c : CartState) (n : Nat) (step : DispatchStep)
    (note : String) (simExpired : Bool)
    (hbad : c.status = .InUse ∨ c.status = .Blocked) :
    ∃ err, applyDispatchCartStep c n step note simExpired = .error err := by
  unfold applyDispatchCartStep
  dsimp only
  split
  · exact ⟨_, rfl⟩
  · split
    · exact ⟨_, rfl⟩
    · split
      · exact ⟨_, rfl⟩
      · rename_i hnotInUse hnotBlocked
        rcases hbad with hInUse | hBlocked
        · exact absurd hInUse hnotInUse
        · exact absurd hBlocked hnotBlocked

theorem unguarded_dispatch_violates_invariant :
    let c0 : CartState :=
      { id := "cart-101"
        code := "CART-101"
        station := none
        status := .Free
        pickCount := 6
        valueCents := 14500
        warningCount := 0
        blockReason := none
        blockNote := none
        lastBatchId := none }
    ∃ preflight cBlocked,
      applyPreflightDispatchCart c0 false false = .ok preflight ∧
      applyBlockCart c0 .damage "Forklift dent" false = .ok cBlocked ∧
      WellFormedCart cBlocked ∧
      ¬ WellFormedCart (unguardedDispatchErp cBlocked "" "BATCH-0001") := by
  refine ⟨{ cartId := "cart-101", cartCode := "CART-101", pickCount := 6, valueCents := 14500, warningCount := 0 }, ?_⟩
  refine ⟨{ id := "cart-101", code := "CART-101", station := none, status := .Blocked, pickCount := 6, valueCents := 14500, warningCount := 0, blockReason := some .damage, blockNote := some "Forklift dent", lastBatchId := none }, ?_⟩
  refine ⟨?_, ?_, ?_, ?_⟩
  · simp [applyPreflightDispatchCart]
  · simp [applyBlockCart, trimString]; decide
  · simp [WellFormedCart]
  · intro ⟨hblock, _⟩
    have hnone := hblock (by decide)
    cases hnone

theorem guarded_dispatch_blocks_toctou :
    let cBlocked : CartState :=
      { id := "cart-101"
        code := "CART-101"
        station := none
        status := .Blocked
        pickCount := 6
        valueCents := 14500
        warningCount := 0
        blockReason := some .damage
        blockNote := some "Forklift dent"
        lastBatchId := none }
    applyDispatchCartStep cBlocked 1 .erp "" false = .error (.BlockedCart "CART-101") := by
  simp [applyDispatchCartStep]

end EffectUiVerify.WarehouseSafety
