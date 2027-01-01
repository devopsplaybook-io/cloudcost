import { Config } from "./Config";
import {
  CLOUDS,
  cost,
  deepseekBalances,
  moonshotAIBalances,
  qoderQuotaUsage,
  qoderTokenBalances,
  zaiBalances,
  jevBalances,
} from "./CloudDefinitions";
import { AITokenBucket } from "./cloud/CostBreakdownInterface";
import { GetProviderFetchStatus } from "./FetchStatus";
import { OTelMeter } from "./OTelContext";

// LLM providers reporting a remaining account credit, keyed by currency.
export const LLM_BALANCE_SOURCES: {
  provider: string;
  configFlag: keyof Config;
  balances: Record<string, number | undefined>;
}[] = [
  {
    provider: "deepseek",
    configFlag: "COST_ENABLED_DEEPSEEK",
    balances: deepseekBalances,
  },
  {
    provider: "moonshotai",
    configFlag: "COST_ENABLED_MOONSHOTAI",
    balances: moonshotAIBalances,
  },
  {
    provider: "zai",
    configFlag: "COST_ENABLED_ZAI",
    balances: zaiBalances,
  },
  {
    provider: "jev",
    configFlag: "COST_ENABLED_JEV",
    balances: jevBalances,
  },
];

export const AI_TOKEN_BALANCE_SOURCES: {
  provider: string;
  configFlag: keyof Config;
  buckets: Record<AITokenBucket, number | undefined>;
  usage?: { totalUsagePercent?: number; isQuotaExceeded?: boolean };
}[] = [
  {
    provider: "qoder",
    configFlag: "COST_ENABLED_QODER",
    buckets: qoderTokenBalances,
    usage: qoderQuotaUsage,
  },
];

export function MetricsInit(config: Config): void {
  OTelMeter().createObservableGauge(
    "cloud.cost.month-to-date",
    (observableResult) => {
      let total = 0;
      let hasValue = false;
      for (const cloud of CLOUDS) {
        if (
          config[cloud.configFlag] &&
          GetProviderFetchStatus(cloud.key)?.lastSuccessAt
        ) {
          const cloudTotal = parseFloat(cost[cloud.key].total.toFixed(2));
          observableResult.observe(cloudTotal, { cloud: cloud.key });
          total += cloudTotal;
          hasValue = true;
        }
      }
      if (hasValue) {
        observableResult.observe(parseFloat(total.toFixed(2)), {
          cloud: "total",
        });
      }
    },
    "Current Month Cloud Cost",
  );

  if (AI_TOKEN_BALANCE_SOURCES.some((source) => config[source.configFlag])) {
    OTelMeter().createObservableGauge(
      "ai.balance.ai-tokens",
      (observableResult) => {
        for (const source of AI_TOKEN_BALANCE_SOURCES) {
          if (!config[source.configFlag]) {
            continue;
          }
          for (const [bucket, value] of Object.entries(source.buckets)) {
            if (value !== undefined && Number.isFinite(value) && value >= 0) {
              observableResult.observe(parseFloat(value.toFixed(2)), {
                provider: source.provider,
                bucket,
              });
            }
          }
        }
      },
      "Remaining AI tokens/credits by provider and bucket",
    );
  }

  if (!config.OTEL_BY_CLOUD) {
    OTelMeter().createObservableGauge(
      "cloud.cost.service.month-to-date",
      (observableResult) => {
        for (const cloud of CLOUDS) {
          if (config[cloud.configFlag]) {
            Object.entries(cost[cloud.key].services).forEach(
              ([service, amount]) => {
                observableResult.observe(parseFloat(amount.toFixed(2)), {
                  cloud: cloud.key,
                  service,
                });
              },
            );
          }
        }
      },
      "Current Month Cloud Cost by Service",
    );
  }

  // One consolidated credit metric per currency, with one data point per
  // LLM provider (provider attribute) plus a total, mirroring the
  // cloud.cost.month-to-date pattern. A data point is reported for every
  // provider whose balance in that currency is known (0 included, so a
  // depleted account stays visible), and the currency only when at least one
  // provider reports a value.
  const currencies = new Set<string>();
  for (const source of LLM_BALANCE_SOURCES) {
    if (config[source.configFlag]) {
      for (const currency of Object.keys(source.balances)) {
        currencies.add(currency);
      }
    }
  }
  for (const currency of currencies) {
    OTelMeter().createObservableGauge(
      `ai.balance.${currency.toLowerCase()}`,
      (observableResult) => {
        let total = 0;
        let hasValue = false;
        for (const source of LLM_BALANCE_SOURCES) {
          if (!config[source.configFlag]) {
            continue;
          }
          const value = source.balances[currency];
          if (value !== undefined && Number.isFinite(value) && value >= 0) {
            observableResult.observe(parseFloat(value.toFixed(2)), {
              provider: source.provider,
            });
            total += value;
            hasValue = true;
          }
        }
        if (hasValue) {
          observableResult.observe(parseFloat(total.toFixed(2)), {
            provider: "total",
          });
        }
      },
      `LLM remaining account credit in ${currency}`,
    );
  }

  if (config.OTEL_BY_CLOUD) {
    for (const cloud of CLOUDS) {
      if (config[cloud.configFlag]) {
        OTelMeter().createObservableGauge(
          `cloud.cost.service.month-to-date.${cloud.key}`,
          (observableResult) => {
            Object.entries(cost[cloud.key].services).forEach(
              ([service, amount]) => {
                observableResult.observe(parseFloat(amount.toFixed(2)), {
                  cloud: cloud.key,
                  service,
                });
              },
            );
          },
          `Current Month Cloud Cost by Service for ${cloud.label}`,
        );
      }
    }
  }
}
