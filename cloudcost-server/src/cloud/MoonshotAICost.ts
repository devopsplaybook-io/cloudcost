import { Span } from "@opentelemetry/sdk-trace";
import axios from "axios";
import { OTelLogger } from "../OTelContext";
import { WithRetry } from "../Retry";
import { COST_HTTP_TIMEOUT_MS, ToFiniteNumber } from "./CostBreakdownInterface";
import { WithFetchSpan } from "./FetchSpan";
import { ValidateEnvelope } from "./BalanceEnvelope";

const logger = OTelLogger().createModuleLogger("MoonshotAICost");

const MOONSHOTAI_API_BASE = "https://api.moonshot.ai";

export interface MoonshotAIBalance {
  currency: string;
  available_balance: number;
}

export async function MoonshotAIGetBalance(
  context: Span,
): Promise<MoonshotAIBalance[]> {
  return WithFetchSpan("MoonshotAIGetBalance", context, async (span) => {
    const apiKey = process.env.MOONSHOTAI_API_KEY || "";

    if (!apiKey) {
      throw new Error("Missing MOONSHOTAI_API_KEY");
    }

    const response = await WithRetry(
      () =>
        axios.get(`${MOONSHOTAI_API_BASE}/v1/users/me/balance`, {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/json",
          },
          timeout: COST_HTTP_TIMEOUT_MS,
        }),
      {
        onRetry: (err, attempt, delayMs) =>
          logger.warn(
            `Moonshot AI balance request failed (attempt ${attempt}): ${(err as Error).message}, retrying in ${delayMs} ms`,
            span,
          ),
      },
    );

    const data = response.data;
    const check = ValidateEnvelope(
      data,
      (d) => d?.data?.available_balance !== undefined,
      () =>
        "Moonshot AI balance API returned an invalid payload: missing data.available_balance",
    );
    if (!check.ok) {
      throw new Error(check.error);
    }
    const balances: MoonshotAIBalance[] = [];

    const balance = ToFiniteNumber(data.data.available_balance);
    if (balance === undefined) {
      logger.warn(
        "Moonshot AI balance is missing or not a finite number; reporting it as unknown",
        span,
      );
    } else {
      balances.push({
        currency: "USD",
        available_balance: parseFloat(balance.toFixed(2)),
      });
    }

    for (const b of balances) {
      logger.info(
        `Moonshot AI balance: ${b.available_balance} ${b.currency}`,
        span,
      );
    }
    return balances;
  });
}
