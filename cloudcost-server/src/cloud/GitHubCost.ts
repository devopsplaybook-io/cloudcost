import { Span } from "@opentelemetry/sdk-trace";
import axios from "axios";
import { OTelLogger, OTelTracer } from "../OTelContext";
import { Config } from "../Config";
import { WithRetry } from "../Retry";
import {
  COST_HTTP_TIMEOUT_MS,
  CostBreakdownInterface,
  RequireFiniteAmount,
} from "./CostBreakdownInterface";

const logger = OTelLogger().createModuleLogger("GitHubCost");

const GITHUB_API_BASE = "https://api.github.com";

interface GitHubUsageItem {
  product?: string;
  sku?: string;
  netAmount?: number;
}

interface GitHubUsageResponse {
  usageItems?: GitHubUsageItem[];
}

export async function GitHubGetMonthCurrent(
  context: Span,
  config?: Config,
): Promise<CostBreakdownInterface> {
  const span = OTelTracer().startSpan("GitHubCostGetMonthCurrent", context);

  try {
    const token = process.env.GITHUB_TOKEN || "";
    const account =
      process.env.GITHUB_ACCOUNT || config?.GITHUB_ACCOUNT || "";
    const accountType =
      process.env.GITHUB_ACCOUNT_TYPE ||
      config?.GITHUB_ACCOUNT_TYPE ||
      "organization";

    const missing = [
      !token && "GITHUB_TOKEN",
      !account && "GITHUB_ACCOUNT",
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new Error(`Missing GitHub configuration: ${missing.join(", ")}`);
    }
    if (accountType !== "organization" && accountType !== "user") {
      throw new Error(
        "Invalid GITHUB_ACCOUNT_TYPE: expected 'organization' or 'user'",
      );
    }

    const now = new Date();
    const endpoint =
      accountType === "organization" ? "organizations" : "users";
    const response = await WithRetry(
      () =>
        axios.get<GitHubUsageResponse>(
          `${GITHUB_API_BASE}/${endpoint}/${encodeURIComponent(account)}/settings/billing/usage`,
          {
            headers: {
              Accept: "application/vnd.github+json",
              Authorization: `Bearer ${token}`,
              "X-GitHub-Api-Version": "2026-03-10",
            },
            params: {
              year: now.getUTCFullYear(),
              month: now.getUTCMonth() + 1,
            },
            timeout: COST_HTTP_TIMEOUT_MS,
          },
        ),
      {
        onRetry: (err, attempt, delayMs) =>
          logger.warn(
            `GitHub billing request failed (attempt ${attempt}): ${(err as Error).message}, retrying in ${delayMs} ms`,
            span,
          ),
      },
    );

    const services: Record<string, number> = {};
    let total = 0;
    for (const item of response.data?.usageItems ?? []) {
      const service = [item.product, item.sku].filter(Boolean).join(" / ");
      const key = service || "unknown_service";
      const amount =
        item.netAmount === undefined
          ? 0
          : RequireFiniteAmount(item.netAmount, "GitHub netAmount");
      services[key] = (services[key] || 0) + amount;
      total += amount;
    }

    for (const [service, amount] of Object.entries(services)) {
      const rounded = parseFloat(amount.toFixed(2));
      if (rounded === 0) {
        delete services[service];
      } else {
        services[service] = rounded;
      }
    }
    span.end();
    return { total: parseFloat(total.toFixed(2)), services };
  } catch (err) {
    span.setStatus({ code: 2, message: (err as Error).message });
    span.end();
    throw err;
  }
}
