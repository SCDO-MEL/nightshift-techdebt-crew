export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

const SKU_PATTERN = /^[A-Z0-9][A-Z0-9-]{2,31}$/;
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{2,63}$/;

export function validateSku(raw: string): ValidationResult<string> {
  const normalized = raw.trim().toUpperCase();
  if (!SKU_PATTERN.test(normalized)) {
    return { ok: false, error: `Invalid SKU "${raw}": expected 3-32 alphanumeric/hyphen characters` };
  }
  return { ok: true, value: normalized };
}

export function validateEntityId(raw: string, label: string): ValidationResult<string> {
  const trimmed = raw.trim();
  if (!ID_PATTERN.test(trimmed)) {
    return { ok: false, error: `Invalid ${label} "${raw}": expected 3-64 alphanumeric/_/- characters` };
  }
  return { ok: true, value: trimmed };
}

export function validatePositiveInteger(value: number, label: string): ValidationResult<number> {
  if (!Number.isInteger(value) || value <= 0) {
    return { ok: false, error: `Invalid ${label}: must be a positive integer` };
  }
  return { ok: true, value };
}

export function validateNonNegativeCents(cents: number, label: string): ValidationResult<number> {
  if (!Number.isInteger(cents) || cents < 0) {
    return { ok: false, error: `Invalid ${label}: must be a non-negative integer in cents` };
  }
  return { ok: true, value: cents };
}
