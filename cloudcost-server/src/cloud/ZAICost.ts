import { Span } from "@opentelemetry/sdk-trace";
import axios from "axios";
import { OTelLogger } from "../OTelContext";
import { WithRetry } from "../Retry";
import {
  COST_HTTP_TIMEOUT_MS,
  ToFiniteNumber,
  BalanceFetchResult,
} from "./CostBreakdownInterface";
import { WithFetchSpan } from "./FetchSpan";
import { BalanceErrorResult, ValidateEnvelope } from "./BalanceEnvelope";

const logger = OTelLogger().createModuleLogger("ZAICost");

const ZAI_API_BASE = "https://api.z.ai";

export interface ZAIBalance {
  currency: string;
  available_balance: number;
}

export async function ZAIGetBalance(
  context: Span,
): Promise<BalanceFetchResult<ZAIBalance>> {
  return WithFetchSpan(
    "ZAIGetBalance",
    context,
    async (span) => {
      const apiKey = process.env.ZAI_API_KEY || "";

      if (!apiKey) {
        throw new Error("Missing ZAI_API_KEY");
      }

      const response = await WithRetry(
        () =>
          axios.get(
            `${ZAI_API_BASE}/api/biz/account/query-customer-account-report`,
            {
              headers: {
                Authorization: `Bearer ${apiKey}`,
                Accept: "application/json",
              },
              timeout: COST_HTTP_TIMEOUT_MS,
            },
          ),
        {
          onRetry: (err, attempt, delayMs) =>
            logger.warn(
              `Z.AI balance request failed (attempt ${attempt}): ${(err as Error).message}, retrying in ${delayMs} ms`,
              span,
            ),
        },
      );

      const data = response.data;
      // The account API answers HTTP 200 with success=false on business errors
      // (e.g. code 1000 "Authentication Failed" for an invalid key), so the
      // envelope must be checked before reading the balance. Such errors are
      // non-fatal: report a config error and return empty instead of throwing,
      // so the fetcher stays non-fatal like the other providers.
      const check = ValidateEnvelope(
        data,
        (d) => d?.success === true && d?.code === 200,
        (d) =>
          `Z.AI account API returned success=false: ${d?.msg || "invalid response"}`,
      );
      if (!check.ok) {
        logger.warn(check.error, span);
        return BalanceErrorResult<ZAIBalance>(check.error);
      }

      const balances: ZAIBalance[] = [];

      if (data?.data?.availableBalance !== undefined) {
        const balance = ToFiniteNumber(data.data.availableBalance);
        if (balance === undefined) {
          logger.warn(
            "Z.AI balance is missing or not a finite number; reporting it as unknown",
            span,
          );
        } else {
          balances.push({
            currency: "USD",
            available_balance: parseFloat(balance.toFixed(2)),
          });
        }
      }

      for (const b of balances) {
        logger.info(`Z.AI balance: ${b.available_balance} ${b.currency}`, span);
      }
      return { balances };
    },
    { errorOf: (r) => r.error },
  );
}
