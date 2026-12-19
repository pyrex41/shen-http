\* core/server.shen — Tier 2 native core (tizoc/shen-jit) *\
\* Uses lib/http-server.shen, lib/json.shen, lib/datalog.shen, and DB isolate. *\

(load "core/auth_datalog.shen")
(load "core/db_isolate.shen")

(define handle-create-order
  DbChan Req ->
    (let Sub      (http-request.header Req "x-auth-sub")
         Role     (http-request.header Req "x-auth-role")
         Body     (json.decode (http-request.body Req))
         Priority (obj.get-or Body "priority" "standard")
         Qty      (obj.get Body "quantity")
      (if (policy.allowed? Sub Role "orders:write" Priority Qty)
          (let Order   (db.insert-order DbChan Sub Body)
               Payload (json.encode Order)
            (http-response.json 201 Payload))
          (http-response.json 403 "{\"error\":\"policy_denied\",\"engine\":\"datalog\"}"))))

(define handle-list-orders
  DbChan Req ->
    (let Sub  (http-request.header Req "x-auth-sub")
         Role (http-request.header Req "x-auth-role")
      (if (policy.allowed? Sub Role "orders:read" "standard" 0)
          (let Orders  (db.list-orders DbChan Sub Role)
               Payload (json.encode Orders)
            (http-response.json 200 Payload))
          (http-response.json 403 "{\"error\":\"policy_denied\",\"engine\":\"datalog\"}"))))

(define handle-cancel-order
  DbChan Req ->
    (let Sub     (http-request.header Req "x-auth-sub")
         Role    (http-request.header Req "x-auth-role")
         OrderId (http-request.query Req "order_id")
         Body    (json.decode (http-request.body Req))
      (if (policy.allowed? Sub Role "orders:cancel" "standard" 0)
          (let Updated (db.cancel-order DbChan OrderId Sub Role (obj.get Body "reason"))
            (http-response.json 200 (json.encode Updated)))
          (http-response.json 403 "{\"error\":\"policy_denied\",\"engine\":\"datalog\"}"))))

(define router
  DbChan Req ->
    (let Method (http-request.method Req)
         Path   (http-request.path Req)
      (cases (and (= Method "GET")  (= Path "/v1/health"))
             (http-response.json 200 "{\"status\":\"ok\",\"tier\":\"shen-jit-core\",\"wal_mode\":\"wal\"}")
             (and (= Method "POST") (= Path "/v1/orders"))
             (handle-create-order DbChan Req)
             (and (= Method "GET")  (= Path "/v1/orders"))
             (handle-list-orders DbChan Req)
             (and (= Method "POST") (= Path "/v1/orders/cancel"))
             (handle-cancel-order DbChan Req)
             true
             (http-response.json 404 "{\"error\":\"not_found\"}"))))

(define main
  -> (let DbChan (db.start-sqlite-isolate "shen-api/core/orders.db")
          Server (http.listen "127.0.0.1" 8081)
       \* Each connection runs in its own supervised isolate *\
       (http.run Server [router DbChan])))
