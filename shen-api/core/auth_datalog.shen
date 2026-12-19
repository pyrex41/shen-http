\* core/auth_datalog.shen — Native-compiled Datalog policy engine *\
\* Compiles spec/policy.shen rules via lib/datalog.shen + lib/native.shen. *\

(define policy.init
  -> (let Db (datalog.new)
          _  (datalog.load-spec Db "spec/policy.shen")
       (datalog.compile-native Db)))

(define policy.allowed?
  Sub Role Action Priority Qty ->
    (let Engine (value *policy-engine*)
         Result (datalog.query Engine [allowed Sub Role Action Priority Qty])
      (not (empty? Result))))
