import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = process.cwd();
export const SHEN_API_DIR = path.resolve(ROOT_DIR, 'shen-api');
export const SPEC_DIR = path.resolve(SHEN_API_DIR, 'spec');
export const EDGE_DIR = path.resolve(SHEN_API_DIR, 'edge');
export const GENERATED_DIR = path.resolve(EDGE_DIR, 'generated');
export const GENERATED_ROUTES_DIR = path.resolve(GENERATED_DIR, 'routes');

// ---------------------------------------------------------------------------
// 1. Shen S-expression Tokenizer & Parser (zero eval, pure AST)
// ---------------------------------------------------------------------------

function tokenize(source, filename) {
  const tokens = [];
  let i = 0;
  let line = 1;
  const len = source.length;

  while (i < len) {
    const ch = source[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }

    // Shen block comment: \* ... *\
    if (ch === '\\' && source[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i < len) {
        if (source[i] === '\n') line++;
        if (source[i] === '*' && source[i + 1] === '\\') {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error(`${filename}:${line}: Unterminated Shen comment`);
      }
      continue;
    }

    // Delimiters
    if (ch === '(' || ch === ')' || ch === '[' || ch === ']') {
      tokens.push({ type: ch, value: ch, line });
      i++;
      continue;
    }

    // String literal
    if (ch === '"') {
      const startLine = line;
      i++;
      let out = '';
      let closed = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\' && i + 1 < len) {
          const next = source[i + 1];
          if (next === 'n') out += '\n';
          else if (next === 't') out += '\t';
          else if (next === '"') out += '"';
          else if (next === '\\') out += '\\';
          else out += next;
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          closed = true;
          break;
        }
        if (c === '\n') line++;
        out += c;
        i++;
      }
      if (!closed) {
        throw new Error(`${filename}:${startLine}: Unterminated string literal`);
      }
      tokens.push({ type: 'string', value: out, line: startLine });
      continue;
    }

    // Atom (keyword, number, symbol)
    const start = i;
    while (
      i < len &&
      !/[\s()[\]"]/.test(source[i]) &&
      !(source[i] === '\\' && source[i + 1] === '*')
    ) {
      i++;
    }
    const raw = source.slice(start, i);
    if (/^-?\d+(\.\d+)?$/.test(raw)) {
      tokens.push({ type: 'number', value: Number(raw), line });
    } else if (raw.startsWith(':')) {
      tokens.push({ type: 'keyword', value: raw, line });
    } else {
      tokens.push({ type: 'symbol', value: raw, line });
    }
  }

  return tokens;
}

export function parseShen(source, filename = 'spec.shen') {
  const tokens = tokenize(source, filename);
  let pos = 0;

  function readForm() {
    if (pos >= tokens.length) {
      throw new Error(`${filename}: Unexpected end of input`);
    }
    const tok = tokens[pos++];
    if (tok.type === '(') {
      const list = [];
      while (pos < tokens.length && tokens[pos].type !== ')') {
        list.push(readForm());
      }
      if (pos >= tokens.length) {
        throw new Error(`${filename}:${tok.line}: Unclosed '('`);
      }
      pos++; // consume ')'
      return list;
    }
    if (tok.type === '[') {
      const arr = [];
      while (pos < tokens.length && tokens[pos].type !== ']') {
        arr.push(readForm());
      }
      if (pos >= tokens.length) {
        throw new Error(`${filename}:${tok.line}: Unclosed '['`);
      }
      pos++; // consume ']'
      arr.__isBracketList = true;
      return arr;
    }
    if (tok.type === ')' || tok.type === ']') {
      throw new Error(`${filename}:${tok.line}: Unexpected '${tok.type}'`);
    }
    return tok;
  }

  const forms = [];
  while (pos < tokens.length) {
    forms.push(readForm());
  }
  return forms;
}

// ---------------------------------------------------------------------------
// 2. Semantic Lowering for schemas.shen, policy.shen, routes.shen
// ---------------------------------------------------------------------------

function extractKeywordMap(items, startIndex = 0) {
  const map = {};
  for (let i = startIndex; i < items.length; i++) {
    const item = items[i];
    if (item && !Array.isArray(item) && item.type === 'keyword') {
      if (i + 1 >= items.length) {
        throw new Error(`Missing value after keyword ${item.value}`);
      }
      map[item.value] = items[i + 1];
      i++;
    }
  }
  return map;
}

function parseSchemasFile(source) {
  const forms = parseShen(source, 'spec/schemas.shen');
  const schemas = {};

  for (const form of forms) {
    if (!Array.isArray(form) || form[0]?.value !== 'defschema') {
      throw new Error(`spec/schemas.shen: Expected (defschema Name ...), found ${form[0]?.value || 'unknown'}`);
    }
    const schemaName = form[1]?.value;
    if (!schemaName) {
      throw new Error('spec/schemas.shen: defschema missing name');
    }

    const fields = [];
    for (let i = 2; i < form.length; i++) {
      const f = form[i];
      if (!Array.isArray(f) || f.length < 2) {
        throw new Error(`spec/schemas.shen: Invalid field in schema ${schemaName}`);
      }
      const fieldName = f[0]?.value;
      const fieldType = f[1]?.value;
      if (!['string', 'int', 'enum', 'array', 'bool'].includes(fieldType)) {
        throw new Error(`spec/schemas.shen: Unsupported type '${fieldType}' on ${schemaName}.${fieldName}`);
      }

      const field = { name: fieldName, type: fieldType };
      let kwStart = 2;
      if (fieldType === 'enum') {
        const enumValues = f[2];
        if (!Array.isArray(enumValues) || enumValues.length === 0) {
          throw new Error(`spec/schemas.shen: Enum field ${schemaName}.${fieldName} requires a non-empty [...] value list`);
        }
        field.values = enumValues.map((v) => v.value);
        kwStart = 3;
      }

      const opts = extractKeywordMap(f, kwStart);
      if (opts[':min'] !== undefined) field.min = opts[':min'].value;
      if (opts[':max'] !== undefined) field.max = opts[':max'].value;
      if (opts[':default'] !== undefined) field.default = opts[':default'].value;
      if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
        throw new Error(`spec/schemas.shen: ${schemaName}.${fieldName} has :min (${field.min}) > :max (${field.max})`);
      }
      fields.push(field);
    }

    schemas[schemaName] = { name: schemaName, fields };
  }

  return schemas;
}

function parsePolicyFile(source) {
  const forms = parseShen(source, 'spec/policy.shen');
  const roles = {};
  const allScopes = new Set();
  const facts = [];
  const rules = [];

  for (const form of forms) {
    if (!Array.isArray(form) || form.length < 2) {
      throw new Error('spec/policy.shen: Malformed top-level form');
    }
    const head = form[0]?.value;

    if (head === 'defrole') {
      const roleName = form[1]?.value;
      if (!roleName || form[1]?.type !== 'string') {
        throw new Error('spec/policy.shen: defrole requires a string role name');
      }
      const opts = extractKeywordMap(form, 2);
      const scopesList = opts[':scopes'];
      if (!Array.isArray(scopesList)) {
        throw new Error(`spec/policy.shen: defrole "${roleName}" requires :scopes [...]`);
      }
      const scopes = scopesList.map((s) => s.value);
      roles[roleName] = { name: roleName, scopes };
      for (const sc of scopes) allScopes.add(sc);
    } else if (head === 'fact') {
      const predicate = form[1]?.value;
      const args = form.slice(2).map((a) => a.value);
      facts.push({ predicate, args });
    } else if (head === 'rule') {
      const ruleHead = form[1];
      if (!Array.isArray(ruleHead) || ruleHead.length < 2) {
        throw new Error('spec/policy.shen: rule requires a head predicate list');
      }
      rules.push({
        head: {
          predicate: ruleHead[0].value,
          args: ruleHead.slice(1),
        },
        body: form.slice(2),
      });
    } else {
      throw new Error(`spec/policy.shen: Unknown policy form '${head}'`);
    }
  }

  return { roles, scopes: Array.from(allScopes), facts, rules };
}

function routeSlug(method, routePath) {
  const cleanPath = routePath
    .replace(/^\/+/, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/_+$/, '')
    .toLowerCase();
  return `${cleanPath}_${method.toLowerCase()}`;
}

function parseRoutesFile(source) {
  const forms = parseShen(source, 'spec/routes.shen');
  const routes = [];

  for (const form of forms) {
    if (!Array.isArray(form) || form[0]?.value !== 'defendpoint') {
      throw new Error(`spec/routes.shen: Expected (defendpoint METHOD "/path" ...), found ${form[0]?.value}`);
    }
    const method = form[1]?.value;
    const routePath = form[2]?.value;
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      throw new Error(`spec/routes.shen: Unsupported HTTP method '${method}'`);
    }
    if (typeof routePath !== 'string' || !routePath.startsWith('/')) {
      throw new Error(`spec/routes.shen: Route path must start with '/' (got ${routePath})`);
    }

    const opts = extractKeywordMap(form, 3);

    // Parse :auth
    let auth = null;
    if (opts[':auth']) {
      const authExpr = opts[':auth'];
      if (!Array.isArray(authExpr) && authExpr.value === 'public') {
        auth = { mode: 'public', roles: [], scopes: [] };
      } else if (Array.isArray(authExpr) && authExpr[0]?.value === 'jwt') {
        const jwtOpts = extractKeywordMap(authExpr, 1);
        const rolesArr = Array.isArray(jwtOpts[':roles'])
          ? jwtOpts[':roles'].map((r) => r.value)
          : [];
        const scopesArr = Array.isArray(jwtOpts[':scopes'])
          ? jwtOpts[':scopes'].map((s) => s.value)
          : [];
        auth = { mode: 'jwt', roles: rolesArr, scopes: scopesArr };
      } else {
        throw new Error(`spec/routes.shen: Invalid :auth form on ${method} ${routePath}`);
      }
    }

    routes.push({
      slug: routeSlug(method, routePath),
      method,
      path: routePath,
      auth,
      bodySchema: opts[':body']?.value || null,
      responseSchema: opts[':response']?.value || null,
      action: opts[':action']?.value || `${routeSlug(method, routePath)}`,
      summary: opts[':summary']?.value || `${method} ${routePath}`,
    });
  }

  return routes;
}

// ---------------------------------------------------------------------------
// 3. Compile-Time Invariants Verification
// ---------------------------------------------------------------------------

function verifyInvariants(schemas, policy, routes) {
  const errors = [];
  const checks = [];

  // Invariant 1: No unguarded routes
  let unguardedCount = 0;
  for (const r of routes) {
    if (!r.auth) {
      unguardedCount++;
      errors.push(
        `[Invariant 1 — No Unguarded Routes] ${r.method} ${r.path} is missing :auth (must declare :auth (jwt ...) or :auth public).`
      );
    }
  }
  checks.push({
    id: 'no-unguarded-routes',
    title: 'No unguarded routes',
    passed: unguardedCount === 0,
    detail: `${routes.length} endpoint(s) explicitly declare :auth public or :auth (jwt ...)`,
  });

  // Invariant 2: Closed-world RBAC
  let rbacErrors = 0;
  for (const r of routes) {
    if (r.auth && r.auth.mode === 'jwt') {
      if (r.auth.roles.length === 0) {
        rbacErrors++;
        errors.push(
          `[Invariant 2 — Closed-World RBAC] ${r.method} ${r.path} declares (jwt ...) with empty :roles.`
        );
      }
      for (const role of r.auth.roles) {
        if (!policy.roles[role]) {
          rbacErrors++;
          errors.push(
            `[Invariant 2 — Closed-World RBAC] Unknown role "${role}" on ${r.method} ${r.path}. Defined roles: ${Object.keys(policy.roles).join(', ')}.`
          );
        }
      }
      for (const scope of r.auth.scopes) {
        if (!policy.scopes.includes(scope)) {
          rbacErrors++;
          errors.push(
            `[Invariant 2 — Closed-World RBAC] Unknown scope "${scope}" on ${r.method} ${r.path}. Defined scopes: ${policy.scopes.join(', ')}.`
          );
        }
      }
    }
  }
  checks.push({
    id: 'closed-world-rbac',
    title: 'Closed-world RBAC registry',
    passed: rbacErrors === 0,
    detail: `${Object.keys(policy.roles).length} role(s) and ${policy.scopes.length} scope(s) verified against spec/policy.shen`,
  });

  // Invariant 3: Unrolled schema validity
  let schemaErrors = 0;
  let unrolledFields = 0;
  for (const r of routes) {
    if (r.bodySchema) {
      if (!schemas[r.bodySchema]) {
        schemaErrors++;
        errors.push(
          `[Invariant 3 — Unrolled Validation] Route ${r.method} ${r.path} references unknown :body schema "${r.bodySchema}".`
        );
      } else {
        unrolledFields += schemas[r.bodySchema].fields.length;
      }
    }
    if (r.responseSchema && !schemas[r.responseSchema]) {
      schemaErrors++;
      errors.push(
        `[Invariant 3 — Unrolled Validation] Route ${r.method} ${r.path} references unknown :response schema "${r.responseSchema}".`
      );
    }
  }
  checks.push({
    id: 'unrolled-validation',
    title: 'Unrolled LuaJIT schema guards',
    passed: schemaErrors === 0,
    detail: `${Object.keys(schemas).length} schema(s) lowered into ${unrolledFields} flat LuaJIT field guard(s)`,
  });

  if (errors.length > 0) {
    const err = new Error(errors.join('\n'));
    err.diagnostics = errors;
    err.checks = checks;
    throw err;
  }

  return checks;
}

// ---------------------------------------------------------------------------
// 4. Flat LuaJIT Code Generator (matches OpenResty / pyrex41/shen-lua spec)
// ---------------------------------------------------------------------------

function luaTableSet(values) {
  if (!values || values.length === 0) return '{}';
  const entries = values.map((v) => {
    const safeKey = /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(v)
      ? `${v} = true`
      : `[${JSON.stringify(v)}] = true`;
    return safeKey;
  });
  return `{ ${entries.join(', ')} }`;
}

function emitLuaModule(route, schemas) {
  const lines = [];
  const bodySchema = route.bodySchema ? schemas[route.bodySchema] : null;
  const isJwt = route.auth && route.auth.mode === 'jwt';
  const needsRepo = route.path !== '/v1/health';

  lines.push(`-- Auto-generated by shen-resty (edge/compiler.shen). Do not edit.`);
  lines.push(`-- Source: ${route.method} ${route.path} (${route.summary})`);
  lines.push(`local ngx    = ngx`);
  lines.push(`local type   = type`);
  lines.push(`local floor  = math.floor`);
  lines.push(`local concat = table.concat`);
  lines.push(`local cjson  = require("cjson.safe")`);
  if (isJwt) {
    lines.push(`local jwt    = require("resty.jwt")`);
    lines.push(`local JWT_SECRET = assert(os.getenv("JWT_SECRET"), "JWT_SECRET must be set")`);
  }
  if (needsRepo) {
    lines.push(`-- Hoisted outside M.content() so LuaJIT stays on trace`);
    lines.push(`local orders_repo = require("app.orders_repo")`);
  }
  lines.push(``);
  lines.push(`-- Compile-time lookup tables for O(1) RBAC/enum checks (no array scans)`);
  if (isJwt) {
    lines.push(`local ALLOWED_ROLES   = ${luaTableSet(route.auth.roles)}`);
    lines.push(`local REQUIRED_SCOPES = ${luaTableSet(route.auth.scopes)}`);
  }
  if (bodySchema) {
    for (const field of bodySchema.fields) {
      if (field.type === 'enum') {
        lines.push(`local ALLOWED_${field.name.toUpperCase()} = ${luaTableSet(field.values)}`);
      }
    }
  }
  lines.push(``);
  lines.push(`local M = {}`);
  lines.push(``);

  // Phase 1: M.access()
  lines.push(`-- Phase 1: access_by_lua_block`);
  lines.push(`function M.access()`);
  if (!isJwt) {
    lines.push(`  -- Explicitly declared :auth public in spec/routes.shen`);
    lines.push(`  ngx.ctx.sub = "anonymous"`);
    lines.push(`  ngx.ctx.role = "public"`);
    lines.push(`  ngx.ctx.scopes = ""`);
  } else {
    lines.push(`  local auth_hdr = ngx.var.http_authorization`);
    lines.push(`  if not auth_hdr or #auth_hdr > 4096 or auth_hdr:sub(1, 7) ~= "Bearer " then`);
    lines.push(`    ngx.status = 401`);
    lines.push(`    ngx.header["Content-Type"] = "application/json"`);
    lines.push(`    ngx.say('{"error":"missing_bearer_token"}')`);
    lines.push(`    return ngx.exit(401)`);
    lines.push(`  end`);
    lines.push(``);
    lines.push(`  local verified = jwt:verify(JWT_SECRET, auth_hdr:sub(8))`);
    lines.push(`  if not verified.verified then`);
    lines.push(`    ngx.status = 401`);
    lines.push(`    ngx.header["Content-Type"] = "application/json"`);
    lines.push(`    ngx.say('{"error":"invalid_token"}')`);
    lines.push(`    return ngx.exit(401)`);
    lines.push(`  end`);
    lines.push(``);
    lines.push(`  local payload = verified.payload`);
    lines.push(`  if not ALLOWED_ROLES[payload.role] then`);
    lines.push(`    ngx.status = 403`);
    lines.push(`    ngx.header["Content-Type"] = "application/json"`);
    lines.push(`    ngx.say('{"error":"forbidden_role"}')`);
    lines.push(`    return ngx.exit(403)`);
    lines.push(`  end`);
    lines.push(``);
    lines.push(`  -- O(1) scope verification against pre-parsed scope map`);
    lines.push(`  local scopes = payload.scopes`);
    for (const sc of route.auth.scopes) {
      lines.push(`  if not scopes or not scopes[${JSON.stringify(sc)}] then`);
      lines.push(`    ngx.status = 403`);
      lines.push(`    ngx.header["Content-Type"] = "application/json"`);
      lines.push(`    ngx.say('{"error":"missing_scope","scope":${JSON.stringify(sc)}}')`);
      lines.push(`    return ngx.exit(403)`);
      lines.push(`  end`);
    }
    lines.push(``);
    lines.push(`  -- Forward minimal flat context to upstream shen-jit core`);
    lines.push(`  ngx.ctx.sub = payload.sub`);
    lines.push(`  ngx.ctx.role = payload.role`);
    lines.push(`  local sl = payload.scope_list`);
    lines.push(`  ngx.ctx.scopes = sl and concat(sl, " ") or ""`);
  }
  lines.push(`end`);
  lines.push(``);

  // Phase 2: M.validate_body()
  lines.push(`-- Phase 2: Unrolled edge body validation before proxying to shen-jit core`);
  lines.push(`function M.validate_body()`);
  if (!bodySchema) {
    lines.push(`  -- Route has no :body schema`);
    lines.push(`  return true`);
  } else {
    lines.push(`  ngx.req.read_body()`);
    lines.push(`  local raw = ngx.req.get_body_data()`);
    lines.push(`  if not raw then`);
    lines.push(`    ngx.status = 400`);
    lines.push(`    ngx.header["Content-Type"] = "application/json"`);
    lines.push(`    ngx.say('{"error":"empty_body"}')`);
    lines.push(`    return ngx.exit(400)`);
    lines.push(`  end`);
    lines.push(``);
    lines.push(`  local body = cjson.decode(raw)`);
    lines.push(`  if not body or type(body) ~= "table" then`);
    lines.push(`    ngx.status = 400`);
    lines.push(`    ngx.header["Content-Type"] = "application/json"`);
    lines.push(`    ngx.say('{"error":"invalid_json"}')`);
    lines.push(`    return ngx.exit(400)`);
    lines.push(`  end`);
    lines.push(``);
    lines.push(`  local defaulted = false`);
    lines.push(`  -- Unrolled validator for ${bodySchema.name}`);
    for (const f of bodySchema.fields) {
      const v = f.name;
      lines.push(`  local ${v} = body.${v}`);
      if (f.type === 'string') {
        const conds = [`type(${v}) ~= "string"`];
        if (f.min !== undefined) conds.push(`#${v} < ${f.min}`);
        if (f.max !== undefined) conds.push(`#${v} > ${f.max}`);
        lines.push(`  if ${conds.join(' or ')} then`);
        lines.push(`    ngx.status = 422`);
        lines.push(`    ngx.header["Content-Type"] = "application/json"`);
        lines.push(`    ngx.say('{"error":"invalid_field","field":"${v}"}')`);
        lines.push(`    return ngx.exit(422)`);
        lines.push(`  end`);
      } else if (f.type === 'int') {
        const conds = [`type(${v}) ~= "number"`, `floor(${v}) ~= ${v}`];
        if (f.min !== undefined) conds.push(`${v} < ${f.min}`);
        if (f.max !== undefined) conds.push(`${v} > ${f.max}`);
        lines.push(`  if ${conds.join(' or ')} then`);
        lines.push(`    ngx.status = 422`);
        lines.push(`    ngx.header["Content-Type"] = "application/json"`);
        lines.push(`    ngx.say('{"error":"invalid_field","field":"${v}"}')`);
        lines.push(`    return ngx.exit(422)`);
        lines.push(`  end`);
      } else if (f.type === 'enum') {
        const tbl = `ALLOWED_${v.toUpperCase()}`;
        if (f.default !== undefined) {
          lines.push(`  if ${v} == nil then`);
          lines.push(`    ${v} = ${JSON.stringify(f.default)}`);
          lines.push(`    body.${v} = ${v}`);
          lines.push(`    defaulted = true`);
          lines.push(`  elseif not ${tbl}[${v}] then`);
        } else {
          lines.push(`  if not ${tbl}[${v}] then`);
        }
        lines.push(`    ngx.status = 422`);
        lines.push(`    ngx.header["Content-Type"] = "application/json"`);
        lines.push(`    ngx.say('{"error":"invalid_field","field":"${v}"}')`);
        lines.push(`    return ngx.exit(422)`);
        lines.push(`  end`);
      }
      lines.push(``);
    }
    lines.push(`  if defaulted then`);
    lines.push(`    ngx.req.set_body_data(cjson.encode(body))`);
    lines.push(`  end`);
    lines.push(`  ngx.ctx.validated_body = body`);
    lines.push(`  return body`);
  }
  lines.push(`end`);
  lines.push(``);

  // Phase 2b: M.content() for standalone edge-only OpenResty deployments
  lines.push(`-- Phase 2b: Standalone content_by_lua_block (used in edge-only mode without shen-jit proxy)`);
  lines.push(`function M.content()`);
  if (bodySchema) {
    lines.push(`  local body = M.validate_body()`);
    lines.push(`  local result = orders_repo.execute(${JSON.stringify(route.action)}, ngx.ctx.sub, body)`);
    lines.push(`  ngx.status = ${route.method === 'POST' && route.path === '/v1/orders' ? 201 : 200}`);
    lines.push(`  ngx.header["Content-Type"] = "application/json"`);
    lines.push(`  ngx.say(cjson.encode(result))`);
  } else if (route.path === '/v1/health') {
    lines.push(`  ngx.status = 200`);
    lines.push(`  ngx.header["Content-Type"] = "application/json"`);
    lines.push(`  ngx.say('{"status":"ok","tier":"openresty-edge-only"}')`);
  } else {
    lines.push(`  local result = orders_repo.execute(${JSON.stringify(route.action)}, ngx.ctx.sub, nil)`);
    lines.push(`  ngx.status = 200`);
    lines.push(`  ngx.header["Content-Type"] = "application/json"`);
    lines.push(`  ngx.say(cjson.encode(result))`);
  }
  lines.push(`end`);
  lines.push(``);
  lines.push(`return M`);
  lines.push(``);

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 5. Static OpenAPI 3.1.0 Generator
// ---------------------------------------------------------------------------

function emitOpenApi(schemas, routes) {
  const componentsSchemas = {};
  for (const [name, def] of Object.entries(schemas)) {
    const properties = {};
    const required = [];
    for (const f of def.fields) {
      if (f.type === 'string') {
        properties[f.name] = {
          type: 'string',
          ...(f.min !== undefined ? { minLength: f.min } : {}),
          ...(f.max !== undefined ? { maxLength: f.max } : {}),
        };
      } else if (f.type === 'int') {
        properties[f.name] = {
          type: 'integer',
          ...(f.min !== undefined ? { minimum: f.min } : {}),
          ...(f.max !== undefined ? { maximum: f.max } : {}),
        };
      } else if (f.type === 'enum') {
        properties[f.name] = {
          type: 'string',
          enum: f.values,
          ...(f.default !== undefined ? { default: f.default } : {}),
        };
      } else if (f.type === 'array') {
        properties[f.name] = { type: 'array', items: { type: 'object' } };
      } else {
        properties[f.name] = { type: 'boolean' };
      }
      if (f.default === undefined) {
        required.push(f.name);
      }
    }
    componentsSchemas[name] = {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
    };
  }

  const paths = {};
  for (const r of routes) {
    if (!paths[r.path]) paths[r.path] = {};
    const op = {
      operationId: r.slug,
      summary: r.summary,
      'x-shen-action': r.action,
      responses: {
        200: r.responseSchema
          ? {
              description: 'Success',
              content: {
                'application/json': {
                  schema: { $ref: `#/components/schemas/${r.responseSchema}` },
                },
              },
            }
          : { description: 'Success' },
        401: { description: 'Missing or invalid JWT (rejected at Tier 1 Edge)' },
        403: { description: 'RBAC scope/role rejected at Edge or Datalog ABAC denied at Core' },
        422: { description: 'Unrolled schema validation failed at Tier 1 Edge' },
      },
    };
    if (r.method === 'POST') {
      op.responses[201] = op.responses[200];
    }
    if (r.auth && r.auth.mode === 'jwt') {
      op.security = [{ bearerAuth: r.auth.scopes }];
      op['x-shen-roles'] = r.auth.roles;
      op['x-shen-scopes'] = r.auth.scopes;
    } else {
      op.security = [];
    }
    if (r.bodySchema) {
      op.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: { $ref: `#/components/schemas/${r.bodySchema}` },
          },
        },
      };
    }
    paths[r.path][r.method.toLowerCase()] = op;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Shen Two-Tier API (OpenResty Edge + shen-jit Core)',
      version: '1.0.0',
      description: 'Compiled directly from shen-api/spec/*.shen at build time.',
    },
    paths,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
      schemas: componentsSchemas,
    },
  };
}

// ---------------------------------------------------------------------------
// 6. Full Compile Entrypoint (reads disk -> verifies -> writes generated/)
// ---------------------------------------------------------------------------

export function readSpecSources() {
  return {
    schemas: fs.readFileSync(path.join(SPEC_DIR, 'schemas.shen'), 'utf8'),
    policy: fs.readFileSync(path.join(SPEC_DIR, 'policy.shen'), 'utf8'),
    routes: fs.readFileSync(path.join(SPEC_DIR, 'routes.shen'), 'utf8'),
  };
}

function writeFileAtomic(targetPath, content) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

export function compileSpecs({ sources = null, writeToDisk = true } = {}) {
  const startNs = process.hrtime.bigint();
  const src = sources || readSpecSources();

  const schemas = parseSchemasFile(src.schemas);
  const policy = parsePolicyFile(src.policy);
  const routes = parseRoutesFile(src.routes);
  const invariants = verifyInvariants(schemas, policy, routes);

  // Pre-index routes into O(1) lookup Map with precomputed O(1) role Sets
  const routeIndex = new Map();
  for (const r of routes) {
    r.roleSet = new Set(r.auth && r.auth.roles ? r.auth.roles : []);
    routeIndex.set(`${r.method} ${r.path}`, r);
  }

  const luaModules = {};
  for (const r of routes) {
    luaModules[`routes/${r.slug}.lua`] = emitLuaModule(r, schemas);
  }
  const openapi = emitOpenApi(schemas, routes);
  const openapiJson = JSON.stringify(openapi, null, 2) + '\n';

  if (writeToDisk) {
    fs.mkdirSync(GENERATED_ROUTES_DIR, { recursive: true });
    const expectedFiles = new Set(
      Object.keys(luaModules).map((rel) => path.basename(rel))
    );
    for (const existing of fs.readdirSync(GENERATED_ROUTES_DIR)) {
      if (existing.endsWith('.lua') && !expectedFiles.has(existing)) {
        fs.unlinkSync(path.join(GENERATED_ROUTES_DIR, existing));
      }
    }
    for (const [relPath, code] of Object.entries(luaModules)) {
      const target = path.resolve(GENERATED_DIR, relPath);
      if (!target.startsWith(GENERATED_DIR + path.sep)) {
        throw new Error('Blocked unsafe generated artifact path');
      }
      writeFileAtomic(target, code);
    }
    writeFileAtomic(path.join(GENERATED_DIR, 'openapi.json'), openapiJson);
  }

  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;

  return {
    compiledAt: new Date().toISOString(),
    elapsedMs: Number(elapsedMs.toFixed(2)),
    schemas,
    policy,
    routes,
    routeIndex,
    invariants,
    luaModules,
    openapi,
    openapiJson,
  };
}
