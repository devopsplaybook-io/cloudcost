import { Span } from "@opentelemetry/sdk-trace";
import axios from "axios";
import { OTelLogger } from "../OTelContext";
import { GetErrorStatusCode, WithRetry } from "../Retry";
import {
  COST_HTTP_TIMEOUT_MS,
  ToFiniteNumber,
  BalanceFetchResult,
  AITokenBalance,
  AITokenBucket,
} from "./CostBreakdownInterface";
import { WithFetchSpan } from "./FetchSpan";
import { BalanceErrorResult, ValidateEnvelope } from "./BalanceEnvelope";

const logger = OTelLogger().createModuleLogger("QoderCost");

export const QODER_DEFAULT_API_BASE = "https://openapi.qoder.sh";
const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;

export interface QoderQuotaUsage {
  totalUsagePercent?: number;
  isQuotaExceeded?: boolean;
}

export interface QoderFetchResult extends BalanceFetchResult<AITokenBalance> {
  usage?: QoderQuotaUsage;
}

interface CachedJobToken {
  personalToken: string;
  baseUrl: string;
  token: string;
  expiresAtMs: number;
}

let cachedJobToken: CachedJobToken | null = null;

export function QoderClearTokenCache(): void {
  cachedJobToken = null;
}

export function ValidateQoderApiBase(apiBase: string): string | undefined {
  try {
    const url = new URL(apiBase);
    if (url.protocol === "https:") {
      return undefined;
    }
  } catch {
    // fall through to the invalid configuration message
  }
  return `QODER_API_BASE must be a valid https URL (got '${apiBase}')`;
}

function getApiBase(): string {
  const configured = (process.env.QODER_API_BASE || "").trim();
  const base = configured || QODER_DEFAULT_API_BASE;
  const error = ValidateQoderApiBase(base);
  if (error) {
    throw new Error(error);
  }
  return base.replace(/\/+$/, "");
}

function getMachineId(): string | undefined {
  return (process.env.QODER_MACHINE_ID || "").trim() || undefined;
}

function parseExpiresAtMs(
  data: Record<string, unknown> | undefined,
  nowMs: number,
): number | undefined {
  const expiresAt = data?.expires_at;
  if (
    typeof expiresAt === "number" &&
    Number.isFinite(expiresAt) &&
    expiresAt > 0
  ) {
    return expiresAt;
  }
  if (typeof expiresAt === "string" && expiresAt.trim() !== "") {
    const parsed = Date.parse(expiresAt);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  const expiresIn = ToFiniteNumber(data?.expires_in);
  if (expiresIn !== undefined && expiresIn > 0) {
    return nowMs + expiresIn;
  }
  return undefined;
}

async function exchangeJobToken(
  baseUrl: string,
  personalToken: string,
  machineId: string | undefined,
  span: Span,
): Promise<{ token?: string; expiresAtMs?: number; error?: string }> {
  const body: Record<string, string> = { personal_token: personalToken };
  if (machineId) {
    body.machine_id = machineId;
  }

  let response;
  try {
    response = await WithRetry(
      () =>
        axios.post(`${baseUrl}/api/v1/jobToken/exchange`, body, {
          headers: { Accept: "application/json" },
          timeout: COST_HTTP_TIMEOUT_MS,
        }),
      {
        onRetry: (err, attempt, delayMs) =>
          logger.warn(
            `Qoder token exchange request failed (attempt ${attempt}): ${(err as Error).message}, retrying in ${delayMs} ms`,
            span,
          ),
      },
    );
  } catch (err) {
    const status = GetErrorStatusCode(err);
    if (status === undefined) {
      throw err;
    }
    const error = `Qoder token exchange failed: HTTP ${status}`;
    logger.warn(error, span);
    return { error };
  }

  const data = response?.data as Record<string, unknown> | undefined;
  const token = typeof data?.token === "string" ? data.token.trim() : "";
  const check = ValidateEnvelope(
    data,
    () => token !== "",
    () => "Qoder token exchange failed: invalid response payload",
  );
  if (!check.ok) {
    logger.warn(check.error, span);
    return { error: check.error };
  }

  return { token, expiresAtMs: parseExpiresAtMs(data, Date.now()) };
}

async function getJobToken(
  baseUrl: string,
  personalToken: string,
  machineId: string | undefined,
  forceExchange: boolean,
  span: Span,
): Promise<{ token?: string; error?: string }> {
  if (
    !forceExchange &&
    cachedJobToken &&
    cachedJobToken.personalToken === personalToken &&
    cachedJobToken.baseUrl === baseUrl &&
    Date.now() < cachedJobToken.expiresAtMs - TOKEN_REFRESH_SKEW_MS
  ) {
    return { token: cachedJobToken.token };
  }

  const outcome = await exchangeJobToken(baseUrl, personalToken, machineId, span);
  if (outcome.error || !outcome.token) {
    cachedJobToken = null;
    return { error: outcome.error ?? "Qoder token exchange failed" };
  }

  if (outcome.expiresAtMs !== undefined && outcome.expiresAtMs > Date.now()) {
    cachedJobToken = {
      personalToken,
      baseUrl,
      token: outcome.token,
      expiresAtMs: outcome.expiresAtMs,
    };
  } else {
    // Without a usable expiry the token is not cached, so it is exchanged
    // again on the next call instead of being reused past its lifetime.
    cachedJobToken = null;
  }

  return { token: outcome.token };
}

async function fetchUsage(baseUrl: string, token: string, span: Span) {
  return WithRetry(
    () =>
      axios.get(`${baseUrl}/api/v2/quota/usage`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        timeout: COST_HTTP_TIMEOUT_MS,
      }),
    {
      onRetry: (err, attempt, delayMs) =>
        logger.warn(
          `Qoder usage request failed (attempt ${attempt}): ${(err as Error).message}, retrying in ${delayMs} ms`,
          span,
        ),
    },
  );
}

function quotaRemaining(
  data: Record<string, unknown> | undefined,
  field: string,
  label: string,
  span: Span,
): number | undefined {
  const raw = (data?.[field] as Record<string, unknown> | undefined)?.remaining;
  const value = ToFiniteNumber(raw);
  if (value === undefined) {
    logger.warn(
      `Qoder ${label} quota is missing or not a finite number; reporting it as unknown`,
      span,
    );
  }
  return value;
}

function dedicatedRemaining(
  data: Record<string, unknown> | undefined,
  span: Span,
): number | undefined {
  const packages = data?.dedicatedResourcePackages;
  if (!Array.isArray(packages)) {
    logger.warn(
      "Qoder dedicated resource packages are missing or not an array; reporting the dedicated bucket as unknown",
      span,
    );
    return undefined;
  }
  if (packages.length === 0) {
    return 0;
  }
  let total = 0;
  let validCount = 0;
  for (const pkg of packages) {
    const remaining = ToFiniteNumber(
      (pkg as Record<string, unknown> | undefined)?.remaining,
    );
    if (remaining === undefined) {
      logger.warn(
        "Qoder dedicated resource package has a missing or non-finite remaining value; skipping it",
        span,
      );
      continue;
    }
    total += remaining;
    validCount++;
  }
  if (validCount === 0) {
    logger.warn(
      "Qoder dedicated resource packages have no finite remaining value; reporting the dedicated bucket as unknown",
      span,
    );
    return undefined;
  }
  return total;
}

export async function QoderGetBalance(
  context: Span,
): Promise<QoderFetchResult> {
  return WithFetchSpan(
    "QoderGetBalance",
    context,
    async (span): Promise<QoderFetchResult> => {
      const personalToken = (
        process.env.QODER_PERSONAL_ACCESS_TOKEN || ""
      ).trim();
      if (!personalToken) {
        throw new Error("Missing QODER_PERSONAL_ACCESS_TOKEN");
      }

      const baseUrl = getApiBase();
      const machineId = getMachineId();

      let tokenResult = await getJobToken(
        baseUrl,
        personalToken,
        machineId,
        false,
        span,
      );
      if (tokenResult.error || !tokenResult.token) {
        const error = tokenResult.error ?? "Qoder token exchange failed";
        return BalanceErrorResult<AITokenBalance>(error);
      }
      let token = tokenResult.token;

      let response;
      try {
        response = await fetchUsage(baseUrl, token, span);
      } catch (err) {
        if (GetErrorStatusCode(err) !== 401) {
          throw err;
        }
        cachedJobToken = null;
        tokenResult = await getJobToken(
          baseUrl,
          personalToken,
          machineId,
          true,
          span,
        );
        if (tokenResult.error || !tokenResult.token) {
          const error = tokenResult.error ?? "Qoder token exchange failed";
          return BalanceErrorResult<AITokenBalance>(error);
        }
        token = tokenResult.token;
        try {
          response = await fetchUsage(baseUrl, token, span);
        } catch (retryErr) {
          if (GetErrorStatusCode(retryErr) !== 401) {
            throw retryErr;
          }
          const error = "Qoder usage API unauthorized after token refresh";
          logger.warn(error, span);
          return BalanceErrorResult<AITokenBalance>(error);
        }
      }

      const data = response?.data as Record<string, unknown> | undefined;
      const balances: AITokenBalance[] = [];
      const addBalance = (bucket: AITokenBucket, remaining: number): void => {
        balances.push({
          provider: "qoder",
          bucket,
          remaining: parseFloat(remaining.toFixed(2)),
        });
      };

      const plan = quotaRemaining(data, "userQuota", "plan", span);
      if (plan !== undefined) {
        addBalance("plan", plan);
      }
      const addon = quotaRemaining(data, "addOnQuota", "add-on", span);
      if (addon !== undefined) {
        addBalance("addon", addon);
      }
      const dedicated = dedicatedRemaining(data, span);
      if (dedicated !== undefined) {
        addBalance("dedicated", dedicated);
      }

      const usage: QoderQuotaUsage = {};
      const totalUsagePercentRaw = ToFiniteNumber(data?.totalUsagePercentage);
      if (totalUsagePercentRaw !== undefined) {
        usage.totalUsagePercent =
          totalUsagePercentRaw <= 1
            ? totalUsagePercentRaw * 100
            : totalUsagePercentRaw;
      }
      if (typeof data?.isQuotaExceeded === "boolean") {
        usage.isQuotaExceeded = data.isQuotaExceeded;
      }

      for (const b of balances) {
        logger.info(`Qoder ${b.bucket} balance: ${b.remaining} credits`, span);
      }
      return Object.keys(usage).length > 0
        ? { balances, usage }
        : { balances };
    },
    { errorOf: (r) => r.error },
  );
}
