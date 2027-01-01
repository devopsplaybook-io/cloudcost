import { Span } from "@opentelemetry/sdk-trace";
import { BigQuery } from "@google-cloud/bigquery";
import { OTelTracer } from "../OTelContext";
import { CostBreakdownInterface, RequireFiniteAmount } from "./CostBreakdownInterface";
import { GetUtcMonthWindow } from "./MonthWindow";

export const GOOGLECLOUD_IDENTIFIER_PATTERN = /^[A-Za-z0-9_-]+$/;
const MAXIMUM_BYTES_BILLED = "1000000000";
// Intentional exception to the 30 s COST_HTTP_TIMEOUT_MS used by every other
// provider: a month-long billing-export aggregation can legitimately run for
// minutes, and the BigQuery client already retries transient job failures.
// A slow query can therefore delay one fetch cycle (and its notifications).
const JOB_TIMEOUT_MS = 300000;

export async function GoogleCloudGetMonthCurrent(
  context: Span,
): Promise<CostBreakdownInterface> {
  const span = OTelTracer().startSpan(
    "GoogleCloudCostGetMonthCurrent",
    context,
  );

  try {
    const billingProjectId = process.env.GOOGLECLOUD_BILLING_PROJECT_ID || "";
    const billingDataset = process.env.GOOGLECLOUD_BILLING_DATASET || "";
    const billingTable = process.env.GOOGLECLOUD_BILLING_TABLE || "";

    const missing = [
      !billingProjectId && "GOOGLECLOUD_BILLING_PROJECT_ID",
      !billingDataset && "GOOGLECLOUD_BILLING_DATASET",
      !billingTable && "GOOGLECLOUD_BILLING_TABLE",
    ].filter(Boolean);
    if (missing.length > 0) {
      throw new Error(
        `Missing Google Cloud billing configuration: ${missing.join(", ")}`,
      );
    }

    // The table name is interpolated into the query, so validate each
    // component as defense-in-depth against identifier injection.
    if (
      !GOOGLECLOUD_IDENTIFIER_PATTERN.test(billingProjectId) ||
      !GOOGLECLOUD_IDENTIFIER_PATTERN.test(billingDataset) ||
      !GOOGLECLOUD_IDENTIFIER_PATTERN.test(billingTable)
    ) {
      throw new Error(
        "Invalid Google Cloud billing configuration: GOOGLECLOUD_BILLING_PROJECT_ID, GOOGLECLOUD_BILLING_DATASET and GOOGLECLOUD_BILLING_TABLE may only contain letters, digits, underscores and dashes",
      );
    }

    const fullTableName = `\`${billingProjectId}.${billingDataset}.${billingTable}\``;

    const invoiceMonth = GetUtcMonthWindow().invoiceMonth;

    const query = `
      SELECT
        service.description AS service_name,
        SUM(CAST(cost AS NUMERIC))
          + SUM(IFNULL(
              (SELECT SUM(CAST(c.amount AS NUMERIC)) FROM UNNEST(credits) c),
              0
            )) AS total_cost
      FROM ${fullTableName}
      WHERE invoice.month = @invoiceMonth
      GROUP BY service_name
      ORDER BY total_cost DESC
    `;

    const bigquery = new BigQuery({ projectId: billingProjectId });
    const [rows] = await bigquery.query({
      query,
      params: { invoiceMonth },
      maximumBytesBilled: MAXIMUM_BYTES_BILLED,
      jobTimeoutMs: JOB_TIMEOUT_MS,
    });

    const services: Record<string, number> = {};
    let total = 0;

    for (const row of rows) {
      const serviceName: string = row.service_name || "unknown_service";
      const cost = parseFloat(
        RequireFiniteAmount(row.total_cost, "Google Cloud total_cost").toFixed(
          2,
        ),
      );
      services[serviceName] = parseFloat(
        ((services[serviceName] || 0) + cost).toFixed(2),
      );
      total += cost;
    }
    for (const [service, amount] of Object.entries(services)) {
      if (amount === 0) delete services[service];
    }
    total = parseFloat(total.toFixed(2));

    span.end();
    return { total, services };
  } catch (err) {
    span.setStatus({ code: 2, message: (err as Error).message });
    span.end();
    throw err;
  }
}
