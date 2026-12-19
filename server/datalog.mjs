// Compiled Datalog policy engine derived from shen-api/spec/policy.shen
// Optimizations:
// - Facts pre-indexed into an O(1) Set keyed by predicate + argument tuple
// - Comparators hoisted to module scope (zero per-call closure allocations)
// - Rules pre-compiled with variable flags and pre-formatted labels
// - Fast-path short-circuit when detailed trace output is not requested

const COMPARATORS = Object.freeze({
  '<=': (a, b) => a <= b,
  '<': (a, b) => a < b,
  '>=': (a, b) => a >= b,
  '>': (a, b) => a > b,
  '=': (a, b) => a === b,
  '!=': (a, b) => a !== b,
});

function isVarTerm(term) {
  if (!term || typeof term !== 'object' || term.type !== 'symbol' || !term.value) {
    return false;
  }
  const code = term.value.charCodeAt(0);
  return (code >= 65 && code <= 90) || code === 95; // A-Z or _
}

function formatExpr(expr) {
  if (Array.isArray(expr)) {
    return `(${expr.map(formatExpr).join(' ')})`;
  }
  if (expr && typeof expr === 'object') {
    if (expr.type === 'string') return JSON.stringify(expr.value);
    return String(expr.value);
  }
  return String(expr);
}

function factKey(predicate, args) {
  if (args.length === 1) return `${predicate}\x00${String(args[0])}`;
  return `${predicate}\x00${args.map(String).join('\x00')}`;
}

function compileTerm(term) {
  if (isVarTerm(term)) {
    return { isVar: true, name: term.value };
  }
  if (term && typeof term === 'object' && 'value' in term) {
    return { isVar: false, value: term.value };
  }
  return { isVar: false, value: term };
}

function compileGoal(goal) {
  if (!Array.isArray(goal) || goal.length === 0) {
    return { kind: 'invalid', label: 'invalid_goal' };
  }
  const op = goal[0]?.value;
  if (op === 'not' && Array.isArray(goal[1])) {
    return {
      kind: 'not',
      inner: compileGoal(goal[1]),
      label: formatExpr(goal),
    };
  }
  if (COMPARATORS[op]) {
    return {
      kind: 'cmp',
      op,
      fn: COMPARATORS[op],
      left: compileTerm(goal[1]),
      right: compileTerm(goal[2]),
    };
  }
  return {
    kind: 'fact',
    predicate: op,
    args: goal.slice(1).map(compileTerm),
  };
}

function resolveCompiledTerm(ct, env) {
  return ct.isVar ? env[ct.name] : ct.value;
}

export class DatalogEngine {
  constructor(facts = [], rules = []) {
    this.factIndex = new Set();
    for (const f of facts) {
      this.factIndex.add(factKey(f.predicate, f.args));
    }

    // Pre-compile allowed/5 rules once at load/compile time
    this.compiledRules = [];
    for (let idx = 0; idx < rules.length; idx++) {
      const rule = rules[idx];
      if (rule.head.predicate !== 'allowed' || rule.head.args.length !== 5) {
        continue;
      }
      this.compiledRules.push({
        label: `rule#${idx + 1}: (allowed ${rule.head.args.map(formatExpr).join(' ')})`,
        headArgs: rule.head.args.map(compileTerm),
        body: rule.body.map(compileGoal),
      });
    }
  }

  hasFact(predicate, args) {
    return this.factIndex.has(factKey(predicate, args));
  }

  #evalGoalFast(goal, env) {
    if (goal.kind === 'not') {
      return !this.#evalGoalFast(goal.inner, env);
    }
    if (goal.kind === 'cmp') {
      const left = resolveCompiledTerm(goal.left, env);
      const right = resolveCompiledTerm(goal.right, env);
      return left !== undefined && right !== undefined && goal.fn(left, right);
    }
    if (goal.kind === 'fact') {
      const len = goal.args.length;
      if (len === 1) {
        const val = resolveCompiledTerm(goal.args[0], env);
        return this.factIndex.has(`${goal.predicate}\x00${String(val)}`);
      }
      const resolved = new Array(len);
      for (let i = 0; i < len; i++) {
        resolved[i] = resolveCompiledTerm(goal.args[i], env);
      }
      return this.hasFact(goal.predicate, resolved);
    }
    return false;
  }

  #evalGoalTraced(goal, env) {
    if (goal.kind === 'not') {
      const inner = this.#evalGoalTraced(goal.inner, env);
      return {
        ok: !inner.ok,
        detail: `${goal.label} => ${!inner.ok}`,
      };
    }
    if (goal.kind === 'cmp') {
      const left = resolveCompiledTerm(goal.left, env);
      const right = resolveCompiledTerm(goal.right, env);
      const ok = left !== undefined && right !== undefined && goal.fn(left, right);
      return {
        ok,
        detail: `(${goal.op} ${JSON.stringify(left)} ${JSON.stringify(right)}) => ${ok}`,
      };
    }
    if (goal.kind === 'fact') {
      const resolved = goal.args.map((a) => resolveCompiledTerm(a, env));
      const ok = this.hasFact(goal.predicate, resolved);
      return {
        ok,
        detail: `(${goal.predicate} ${resolved.map((a) => JSON.stringify(a)).join(' ')}) => ${ok}`,
      };
    }
    return { ok: false, detail: 'invalid_goal' };
  }

  queryAllowed({ sub, role, action, priority, quantity }, { trace = true } = {}) {
    const queryTuple = [sub, role, action, priority, quantity];
    const evaluations = trace ? [] : null;
    let matchedRule = null;

    for (let idx = 0; idx < this.compiledRules.length; idx++) {
      const rule = this.compiledRules[idx];
      const env = Object.create(null);
      let headMatches = true;

      for (let i = 0; i < 5; i++) {
        const param = rule.headArgs[i];
        const actual = queryTuple[i];
        if (param.isVar) {
          if (param.name in env && env[param.name] !== actual) {
            headMatches = false;
            break;
          }
          env[param.name] = actual;
        } else if (param.value !== actual) {
          headMatches = false;
          break;
        }
      }

      if (!headMatches) {
        if (trace) {
          evaluations.push({
            rule: rule.label,
            matched: false,
            phase: 'head-unification',
            trace: 'Head pattern did not unify with query tuple',
          });
        }
        continue;
      }

      if (!trace) {
        let allBodyOk = true;
        for (let g = 0; g < rule.body.length; g++) {
          if (!this.#evalGoalFast(rule.body[g], env)) {
            allBodyOk = false;
            break;
          }
        }
        if (allBodyOk) {
          return {
            allowed: true,
            matchedRule: rule.label,
            query: { sub, role, action, priority, quantity },
            evaluations: [],
          };
        }
        continue;
      }

      const goalTraces = [];
      let allBodyOk = true;
      for (let g = 0; g < rule.body.length; g++) {
        const res = this.#evalGoalTraced(rule.body[g], env);
        goalTraces.push(res.detail);
        if (!res.ok) {
          allBodyOk = false;
          break;
        }
      }

      evaluations.push({
        rule: rule.label,
        matched: allBodyOk,
        phase: 'body-evaluation',
        trace: goalTraces.join(' ∧ '),
      });

      if (allBodyOk && !matchedRule) {
        matchedRule = rule.label;
      }
    }

    return {
      allowed: matchedRule !== null,
      matchedRule,
      query: { sub, role, action, priority, quantity },
      evaluations: evaluations || [],
    };
  }
}
