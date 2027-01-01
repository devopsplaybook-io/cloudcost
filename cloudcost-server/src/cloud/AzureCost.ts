import { Span } from "@opentelemetry/sdk-trace";
import { OTelLogger, OTelTracer } from "../OTelContext";
import { CostManagementClient } from "@azure/arm-costmanagement";
import { ClientSecretCredential } from "@azure/identity";
import axios from "axios";
import { WithRetry } from "../Retry";
import {
  COST_HTTP_TIMEOUT_MS,
  CostBreakdownInterface,
  RequireFiniteAmount,
} from "./CostBreakdownInterface";
import { GetUtcMonthWindow } from "./MonthWindow";

const logger = OTelLogger().createModuleLogger("AzureCost");

const MAX_ATTEMPTS = 4;
// The query is grouped by ServiceName, so pages are expected to stay well
// below Azure's 5,000-row limit; the cap protects against a looping nextLink.
const MAX_PAGES = 20;
const AZURE_MANAGEMENT_SCOPE = "https://management.azure.com/.default";

type UsageParameters = Parameters<CostManagementClient["query"]["usage"]>[1];
// 1.1.0 types a 204 (no content) response as `void` instead of `undefined`, and
// `NonNullable` does not strip `void` from a union, so narrow explicitly here.
type UsageResult = Exclude<
  Awaited<ReturnType<CostManagementClient["query"]["usage"]>>,
  void
>;

interface UsagePage {
  columns: NonNullable<UsageResult["columns"]>;
  rows: NonNullable<UsageResult["rows"]>;
}

type ParsedUsagePage = UsagePage & { nextLink?: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Normalize a usage response into `{ columns, rows, nextLink }`. ARM wraps the
 * result in a `properties` envelope; the SDK deserializer spreads it back onto
 * the object it returns, but the raw continuation POST bypasses the SDK and so
 * stays wrapped. The wrapped envelope wins whenever it is present.
 */
function parseUsagePage(data: unknown): ParsedUsagePage {
  if (!isRecord(data)) {
    return { columns: [], rows: [] };
  }
  const body = isRecord(data.properties) ? data.properties : data;
  return {
    columns: Array.isArray(body.columns) ? body.columns : [],
    rows: Array.isArray(body.rows) ? body.rows : [],
    nextLink:
      typeof body.nextLink === "string" && body.nextLink.length > 0
        ? body.nextLink
        : undefined,
  };
}

/**
 * Run the Azure Cost Management query and follow `nextLink` to completion.
 * The continuation contract is to re-POST the original QueryDefinition body to
 * the absolute nextLink URL (the `$skiptoken` rides in the URL). The whole
 * pagination runs inside one WithRetry so a single layer owns retries.
 */
async function queryUsageWithRetry(
  client: CostManagementClient,
  credential: ClientSecretCredential,
  scope: string,
  parameters: UsageParameters,
  span: Span,
): Promise<UsagePage> {
  return WithRetry(
    async () => {
      const first = await client.query.usage(scope, parameters, {
        requestOptions: { timeout: COST_HTTP_TIMEOUT_MS },
      });
      const firstPage = parseUsagePage(first);
      const columns = firstPage.columns;
      const rows = [...firstPage.rows];

      let nextLink = firstPage.nextLink;
      let pages = 1;
      while (nextLink) {
        if (pages >= MAX_PAGES) {
          logger.warn(
            `Azure Cost Management query reached the ${MAX_PAGES}-page cap; results may be truncated`,
            span,
          );
          break;
        }
        const accessToken = (
          await credential.getToken(AZURE_MANAGEMENT_SCOPE)
        )?.token;
        if (!accessToken) {
          throw new Error("Azure credential did not return an access token");
        }
        const response = await axios.post(nextLink, parameters, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          timeout: COST_HTTP_TIMEOUT_MS,
        });
        const page = parseUsagePage(response.data);
        rows.push(...page.rows);
        if (page.nextLink && page.rows.length === 0) {
          logger.warn(
            `Azure Cost Management continuation page ${pages} reported a nextLink but yielded no rows; results may be incomplete`,
            span,
          );
        }
        nextLink = page.nextLink;
        pages += 1;
      }

      return { columns, rows };
    },
    {
      maxAttempts: MAX_ATTEMPTS,
      onRetry: (err, attempt, delayMs) => {
        logger.warn(
          `Azure cost query failed (attempt ${attempt}/${MAX_ATTEMPTS}): ${(err as Error).message}, retrying in ${delayMs} ms`,
          span,
        );
      },
    },
  );
}

export async function AzureGetMonthCurrent(
  context: Span,
): Promise<CostBreakdownInterface> {
  const span = OTelTracer().startSpan("AzureCostGetMonthCurrent", context);

  try {
    const clientId = process.env.AZURE_CLIENT_ID || "";
    const tenantId = process.env.AZURE_TENANT_ID || "";
    const clientSecret = process.env.AZURE_CLIENT_SECRET || "";
    const credential = new ClientSecretCredential(
      tenantId,
      clientId,
      clientSecret,
    );
    // WithRetry is the only retry layer: the SDK must not multiply the
    // attempts against an endpoint that is already throttling.
    const client = new CostManagementClient(credential, {
      retryOptions: { maxRetries: 0 },
    });

    const window = GetUtcMonthWindow();

    const scope =
      process.env.AZURE_COST_SCOPE ||
      `subscriptions/${process.env.AZURE_SUBSCRIPTION_ID}`;

    const parameters: UsageParameters = {
      type: "ActualCost",
      timeframe: "Custom",
      timePeriod: {
        from: window.start,
        to: window.end,
      },
      dataset: {
        granularity: "None",
        aggregation: {
          totalCost: {
            name: "PreTaxCost",
            function: "Sum",
          },
        },
        grouping: [
          {
            type: "Dimension",
            name: "ServiceName",
          },
        ],
      },
    };

    const result = await queryUsageWithRetry(
      client,
      credential,
      scope,
      parameters,
      span,
    );

    // Calculate service breakdown and total
    const services: Record<string, number> = {};
    let total = 0;
    if (result.rows.length > 0) {
      // Columns order: [cost, serviceName, ...] when grouped by ServiceName
      // Find column indices from result.columns
      const costIdx = result.columns.findIndex(
        (c) => c.name === "PreTaxCost" || c.name === "totalCost",
      );
      const serviceIdx = result.columns.findIndex(
        (c) => c.name === "ServiceName",
      );
      for (const row of result.rows) {
        const cost = parseFloat(
          RequireFiniteAmount(
            row[costIdx >= 0 ? costIdx : 0],
            "Azure PreTaxCost",
          ).toFixed(2),
        );
        const serviceName =
          serviceIdx >= 0
            ? String(row[serviceIdx])
            : String(row[1] ?? "unknown_service");
        services[serviceName] = parseFloat(
          ((services[serviceName] || 0) + cost).toFixed(2),
        );
        total += cost;
      }
      total = parseFloat(total.toFixed(2));
    }
    for (const [service, amount] of Object.entries(services)) {
      if (amount === 0) delete services[service];
    }

    span.end();
    return { total, services };
  } catch (err) {
    span.setStatus({ code: 2, message: (err as Error).message });
    span.end();
    throw err;
  }
}
