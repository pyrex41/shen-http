// Shared compiled schema validator derived from shen-api/spec/schemas.shen
// Used by Tier 1 Edge (validate_body / content) and Tier 2 Core in standalone core-only mode.

export function validateSchemaBody(schema, rawText) {
  if (!rawText || rawText.trim().length === 0) {
    return { ok: false, status: 400, payload: { error: 'empty_body' } };
  }
  let body;
  try {
    body = JSON.parse(rawText);
  } catch {
    return { ok: false, status: 400, payload: { error: 'invalid_json' } };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, payload: { error: 'invalid_json' } };
  }

  const normalized = { ...body };
  for (const f of schema.fields) {
    const val = normalized[f.name];
    if (f.type === 'string') {
      if (typeof val !== 'string') {
        return {
          ok: false,
          status: 422,
          payload: { error: 'invalid_field', field: f.name, reason: 'expected_string' },
        };
      }
      if (f.min !== undefined && val.length < f.min) {
        return {
          ok: false,
          status: 422,
          payload: { error: 'invalid_field', field: f.name, reason: `min_length_${f.min}` },
        };
      }
      if (f.max !== undefined && val.length > f.max) {
        return {
          ok: false,
          status: 422,
          payload: { error: 'invalid_field', field: f.name, reason: `max_length_${f.max}` },
        };
      }
    } else if (f.type === 'int') {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        return {
          ok: false,
          status: 422,
          payload: { error: 'invalid_field', field: f.name, reason: 'expected_int' },
        };
      }
      if (f.min !== undefined && val < f.min) {
        return {
          ok: false,
          status: 422,
          payload: { error: 'invalid_field', field: f.name, reason: `min_${f.min}` },
        };
      }
      if (f.max !== undefined && val > f.max) {
        return {
          ok: false,
          status: 422,
          payload: { error: 'invalid_field', field: f.name, reason: `max_${f.max}` },
        };
      }
    } else if (f.type === 'enum') {
      if (val === undefined || val === null) {
        if (f.default !== undefined) {
          normalized[f.name] = f.default;
        } else {
          return {
            ok: false,
            status: 422,
            payload: { error: 'invalid_field', field: f.name, reason: 'required_enum' },
          };
        }
      } else if (!f.values.includes(val)) {
        return {
          ok: false,
          status: 422,
          payload: { error: 'invalid_field', field: f.name, reason: 'invalid_enum_value' },
        };
      }
    }
  }
  return { ok: true, body: normalized };
}
