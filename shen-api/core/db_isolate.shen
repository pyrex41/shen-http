\* core/db_isolate.shen — Single-isolate SQLite WAL writer *\
\* Eliminates SQLITE_BUSY contention by serializing writes over a channel. *\

(define db.start-sqlite-isolate
  DbPath ->
    (let Chan (chan.create)
         _    (isolate.spawn db.loop [DbPath Chan])
      Chan))

(define db.loop
  DbPath Chan ->
    (let Conn (sqlite.open DbPath)
         _    (sqlite.exec Conn "PRAGMA journal_mode = WAL;")
         _    (sqlite.exec Conn "PRAGMA synchronous = NORMAL;")
         _    (sqlite.exec Conn
                "CREATE TABLE IF NOT EXISTS orders (
                   order_id TEXT PRIMARY KEY,
                   sku TEXT NOT NULL,
                   quantity INTEGER NOT NULL,
                   priority TEXT NOT NULL,
                   status TEXT NOT NULL,
                   owner TEXT NOT NULL,
                   cancel_reason TEXT,
                   created_at TEXT NOT NULL
                 );")
      (db.recv-loop Conn Chan)))

(define db.insert-order
  DbChan Sub Body ->
    (let Reply (chan.create)
         _     (chan.send DbChan [insert Sub Body Reply])
      (chan.recv Reply)))

(define db.list-orders
  DbChan Sub Role ->
    (let Reply (chan.create)
         _     (chan.send DbChan [list Sub Role Reply])
      (chan.recv Reply)))

(define db.cancel-order
  DbChan OrderId Sub Role Reason ->
    (let Reply (chan.create)
         _     (chan.send DbChan [cancel OrderId Sub Role Reason Reply])
      (chan.recv Reply)))
