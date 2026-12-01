namespace EffectUiProofs.OrderTotals

def expeditedFeeCentsConst : Nat := 2500

structure OrderTotals where
  subtotalCents : Nat
  discountCents : Nat
  expeditedFeeCents : Nat
  totalCents : Nat
  deriving Repr, DecidableEq

/-- Clamps a non-negative discount percentage to `[0, 100]`. -/
def clampPct (pct : Nat) : Nat :=
  min 100 pct

/-- Sum of positive line-item cent amounts. -/
def sumLineCents : List Nat → Nat
  | [] => 0
  | x :: xs => x + sumLineCents xs

/-- Half-up rounding of `subtotal * clampPct pct / 100`, matching `Math.round` on non-negative values. -/
def computeDiscountCents (subtotal pct : Nat) : Nat :=
  (subtotal * clampPct pct + 50) / 100

/-- Cent accounting model of `calculateOrderTotals` in `src/order/domain/Order.ts:101-120`. -/
def calculateOrderTotals (lineCents : List Nat) (expedited : Bool) (discountPct : Nat) : OrderTotals :=
  let subtotalCents := sumLineCents lineCents
  let discountCents := computeDiscountCents subtotalCents discountPct
  let expeditedFeeCents := if expedited then expeditedFeeCentsConst else 0
  let totalCents := subtotalCents - discountCents + expeditedFeeCents
  { subtotalCents, discountCents, expeditedFeeCents, totalCents }

/-- Clamped discount percentage never exceeds 100%. -/
theorem clampPct_le_100 (pct : Nat) : clampPct pct ≤ 100 := by
  unfold clampPct
  omega

/-- Half-up rounded discount never exceeds the subtotal for any percentage `≤ 100`. -/
theorem discountCents_le_subtotal (subtotal pct : Nat) (hPct : pct ≤ 100) :
    (subtotal * pct + 50) / 100 ≤ subtotal := by
  have hMul : subtotal * pct ≤ subtotal * 100 := Nat.mul_le_mul_left subtotal hPct
  omega

/-- `computeDiscountCents` never exceeds the subtotal for any percentage. -/
theorem computeDiscountCents_le_subtotal (subtotal pct : Nat) :
    computeDiscountCents subtotal pct ≤ subtotal :=
  discountCents_le_subtotal subtotal (clampPct pct) (clampPct_le_100 pct)

/-- Total equals `subtotal - discount + expeditedFee`. -/
theorem totalCents_eq (lineCents : List Nat) (expedited : Bool) (discountPct : Nat) :
    let t := calculateOrderTotals lineCents expedited discountPct
    t.totalCents = t.subtotalCents - t.discountCents + t.expeditedFeeCents := by
  rfl

/-- Accounting conservation: `total + discount = subtotal + expeditedFee` (no underflow). -/
theorem totalCents_add_discount (lineCents : List Nat) (expedited : Bool) (discountPct : Nat) :
    let t := calculateOrderTotals lineCents expedited discountPct
    t.totalCents + t.discountCents = t.subtotalCents + t.expeditedFeeCents := by
  dsimp only [calculateOrderTotals]
  have hLe := computeDiscountCents_le_subtotal (sumLineCents lineCents) discountPct
  omega

/-- Enabling expedited shipping adds exactly 2500 cents ($25.00). -/
theorem expedited_adds_2500 (lineCents : List Nat) (discountPct : Nat) :
    (calculateOrderTotals lineCents true discountPct).totalCents =
    (calculateOrderTotals lineCents false discountPct).totalCents + 2500 := by
  simp [calculateOrderTotals, expeditedFeeCentsConst]

theorem sumLineCents_append (xs ys : List Nat) :
    sumLineCents (xs ++ ys) = sumLineCents xs + sumLineCents ys := by
  induction xs with
  | nil => simp [sumLineCents]
  | cons x xs ih =>
    simp [sumLineCents, ih, Nat.add_assoc]

/-- Appending line items monotonically preserves or increases the subtotal. -/
theorem subtotal_append_ge (xs ys : List Nat) (expedited : Bool) (discountPct : Nat) :
    (calculateOrderTotals (xs ++ ys) expedited discountPct).subtotalCents ≥
    (calculateOrderTotals xs expedited discountPct).subtotalCents := by
  simp only [calculateOrderTotals, sumLineCents_append]
  omega

end EffectUiProofs.OrderTotals
