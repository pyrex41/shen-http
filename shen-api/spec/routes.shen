\* spec/routes.shen — Shared defendpoint declarations *\
\* Every route must explicitly declare :auth (jwt ...) or :auth public. *\

(defendpoint GET "/v1/health"
  :auth     public
  :response HealthResponse
  :action   "health:read"
  :summary  "Liveness probe proxied to shen-jit core isolate")

(defendpoint POST "/v1/orders"
  :auth     (jwt :roles ["trader" "admin"] :scopes ["orders:write"])
  :body     OrderCreate
  :response OrderResponse
  :action   "orders:write"
  :summary  "Create an order after edge validation and core Datalog ABAC check")

(defendpoint GET "/v1/orders"
  :auth     (jwt :roles ["trader" "admin" "auditor"] :scopes ["orders:read"])
  :response OrderListResponse
  :action   "orders:read"
  :summary  "List orders from the single-isolate SQLite WAL store")

(defendpoint POST "/v1/orders/cancel"
  :auth     (jwt :roles ["trader" "admin"] :scopes ["orders:cancel"])
  :body     OrderCancel
  :response OrderResponse
  :action   "orders:cancel"
  :summary  "Cancel an existing order subject to ownership and Datalog rules")
