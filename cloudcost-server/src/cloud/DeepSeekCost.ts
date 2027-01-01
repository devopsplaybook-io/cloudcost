import { Span } from "@opentelemetry/sdk-trace";
import axios from "axios";
import { OTelLogger } from "../OTelContext";
import { WithRetry } from "../Retry";
import { COST_HTTP_TIMEOUT_MS, ToFiniteNumber } from "./CostBreakdownInterface";
import { WithFetchSpan } from "./FetchSpan";
import { ValidateEnvelope } from "./BalanceEnvelope";

const logger = OTelLogger().createModuleLogger("DeepSeekCost");

const DEEPSEEK_API_BASE = "https://api.deepseek.com";

export interface DeepSeekBalance {
  currency: string;
  total_balance: number;
}

export async function DeepSeekGetBalance(
  context: Span,
): Promise<DeepSeekBalance[]> {
  return WithFetchSpan("DeepSeekGetBalance", context, async (span) => {
    const apiKey = process.env.DEEPSEEK_API_KEY || "";

    if (!apiKey) {
      throw new Error("Missing DEEPSEEK_API_KEY");
    }

    const response = await WithRetry(
      () =>
        axios.get(`${DEEPSEEK_API_BASE}/user/balance`, {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/json",
          },
          timeout: COST_HTTP_TIMEOUT_MS,
        }),
      {
        onRetry: (err, attempt, delayMs) =>
          logger.warn(
            `DeepSeek balance request failed (attempt ${attempt}): ${(err as Error).message}, retrying in ${delayMs} ms`,
            span,
          ),
      },
    );

    const data = response.data;
    const check = ValidateEnvelope(
      data,
      (d) => Array.isArray(d?.balance_infos),
      () =>
        "DeepSeek balance API returned an invalid payload: balance_infos must be an array",
    );
    if (!check.ok) {
      throw new Error(check.error);
    }
    const balances: DeepSeekBalance[] = [];

    for (const info of data.balance_infos) {
      const currency = (info.currency as string) || "USD";
      const balance = ToFiniteNumber(info.total_balance);
      if (balance === undefined) {
        logger.warn(
          `DeepSeek balance in ${currency} is missing or not a finite number; reporting it as unknown`,
          span,
        );
        continue;
      }
      balances.push({
        currency,
        total_balance: parseFloat(balance.toFixed(2)),
      });
    }

    for (const b of balances) {
      logger.info(`DeepSeek balance: ${b.total_balance} ${b.currency}`, span);
    }
    return balances;
  });
}
