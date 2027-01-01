import { Span } from "@opentelemetry/sdk-trace";
import axios from "axios";
import { OTelLogger } from "../OTelContext";
import { WithRetry } from "../Retry";
import {
  COST_HTTP_TIMEOUT_MS,
  CostBreakdownInterface,
  RequireFiniteAmount,
} from "./CostBreakdownInterface";
import { WithFetchSpan } from "./FetchSpan";

const logger = OTelLogger().createModuleLogger("CloudflareCost");

const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
const ZONES_PER_PAGE = 50;
const ZONES_MAX_PAGES = 100;

async function getWithRetry(
  url: string,
  options: Parameters<typeof axios.get>[1],
  span: Span,
) {
  return WithRetry(() => axios.get(url, options), {
    onRetry: (err, attempt, delayMs) =>
      logger.warn(
        `Cloudflare request to ${url} failed (attempt ${attempt}): ${(err as Error).message}, retrying in ${delayMs} ms`,
        span,
      ),
  });
}

interface Subscription {
  price?: number;
  rate_plan?: { id?: string; description?: string };
  state?: string;
  zone?: { name?: string };
}

interface Zone {
  id?: string;
  name?: string;
  plan?: { name?: string; price?: number };
}

export async function CloudflareGetMonthCurrent(
  context: Span,
): Promise<CostBreakdownInterface> {
  return WithFetchSpan(
    "CloudflareCostGetMonthCurrent",
    context,
    async (span) => {
      const apiToken = process.env.CLOUDFLARE_API_TOKEN || "";
      const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || "";

      const missing = [
        !apiToken && "CLOUDFLARE_API_TOKEN",
        !accountId && "CLOUDFLARE_ACCOUNT_ID",
      ].filter(Boolean);
      if (missing.length > 0) {
        throw new Error(
          `Missing Cloudflare configuration: ${missing.join(", ")}`,
        );
      }

      const headers = {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      };

      const services: Record<string, number> = {};

      // Account-level subscriptions (Workers, R2, Stream, etc.)
      const subResponse = await getWithRetry(
        `${CLOUDFLARE_API_BASE}/accounts/${accountId}/subscriptions`,
        { headers, timeout: COST_HTTP_TIMEOUT_MS },
        span,
      );
      const accountSubs: Subscription[] = subResponse.data?.result ?? [];
      for (const sub of accountSubs) {
        if (sub.state === "Cancelled" || sub.state === "Expired") continue;
        const price =
          sub.price === undefined
            ? 0
            : RequireFiniteAmount(sub.price, "Cloudflare subscription price");
        if (price === 0) continue;
        const name =
          sub.rate_plan?.description || sub.rate_plan?.id || "unknown_service";
        services[name] = parseFloat(((services[name] || 0) + price).toFixed(2));
      }

      // Zone-level plan subscriptions (Pro, Business, Enterprise per zone);
      // paginate so accounts with more than one page of zones are not
      // underreported.
      let page = 1;
      let totalPages = 1;
      let capWarned = false;
      while (page <= totalPages) {
        const zonesResponse = await getWithRetry(
          `${CLOUDFLARE_API_BASE}/zones`,
          {
            headers,
            timeout: COST_HTTP_TIMEOUT_MS,
            params: {
              "account.id": accountId,
              per_page: ZONES_PER_PAGE,
              page,
            },
          },
          span,
        );
        const zones: Zone[] = zonesResponse.data?.result ?? [];
        for (const zone of zones) {
          const planName = zone.plan?.name;
          const planPrice =
            zone.plan?.price === undefined
              ? 0
              : RequireFiniteAmount(
                  zone.plan.price,
                  "Cloudflare zone plan price",
                );
          if (!planName || planPrice === 0) continue;
          const key = `Zone Plan: ${planName}`;
          services[key] = parseFloat(
            ((services[key] || 0) + planPrice).toFixed(2),
          );
        }
        const resultInfo = zonesResponse.data?.result_info;
        const reportedPages =
          typeof resultInfo?.total_pages === "number"
            ? resultInfo.total_pages
            : 1;
        if (reportedPages > ZONES_MAX_PAGES) {
          if (!capWarned) {
            logger.warn(
              `Cloudflare zone pagination reached the ${ZONES_MAX_PAGES}-page cap; results may be truncated`,
              span,
            );
            capWarned = true;
          }
          totalPages = ZONES_MAX_PAGES;
        } else {
          totalPages = reportedPages;
        }
        page += 1;
      }

      for (const [service, amount] of Object.entries(services)) {
        if (amount === 0) delete services[service];
      }

      let total = 0;
      for (const v of Object.values(services)) total += v;
      total = parseFloat(total.toFixed(2));

      return { total, services };
    },
  );
}
