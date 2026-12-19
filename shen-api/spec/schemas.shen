\* spec/schemas.shen — Single-source-of-truth schema definitions *\
\* Consumed by edge/compiler.shen (LuaJIT unrolled validators + OpenAPI) *\
\* and core/server.shen (tizoc/shen-jit domain validation). *\

(defschema OrderCreate
  (sku      string :min 3 :max 32)
  (quantity int    :min 1 :max 1000)
  (priority enum   ["standard" "rush"] :default "standard"))

(defschema OrderCancel
  (reason   string :min 4 :max 160))

(defschema OrderResponse
  (order_id string)
  (sku      string)
  (quantity int)
  (priority string)
  (status   string)
  (owner    string)
  (created_at string))

(defschema OrderListResponse
  (orders   array)
  (total    int))

(defschema HealthResponse
  (status   string)
  (tier     string)
  (wal_mode string))
