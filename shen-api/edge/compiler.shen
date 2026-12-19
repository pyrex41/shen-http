\* edge/compiler.shen — Compile-time Shen-to-OpenResty LuaJIT & OpenAPI emitter *\
\* Target runtime: pyrex41/shen-lua (runs strictly at build time) *\

(define compile-all
  SpecDir OutDir ->
    (let Schemas (load-schemas (cn SpecDir "/schemas.shen"))
         Policy  (load-policy  (cn SpecDir "/policy.shen"))
         Routes  (load-routes  (cn SpecDir "/routes.shen"))
         _       (verify-invariants Schemas Policy Routes)
         _       (emit-lua-routes OutDir Schemas Routes)
         _       (emit-openapi OutDir Schemas Routes)
      ok))

\* Invariant 1: No unguarded routes *\
(define check-auth-declared
  [] -> ok
  [Route | Rest] ->
    (if (has-auth? Route)
        (check-auth-declared Rest)
        (error "Compile invariant violation: unguarded route ~A" (route-path Route))))

\* Invariant 2: Closed-world RBAC (every role & scope must exist in policy.shen) *\
(define check-closed-world-rbac
  Policy [] -> ok
  Policy [Route | Rest] ->
    (let _ (verify-route-roles Policy Route)
         _ (verify-route-scopes Policy Route)
      (check-closed-world-rbac Policy Rest)))

\* Invariant 3: Unroll defschema into flat LuaJIT type & range guards *\
(define emit-field-guard
  [Name string :min Min :max Max] ->
    (cn "  local " Name " = body." Name "\n"
        "  if type(" Name ") ~= \"string\" or #" Name " < " (str Min)
        " or #" Name " > " (str Max) " then\n"
        "    ngx.status = 422\n"
        "    ngx.say('{\"error\":\"invalid_field\",\"field\":\"" Name "\"}')\n"
        "    return ngx.exit(422)\n"
        "  end\n")
  [Name int :min Min :max Max] ->
    (cn "  local " Name " = body." Name "\n"
        "  if type(" Name ") ~= \"number\" or floor(" Name ") ~= " Name
        " or " Name " < " (str Min) " or " Name " > " (str Max) " then\n"
        "    ngx.status = 422\n"
        "    ngx.say('{\"error\":\"invalid_field\",\"field\":\"" Name "\"}')\n"
        "    return ngx.exit(422)\n"
        "  end\n"))
