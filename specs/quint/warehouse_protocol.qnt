// -*- mode: Bluespec; -*-
// Quint specification of the Warehouse cart + client workflow protocol.
//
// Parameterized into two instantiations:
// - `warehouse_fixed`: strict guards, atomic status checks on ERP dispatch,
//   and clearing `blockReason`/`blockNote` on release.
// - `warehouse_as_implemented`: faithfully models `origin/main`'s
//   `WarehouseStore` where `releaseCart` leaves `blockReason` non-null and
//   `dispatchCartStep("erp")` skips the cart status re-check.

module warehouse_protocol_base {
  const STRICT_RELEASE_GUARD: bool
  const CHECK_STATUS_ON_ERP: bool

  type CartId = str
  type CartStatus = str
  type BlockReason = str

  type Cart = {
    status: CartStatus,
    pickCount: int,
    warningCount: int,
    blockReason: BlockReason,
    blockNote: str,
    lastBatchNumber: int
  }

  type ActionRecord = {
    kind: str,
    cartId: str,
    reason: str,
    note: str,
    step: str,
    auditNote: str
  }

  pure val CART_IDS: Set[CartId] = Set("cart-101", "cart-102", "cart-204", "cart-309")

  pure val BLOCK_REASONS: Set[BlockReason] = Set("maintenance", "damage", "inventory", "other")

  pure def noteForReason(reason: BlockReason): str =
    if (reason == "damage") "Broken caster"
    else if (reason == "other") "Needs review"
    else ""

  pure def auditNoteForCart(cart: Cart): str =
    if (cart.warningCount > 0) "Verified cushions" else ""

  pure val NOOP_ACTION: ActionRecord = {
    kind: "Init",
    cartId: "",
    reason: "",
    note: "",
    step: "",
    auditNote: ""
  }

  var carts: CartId -> Cart
  var nextBatchNumber: int
  var issuedBatchNumbers: Set[int]
  var dispatchedFromBlocked: bool
  var blockDialogOpen: bool
  var releaseAlertOpen: bool
  var dispatchModalOpen: bool
  var lastAction: ActionRecord

  action init = all {
    carts' = Map(
      "cart-101" -> {
        status: "Free",
        pickCount: 6,
        warningCount: 0,
        blockReason: "None",
        blockNote: "",
        lastBatchNumber: 0
      },
      "cart-102" -> {
        status: "Free",
        pickCount: 4,
        warningCount: 2,
        blockReason: "None",
        blockNote: "",
        lastBatchNumber: 0
      },
      "cart-204" -> {
        status: "InUse",
        pickCount: 8,
        warningCount: 0,
        blockReason: "None",
        blockNote: "",
        lastBatchNumber: 0
      },
      "cart-309" -> {
        status: "Blocked",
        pickCount: 0,
        warningCount: 0,
        blockReason: "maintenance",
        blockNote: "Caster inspection",
        lastBatchNumber: 0
      }
    ),
    nextBatchNumber' = 1,
    issuedBatchNumbers' = Set(),
    dispatchedFromBlocked' = false,
    blockDialogOpen' = false,
    releaseAlertOpen' = false,
    dispatchModalOpen' = false,
    lastAction' = NOOP_ACTION
  }

  // --- Server store actions ---

  action unblockCart(id: CartId): bool = {
    val cart = carts.get(id)
    all {
      cart.status == "Blocked",
      carts' = carts.set(id, {
        ...cart,
        status: "Free",
        blockReason: "None",
        blockNote: ""
      }),
      nextBatchNumber' = nextBatchNumber,
      issuedBatchNumbers' = issuedBatchNumbers,
      dispatchedFromBlocked' = dispatchedFromBlocked,
      blockDialogOpen' = blockDialogOpen,
      releaseAlertOpen' = releaseAlertOpen,
      dispatchModalOpen' = dispatchModalOpen,
      lastAction' = {
        kind: "Unblock",
        cartId: id,
        reason: "",
        note: "",
        step: "",
        auditNote: ""
      }
    }
  }

  action blockCart(id: CartId, reason: BlockReason): bool = {
    val cart = carts.get(id)
    val note = noteForReason(reason)
    all {
      carts' = carts.set(id, {
        ...cart,
        status: "Blocked",
        blockReason: reason,
        blockNote: note
      }),
      nextBatchNumber' = nextBatchNumber,
      issuedBatchNumbers' = issuedBatchNumbers,
      dispatchedFromBlocked' = dispatchedFromBlocked,
      blockDialogOpen' = false,
      releaseAlertOpen' = releaseAlertOpen,
      dispatchModalOpen' = dispatchModalOpen,
      lastAction' = {
        kind: "Block",
        cartId: id,
        reason: reason,
        note: note,
        step: "",
        auditNote: ""
      }
    }
  }

  action releaseCart(id: CartId): bool = {
    val cart = carts.get(id)
    val allowed =
      if (STRICT_RELEASE_GUARD)
        cart.status == "Free" or cart.status == "Dispatched"
      else
        cart.status != "InUse"
    val nextReason = if (STRICT_RELEASE_GUARD) "None" else cart.blockReason
    val nextNote = if (STRICT_RELEASE_GUARD) "" else cart.blockNote
    all {
      allowed,
      carts' = carts.set(id, {
        ...cart,
        status: "Free",
        pickCount: 0,
        warningCount: 0,
        blockReason: nextReason,
        blockNote: nextNote
      }),
      nextBatchNumber' = nextBatchNumber,
      issuedBatchNumbers' = issuedBatchNumbers,
      dispatchedFromBlocked' = dispatchedFromBlocked,
      blockDialogOpen' = blockDialogOpen,
      releaseAlertOpen' = false,
      dispatchModalOpen' = dispatchModalOpen,
      lastAction' = {
        kind: "Release",
        cartId: id,
        reason: "",
        note: "",
        step: "",
        auditNote: ""
      }
    }
  }

  action dispatchValidateStep(id: CartId): bool = {
    val cart = carts.get(id)
    val note = auditNoteForCart(cart)
    all {
      cart.status == "Free",
      carts' = carts,
      nextBatchNumber' = nextBatchNumber,
      issuedBatchNumbers' = issuedBatchNumbers,
      dispatchedFromBlocked' = dispatchedFromBlocked,
      blockDialogOpen' = blockDialogOpen,
      releaseAlertOpen' = releaseAlertOpen,
      dispatchModalOpen' = dispatchModalOpen,
      lastAction' = {
        kind: "DispatchStep",
        cartId: id,
        reason: "",
        note: "",
        step: "validate",
        auditNote: note
      }
    }
  }

  action dispatchErpStep(id: CartId): bool = {
    val cart = carts.get(id)
    val note = auditNoteForCart(cart)
    val allowed =
      if (CHECK_STATUS_ON_ERP)
        cart.status == "Free"
      else
        true
    val nextNote = if (note == "") cart.blockNote else note
    val batchNo = nextBatchNumber
    all {
      allowed,
      carts' = carts.set(id, {
        ...cart,
        status: "Dispatched",
        lastBatchNumber: batchNo,
        blockNote: nextNote
      }),
      nextBatchNumber' = nextBatchNumber + 1,
      issuedBatchNumbers' = issuedBatchNumbers.union(Set(batchNo)),
      dispatchedFromBlocked' = (dispatchedFromBlocked or cart.status == "Blocked"),
      blockDialogOpen' = blockDialogOpen,
      releaseAlertOpen' = releaseAlertOpen,
      dispatchModalOpen' = false,
      lastAction' = {
        kind: "DispatchStep",
        cartId: id,
        reason: "",
        note: "",
        step: "erp",
        auditNote: note
      }
    }
  }

  // --- Client modal workflow actions ---

  val noModalOpen: bool = not(blockDialogOpen) and not(releaseAlertOpen) and not(dispatchModalOpen)

  action openBlockDialog = all {
    noModalOpen,
    blockDialogOpen' = true,
    releaseAlertOpen' = false,
    dispatchModalOpen' = false,
    carts' = carts,
    nextBatchNumber' = nextBatchNumber,
    issuedBatchNumbers' = issuedBatchNumbers,
    dispatchedFromBlocked' = dispatchedFromBlocked,
    lastAction' = {
      kind: "OpenBlockDialog",
      cartId: "",
      reason: "",
      note: "",
      step: "",
      auditNote: ""
    }
  }

  action closeBlockDialog = all {
    blockDialogOpen,
    blockDialogOpen' = false,
    releaseAlertOpen' = releaseAlertOpen,
    dispatchModalOpen' = dispatchModalOpen,
    carts' = carts,
    nextBatchNumber' = nextBatchNumber,
    issuedBatchNumbers' = issuedBatchNumbers,
    dispatchedFromBlocked' = dispatchedFromBlocked,
    lastAction' = {
      kind: "CloseBlockDialog",
      cartId: "",
      reason: "",
      note: "",
      step: "",
      auditNote: ""
    }
  }

  action openReleaseAlert = all {
    noModalOpen,
    blockDialogOpen' = false,
    releaseAlertOpen' = true,
    dispatchModalOpen' = false,
    carts' = carts,
    nextBatchNumber' = nextBatchNumber,
    issuedBatchNumbers' = issuedBatchNumbers,
    dispatchedFromBlocked' = dispatchedFromBlocked,
    lastAction' = {
      kind: "OpenReleaseAlert",
      cartId: "",
      reason: "",
      note: "",
      step: "",
      auditNote: ""
    }
  }

  action closeReleaseAlert = all {
    releaseAlertOpen,
    blockDialogOpen' = blockDialogOpen,
    releaseAlertOpen' = false,
    dispatchModalOpen' = dispatchModalOpen,
    carts' = carts,
    nextBatchNumber' = nextBatchNumber,
    issuedBatchNumbers' = issuedBatchNumbers,
    dispatchedFromBlocked' = dispatchedFromBlocked,
    lastAction' = {
      kind: "CloseReleaseAlert",
      cartId: "",
      reason: "",
      note: "",
      step: "",
      auditNote: ""
    }
  }

  action openDispatchModal = all {
    noModalOpen,
    blockDialogOpen' = false,
    releaseAlertOpen' = false,
    dispatchModalOpen' = true,
    carts' = carts,
    nextBatchNumber' = nextBatchNumber,
    issuedBatchNumbers' = issuedBatchNumbers,
    dispatchedFromBlocked' = dispatchedFromBlocked,
    lastAction' = {
      kind: "OpenDispatchModal",
      cartId: "",
      reason: "",
      note: "",
      step: "",
      auditNote: ""
    }
  }

  action closeDispatchModal = all {
    dispatchModalOpen,
    blockDialogOpen' = blockDialogOpen,
    releaseAlertOpen' = releaseAlertOpen,
    dispatchModalOpen' = false,
    carts' = carts,
    nextBatchNumber' = nextBatchNumber,
    issuedBatchNumbers' = issuedBatchNumbers,
    dispatchedFromBlocked' = dispatchedFromBlocked,
    lastAction' = {
      kind: "CloseDispatchModal",
      cartId: "",
      reason: "",
      note: "",
      step: "",
      auditNote: ""
    }
  }

  action step = any {
    nondet id = CART_IDS.oneOf()
    unblockCart(id),
    nondet id = CART_IDS.oneOf()
    nondet reason = BLOCK_REASONS.oneOf()
    blockCart(id, reason),
    nondet id = CART_IDS.oneOf()
    releaseCart(id),
    nondet id = CART_IDS.oneOf()
    dispatchValidateStep(id),
    nondet id = CART_IDS.oneOf()
    dispatchErpStep(id),
    openBlockDialog,
    closeBlockDialog,
    openReleaseAlert,
    closeReleaseAlert,
    openDispatchModal,
    closeDispatchModal
  }

  // --- Safety Invariants ---

  // A cart has a non-None blockReason if and only if its status is Blocked.
  val cartStatusConsistency: bool =
    CART_IDS.forall(id =>
      (carts.get(id).status == "Blocked") == (carts.get(id).blockReason != "None")
    )

  // A Blocked cart must never be dispatched at the ERP commit step.
  val noDispatchOfBlockedCart: bool =
    not(dispatchedFromBlocked)

  // Every issued ERP batch ID is unique and never shared across two carts.
  val uniqueBatchIds: bool = and {
    issuedBatchNumbers.size() == nextBatchNumber - 1,
    CART_IDS.forall(id1 =>
      CART_IDS.forall(id2 =>
        (id1 != id2 and carts.get(id1).lastBatchNumber > 0)
          implies (carts.get(id1).lastBatchNumber != carts.get(id2).lastBatchNumber)
      )
    )
  }

  // At most one client workflow modal may be open at a time.
  val modalExclusivity: bool =
    ((if (blockDialogOpen) 1 else 0) +
     (if (releaseAlertOpen) 1 else 0) +
     (if (dispatchModalOpen) 1 else 0)) <= 1

  val allInvariants: bool = and {
    cartStatusConsistency,
    noDispatchOfBlockedCart,
    uniqueBatchIds,
    modalExclusivity
  }
}

module warehouse_fixed {
  import warehouse_protocol_base(
    STRICT_RELEASE_GUARD = true,
    CHECK_STATUS_ON_ERP = true
  ).*

  // --- Passing unit tests on the fixed protocol ---

  run unblockThenReleaseFixedTest =
    init
      .then(unblockCart("cart-309"))
      .then(releaseCart("cart-309"))
      .expect(allInvariants)
      .expect(carts.get("cart-309").status == "Free")
      .expect(carts.get("cart-309").blockReason == "None")

  run dispatchFlowFixedTest =
    init
      .then(openDispatchModal)
      .then(dispatchValidateStep("cart-102"))
      .then(dispatchErpStep("cart-102"))
      .expect(allInvariants)
      .expect(carts.get("cart-102").status == "Dispatched")
      .expect(carts.get("cart-102").lastBatchNumber == 1)
      .expect(not(dispatchModalOpen))

  run blockAndUnblockFixedTest =
    init
      .then(openBlockDialog)
      .then(blockCart("cart-101", "damage"))
      .expect(allInvariants)
      .expect(carts.get("cart-101").status == "Blocked")
      .expect(carts.get("cart-101").blockReason == "damage")
      .then(unblockCart("cart-101"))
      .expect(allInvariants)
      .expect(carts.get("cart-101").status == "Free")
      .expect(carts.get("cart-101").blockReason == "None")
}

module warehouse_as_implemented {
  import warehouse_protocol_base(
    STRICT_RELEASE_GUARD = false,
    CHECK_STATUS_ON_ERP = false
  ).*

  // --- Witness unit tests proving real bugs in origin/main WarehouseStore ---

  // Witness 1: releaseCart on a Blocked cart transitions status to Free while
  // leaving blockReason non-None, violating cartStatusConsistency.
  run releaseBlockedCartBugWitnessTest =
    init
      .then(releaseCart("cart-309"))
      .expect(carts.get("cart-309").status == "Free")
      .expect(carts.get("cart-309").blockReason == "maintenance")
      .expect(not(cartStatusConsistency))

  // Witness 2: dispatchCartStep("erp") skips status re-check, allowing a
  // Blocked cart to be dispatched and violating both invariants.
  run dispatchBlockedCartBugWitnessTest =
    init
      .then(dispatchErpStep("cart-309"))
      .expect(carts.get("cart-309").status == "Dispatched")
      .expect(carts.get("cart-309").blockReason == "maintenance")
      .expect(not(noDispatchOfBlockedCart))
      .expect(not(cartStatusConsistency))
}
