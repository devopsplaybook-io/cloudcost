import { BalanceFetchResult } from "./CostBreakdownInterface";

export type EnvelopeValidation =
  | { ok: true }
  | { ok: false; error: string };

export function ValidateEnvelope<T>(
  data: T,
  isValid: (data: T) => boolean,
  describeError: (data: T) => string,
): EnvelopeValidation {
  return isValid(data)
    ? { ok: true }
    : { ok: false, error: describeError(data) };
}

export function BalanceErrorResult<T>(error: string): BalanceFetchResult<T> {
  return { balances: [], error };
}
