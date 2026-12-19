\* spec/policy.shen — Closed-world RBAC registry & Datalog ABAC rules *\
\* Verified at compile time by edge/compiler.shen and evaluated at native *\
\* speed by core/auth_datalog.shen (tizoc/shen-jit lib/datalog.shen). *\

(defrole "admin"   :scopes ["orders:read" "orders:write" "orders:cancel" "orders:rush" "audit:read"])
(defrole "trader"  :scopes ["orders:read" "orders:write" "orders:cancel"])
(defrole "auditor" :scopes ["orders:read" "audit:read"])

\* Suspended subjects (revoked mid-session even if JWT signature is valid) *\
(fact suspended "usr_locked_09")

\* Datalog authorization rules: (rule (head ...) (body1 ...) (body2 ...)) *\

\* Admins are authorized for any action unless suspended *\
(rule (allowed Sub "admin" Action Priority Qty)
  (not (suspended Sub)))

\* Traders may write standard orders up to 500 units without escalation *\
(rule (allowed Sub "trader" "orders:write" "standard" Qty)
  (not (suspended Sub))
  (<= Qty 500))

\* Traders may write rush orders only up to 100 units *\
(rule (allowed Sub "trader" "orders:write" "rush" Qty)
  (not (suspended Sub))
  (<= Qty 100))

\* Traders and auditors may read orders unless suspended *\
(rule (allowed Sub "trader" "orders:read" Priority Qty)
  (not (suspended Sub)))

(rule (allowed Sub "auditor" "orders:read" Priority Qty)
  (not (suspended Sub)))

\* Traders may cancel orders (core isolate also checks resource ownership) *\
(rule (allowed Sub "trader" "orders:cancel" Priority Qty)
  (not (suspended Sub)))
