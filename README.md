# CloudCost

CloudCost is a server-only service that periodically fetches month-to-date cloud spending from Alibaba Cloud, AWS, Azure, Google Cloud, Cloudflare, and GitHub, and exposes the data as OpenTelemetry metrics. It also tracks the remaining account credit of the DeepSeek, Moonshot AI, Z.AI, and Jev LLM APIs, plus the remaining Qoder AI-token/credit balance on a dedicated provider-extensible AI-token metric. It is designed to give a unified view of multi-cloud costs through any OTel-compatible observability stack.

# Philosophy

CloudCost has no UI and requires no external database. Each cloud provider is independently enabled via a configuration flag, so only the providers in use need credentials. Cost data is fetched on a configurable schedule and emitted as OTel gauge metrics — one for the total per cloud, and one broken down by service. The goal is a lightweight, self-contained exporter that plugs into an existing observability pipeline.

# Deployment

CloudCost is designed to be deployed as a container.

## Docker

```bash
docker run --name cloudcost \
  -e COST_ENABLED_AWS=true \
  -e AWS_REGION=us-east-1 \
  -e COST_ENABLED_AZURE=true \
  -e AZURE_TENANT_ID=your-tenant-id \
  -e AZURE_CLIENT_ID=your-client-id \
  -e AZURE_CLIENT_SECRET=your-client-secret \
  -e AZURE_SUBSCRIPTION_ID=your-subscription-id \
  -e COST_ENABLED_ALIBABACLOUD=true \
  -e ALIBABACLOUD_ACCESS_KEY_ID=your-access-key-id \
  -e ALIBABACLOUD_SECRET_KEY=your-secret-key \
  -e COST_ENABLED_GITHUB=true \
  -e GITHUB_ACCOUNT_TYPE=organization \
  -e GITHUB_ACCOUNT=your-org \
  -e GITHUB_TOKEN=your-token \
  -e COST_ENABLED_QODER=true \
  -e QODER_PERSONAL_ACCESS_TOKEN=your-qoder-personal-access-token \
  -e OPENTELEMETRY_COLLECTOR_HTTP_METRICS=http://otel-collector:4318/v1/metrics \
  -d cloudcost
```

## Kubernetes

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: cloudcost
  labels:
    app: cloudcost
spec:
  replicas: 1
  selector:
    matchLabels:
      app: cloudcost
  template:
    metadata:
      labels:
        app: cloudcost
    spec:
      securityContext:
        fsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - image: cloudcost
          name: cloudcost
          securityContext:
            runAsNonRoot: true
            runAsUser: 1000
            runAsGroup: 1000
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          livenessProbe:
            exec:
              command:
                - /bin/sh
                - -c
                - test -f /tmp/cloudcost-heartbeat && test $(( $(date +%s) - $(stat -c %Y /tmp/cloudcost-heartbeat) )) -lt 180
            initialDelaySeconds: 30
            periodSeconds: 60
            timeoutSeconds: 5
            failureThreshold: 3
          volumeMounts:
            - name: tmp
              mountPath: /tmp
          env:
            - name: COST_ENABLED_AWS
              value: "true"
            - name: COST_ENABLED_AZURE
              value: "true"
            - name: COST_ENABLED_ALIBABACLOUD
              value: "true"
            - name: AWS_REGION
              valueFrom:
                secretKeyRef:
                  name: cloudcost-secret
                  key: AWS_REGION
            - name: AZURE_TENANT_ID
              valueFrom:
                secretKeyRef:
                  name: cloudcost-secret
                  key: AZURE_TENANT_ID
            - name: AZURE_CLIENT_ID
              valueFrom:
                secretKeyRef:
                  name: cloudcost-secret
                  key: AZURE_CLIENT_ID
            - name: AZURE_CLIENT_SECRET
              valueFrom:
                secretKeyRef:
                  name: cloudcost-secret
                  key: AZURE_CLIENT_SECRET
            - name: AZURE_SUBSCRIPTION_ID
              valueFrom:
                secretKeyRef:
                  name: cloudcost-secret
                  key: AZURE_SUBSCRIPTION_ID
            - name: ALIBABACLOUD_ACCESS_KEY_ID
              valueFrom:
                secretKeyRef:
                  name: cloudcost-secret
                  key: ALIBABACLOUD_ACCESS_KEY_ID
            - name: ALIBABACLOUD_SECRET_KEY
              valueFrom:
                secretKeyRef:
                  name: cloudcost-secret
                  key: ALIBABACLOUD_SECRET_KEY
            - name: OPENTELEMETRY_COLLECTOR_HTTP_METRICS
              value: http://otel-collector:4318/v1/metrics
          resources:
            limits:
              memory: 256Mi
              cpu: 500m
            requests:
              memory: 128Mi
              cpu: 50m
      volumes:
        - name: tmp
          emptyDir: {}
```

The service has no HTTP server, so it signals liveness through a heartbeat file at `/tmp/cloudcost-heartbeat`, written once OpenTelemetry is initialized and the cost fetch schedule was accepted, then refreshed every 60 seconds (removed from the timer on shutdown). The exec probe above fails when the file is missing or older than 180 seconds, so a failed startup (which exits with code 1) or a hung event loop is reported by Kubernetes instead of showing a healthy `Running` container. A rejected `COST_FETCH_CRON` is one such failed startup: it logs an `Invalid COST_FETCH_CRON cron expression` error, never writes the heartbeat and exits with code 1 — there is no fallback schedule, so a misconfiguration cannot silently fetch on a different cadence. With `readOnlyRootFilesystem: true` the `/tmp` `emptyDir` mount is required; the image runs as the non-root `node` user (UID/GID 1000), and `fsGroup: 1000` makes that volume writable.

# Configuration

Configuration values can be set via environment variables or through the `config.json` file. Environment variables take precedence over config file values, which take precedence over defaults.

The configuration file is watched and reloaded when it changes. Boolean values must be `true` or `false` (case-insensitive); numeric values must be finite. An invalid value is logged and the current value is kept instead of silently falling back to a default.

Most settings apply live. Changes to the notification thresholds, monthly budget, either LLM balance alert threshold (USD or CNY) and fetch-failure alert threshold re-establish their alert baselines on the next check (no notification is sent for the change itself). Changes to `NOTIFICATIONS_API` or `NOTIFICATIONS_TOKEN` re-create the notification client, and enabled providers are revalidated on every successful reload, so a provider enabled by a file edit gets its missing or invalid configuration warnings.

Cron schedules (`COST_FETCH_CRON`, `COST_NOTIFICATION_SUMMARY_SCHEDULE`), the OTel exporter endpoints, intervals and authorization (`OPENTELEMETRY_COLLECTOR_*`) and metric-gauge registration (provider enable flags and `OTEL_BY_CLOUD`) are only applied at startup: changing any of them logs a warning listing the changed fields and requiring a restart. Fetching for a newly enabled provider and the values of already-registered metrics stay live. Both expressions are validated with `node-cron` at startup: a rejected `COST_FETCH_CRON` fails startup (error log, exit code 1, no heartbeat), while a rejected `COST_NOTIFICATION_SUMMARY_SCHEDULE` only disables the summary with an error log.

After OpenTelemetry initialization the service logs one `Effective configuration` line containing the effective settings from an explicit non-secret allowlist, so the running configuration can be audited from telemetry. Secret values (`NOTIFICATIONS_TOKEN`, `OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER`) are only reported as `[set]` or `[unset]`.

## General

| Variable          | Description                                                                                                     | Default                    |
| ----------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `COST_FETCH_CRON` | Cron expression for the cost fetch schedule (UTC); must be valid for `node-cron` — an invalid or empty value fails startup with an error log instead of falling back | `0 */12 * * *` (every 12h) |

## Cloud Providers

Each cloud provider is independently enabled. When disabled, no credentials are required and no metrics are emitted for that provider.

All cost figures are month-to-date and expressed in USD, using the current UTC calendar month (from 00:00 on day 1 UTC, regardless of the host timezone). The per-provider cost basis is:

- **AWS** — `UnblendedCost` from Cost Explorer, aggregated over all result pages.
- **Azure** — `ActualCost` (`PreTaxCost`) from Cost Management.
- **Google Cloud** — cost plus credits (net cost) from the BigQuery billing export, filtered on the current `invoice.month`.
- **Alibaba Cloud** — pretax amount from the BSS account bill for the current billing cycle, aggregated over all pages. The BSS response must report USD (the international endpoint bills in USD); any other or mixed currency fails the fetch instead of mixing amounts into the USD totals.
- **Cloudflare** — **list-price run-rate, not metered usage**: the sum of the active account subscription prices plus each zone's plan price. It represents the recurring monthly plan fees and does not include usage-based charges (e.g. Workers requests, R2 storage) or annual-plan discounts. Zone plans are counted in full even when a zone was added mid-month.
- **GitHub** — month-to-date usage from the billing usage report, grouped by product and SKU. Usage billed to an enterprise is not included.

| Variable                    | Description                        | Default |
| --------------------------- | ---------------------------------- | ------- |
| `COST_ENABLED_AWS`          | Enable AWS cost fetching           | `false` |
| `COST_ENABLED_AZURE`        | Enable Azure cost fetching         | `false` |
| `COST_ENABLED_ALIBABACLOUD` | Enable Alibaba Cloud cost fetching | `false` |
| `COST_ENABLED_GOOGLECLOUD`  | Enable Google Cloud cost fetching  | `false` |
| `COST_ENABLED_CLOUDFLARE`   | Enable Cloudflare cost fetching    | `false` |
| `COST_ENABLED_DEEPSEEK`     | Enable DeepSeek balance tracking   | `false` |
| `COST_ENABLED_MOONSHOTAI`   | Enable Moonshot AI cost tracking   | `false` |
| `COST_ENABLED_ZAI`          | Enable Z.AI credit tracking        | `false` |
| `COST_ENABLED_JEV`          | Enable Jev credit tracking         | `false` |
| `COST_ENABLED_QODER`        | Enable Qoder AI-token tracking     | `false` |
| `COST_ENABLED_GITHUB`       | Enable GitHub billing usage   | `false` |

### AWS

AWS credentials are resolved via the standard AWS SDK credential chain (environment variables, instance profile, etc.).

| Variable     | Description              | Default |
| ------------ | ------------------------ | ------- |
| `AWS_REGION` | AWS region for API calls |         |

### Azure

| Variable                | Description                                                          | Default                                 |
| ----------------------- | -------------------------------------------------------------------- | --------------------------------------- |
| `AZURE_TENANT_ID`       | Azure Active Directory tenant ID                                     |                                         |
| `AZURE_CLIENT_ID`       | Service principal client ID                                          |                                         |
| `AZURE_CLIENT_SECRET`   | Service principal client secret                                      |                                         |
| `AZURE_SUBSCRIPTION_ID` | Subscription ID (used to build the default scope)                    |                                         |
| `AZURE_COST_SCOPE`      | Full Azure Cost Management scope (overrides `AZURE_SUBSCRIPTION_ID`) | `subscriptions/<AZURE_SUBSCRIPTION_ID>` |

### Alibaba Cloud

| Variable                     | Description                     | Default       |
| ---------------------------- | ------------------------------- | ------------- |
| `ALIBABACLOUD_ACCESS_KEY_ID` | Alibaba Cloud access key ID     |               |
| `ALIBABACLOUD_SECRET_KEY`    | Alibaba Cloud access key secret |               |
| `ALIBABACLOUD_REGION_ID`     | Region ID for API calls         | `cn-hangzhou` |

CloudCost reports every provider in USD. The Alibaba Cloud fetcher uses the international endpoint `business.ap-southeast-1.aliyuncs.com` and requires the BSS response to report `USD`. A response reporting any other currency (`CNY`, `JPY`, ...) or a mix of currencies fails the fetch with a clear error, and a response that omits the currency keeps the USD assumption but logs a warning. No currency conversion is performed.

### Google Cloud

Google Cloud does not provide a direct cost API equivalent to AWS Cost Explorer. Cost data is fetched via a BigQuery billing export. You must first [enable billing export to BigQuery](https://cloud.google.com/billing/docs/how-to/export-data-bigquery) in your GCP console, then grant the service account used by CloudCost the `bigquery.dataViewer` role on the billing dataset.

Authentication uses the standard Google Cloud credential chain (environment variable `GOOGLE_APPLICATION_CREDENTIALS`, workload identity, etc.).

**Timeout:** the BigQuery job uses a 5-minute `jobTimeoutMs` (300000 ms) instead of the 30 s `COST_HTTP_TIMEOUT_MS` applied to every other provider. This is intentional: aggregating a month of billing-export data can legitimately take minutes, and the BigQuery client already retries transient job failures. Because a fetch cycle waits for all enabled providers, a slow GCP query can delay that cycle and its notifications by a few minutes; it never blocks the cron schedule, which is registered before the initial fetch.

| Variable                         | Description                                                              | Default |
| -------------------------------- | ------------------------------------------------------------------------ | ------- |
| `GOOGLECLOUD_BILLING_PROJECT_ID` | GCP project ID that hosts the BigQuery billing dataset                   |         |
| `GOOGLECLOUD_BILLING_DATASET`    | BigQuery dataset name containing the billing export                      |         |
| `GOOGLECLOUD_BILLING_TABLE`      | BigQuery table name (e.g. `gcp_billing_export_v1_XXXXXX-XXXXXX-XXXXXX`)  |         |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to a service account key JSON file (if not using workload identity) |         |

The project ID, dataset and table identifiers may only contain letters, digits, underscores and dashes; an invalid identifier is reported as invalid configuration at startup and rejected on every fetch.

### GitHub

GitHub cost is read from the selected account's current-month billing usage report (`GET /organizations/{org}/settings/billing/usage` or `GET /users/{username}/settings/billing/usage`) and grouped by product and SKU. Organization scope covers usage billed to that organization; user scope only covers charges billed to the user's personal account, not Copilot or other usage billed by an organization or enterprise. The organization endpoint requires an organization administrator and access to GitHub's enhanced billing platform. The personal endpoint requires access to the user's billing data. Provide a token authorized to read that account's billing usage.

`GITHUB_ACCOUNT_TYPE` can be set in `config.json` or the environment, with environment variables taking precedence. The account name can be set as `GITHUB_ACCOUNT` in `config.json` or the environment; the credential is supplied only as the `GITHUB_TOKEN` environment variable. The account type defaults to `organization`.

| Variable | Description | Default |
| -------- | ----------- | ------- |
| `GITHUB_ACCOUNT_TYPE` | Billing scope: `organization` or `user` | `organization` |
| `GITHUB_ACCOUNT` | Organization slug or personal GitHub username | |
| `GITHUB_TOKEN` | Token authorized to read billing usage for the selected account | |

### DeepSeek

DeepSeek does not provide a monthly usage or cost API. Only the account balance is available from `GET https://api.deepseek.com/user/balance`: `balance_infos[].total_balance` is read per currency and each known balance is exposed on the consolidated LLM remaining-credit gauges (`ai.balance.usd` / `ai.balance.cny`, with `provider="deepseek"`). No cost is derived from the balance and DeepSeek is not part of the monthly cloud cost metrics.

| Variable           | Description      | Default |
| ------------------ | ---------------- | ------- |
| `DEEPSEEK_API_KEY` | DeepSeek API key |         |

### Moonshot AI

Moonshot AI does not provide a monthly usage API. Cost is derived from the account balance: the remaining available credit is fetched from the balance API and exposed as a gauge metric.

| Variable             | Description         | Default |
| -------------------- | ------------------- | ------- |
| `MOONSHOTAI_API_KEY` | Moonshot AI API key |         |

### Z.AI

Z.AI does not expose a monthly bill through its public API. The remaining account credit is read from the console account API: the available balance (USD) is fetched from `GET https://api.z.ai/api/biz/account/query-customer-account-report` and exposed as a gauge metric. Business-level errors (e.g. an invalid key) are logged as warnings, counted as a failed fetch (feeding the `COST_FETCH_FAILURE_ALERT_THRESHOLD` alert) and do not clear the last known balance; the fetch cycle stays non-fatal.

| Variable      | Description  | Default |
| ------------- | ------------ | ------- |
| `ZAI_API_KEY` | Z.AI API key |         |

### Jev

TypeSafe AI's Jev does not expose a balance endpoint on its direct API (verified 2026-10-14: only `POST /v1/systemone` is documented and no balance/credits path exists), so a TypeSafe-issued key (e.g. `apikey_...`) cannot fetch a remaining credit — it is logged as a warning and counted as a failed fetch. The remaining Jev credit (USD) is read from OpenRouter, where Jev is available as `typesafe/jev-router`:

- An OpenRouter **management key** reads the account-wide credit from `GET https://openrouter.ai/api/v1/credits`: remaining credit = `total_credits - total_usage`.
- An OpenRouter **inference key** is not authorized for that endpoint; the fetcher falls back to `GET https://openrouter.ai/api/v1/auth/key` and reports the key's remaining budget (`limit - usage`). An inference key with no credit limit set cannot report a remaining balance.

A non-OpenRouter key, an error response (e.g. a key without account access) or an inference key without a credit limit is logged as a warning, counted as a failed fetch (feeding the `COST_FETCH_FAILURE_ALERT_THRESHOLD` alert) and does not clear the last known balance; the fetch cycle stays non-fatal.

| Variable      | Description                                                                                                       | Default |
| ------------- | ------------------------------------------------------------------------------------------------------------------- | ------- |
| `JEV_API_KEY` | OpenRouter key (`sk-or-v1-...`) for the account that pays for Jev inference — management key or inference key with a credit limit |         |

### Qoder

Qoder reports its quota in non-currency **credits**, so it is exposed on the dedicated `ai.balance.ai-tokens` metric (with `provider="qoder"` and a `bucket` label) instead of the USD/CNY LLM credit gauges. The fetcher exchanges the personal access token via `POST {base}/api/v1/jobToken/exchange` for a short-lived job token, caches it in memory until shortly before its expiry, and re-exchanges it once if a request returns HTTP 401. Tokens are never logged or persisted. It then reads `GET {base}/api/v2/quota/usage` and reports three bounded buckets:

- `plan` — `userQuota.remaining`
- `addon` — `addOnQuota.remaining`
- `dedicated` — the sum of `dedicatedResourcePackages[].remaining`. These are provider-specific packages (for Qoder, Bot-only and expiring credits) and are kept separate so they do not inflate the usable total. Usable balance is `plan + addon`.

Missing or non-finite quota fields are reported as unknown (omitted from the gauge), never as `0`; known zero values are preserved. Errors from the exchange or usage endpoint (including persistent 401) are non-fatal: they are logged without secrets, counted as a failed fetch (feeding the `COST_FETCH_FAILURE_ALERT_THRESHOLD` alert), and keep the last known balance.

| Variable | Description | Default |
| -------- | ----------- | ------- |
| `COST_ENABLED_QODER` | Enable Qoder AI-token balance tracking | `false` |
| `QODER_PERSONAL_ACCESS_TOKEN` | Qoder personal access token (`pt-...`); secret, read from the environment only and never logged | |
| `QODER_MACHINE_ID` | Optional machine identifier sent with the token exchange | |
| `QODER_API_BASE` | Optional Qoder API base URL; must be an HTTPS URL (non-HTTPS is rejected at startup and by the fetcher before any credential is sent) | `https://openapi.qoder.sh` |

## Notifications

When configured, CloudCost sends a warning notification through the central [Notifications](https://github.com/devopsplaybook-io/notifications) service when the combined month-to-date cost of all enabled providers reaches a higher threshold multiple (e.g. $10, $20, $30) than at the previous measurement. The first measurement after startup only establishes the baseline and never notifies, so no notification is sent at startup for a threshold that is already exceeded. When `NOTIFICATIONS_API` or `NOTIFICATIONS_TOKEN` is not set, the integration is silently disabled.

Optionally, a monthly budget can be configured with `COST_BUDGET_MONTHLY_USD` (`0` disables). When the month-to-date spend crosses one of the fixed budget levels (50%, 75%, 100% of the budget), a `warning` notification is sent per newly crossed level in ascending order — like AWS Budgets, each level alerts once. In addition, CloudCost projects the month-end cost with a linear run-rate in UTC (month-to-date ÷ days elapsed × days in month) and sends a single `warning` notification the first time the projection exceeds the budget. Both checks are transition-only: the first check after startup only establishes the baseline and never notifies, and drops to a lower level or back below the budget are silent but re-arm the alerts. Every budget and forecast notification body includes the current month-to-date cost, the projected month-end cost and how it compares to the budget.

CloudCost also watches the remaining credit of each enabled LLM provider (DeepSeek, Moonshot AI, Z.AI, Jev) in every currency the provider reports at every cost fetch cycle. Low-credit alerts are evaluated per currency in native currency units (no FX conversion): the USD balance of every provider is compared with `COST_LLM_BALANCE_ALERT_USD` and the CNY balance with `COST_LLM_BALANCE_ALERT_CNY` (any other currency uses the USD threshold). USD is the default and primary currency; a provider such as DeepSeek reports both USD and CNY, and each currency is alerted independently. When a provider's credit in a currency drops below that currency's threshold, a `warning` notification is sent (the title states the currency for non-USD balances, e.g. `LLM credit low: deepseek (CNY)`); when the credit is empty, the severity escalates to `error`. Each check is transition-only per provider and currency: the first check after startup only establishes the baseline and never notifies, a notification is sent only when a provider/currency crosses into a low-credit state between two consecutive checks, and a silent recovery re-arms the alert so a later re-crossing notifies again. The notification body states the crossing for the affected provider and lists the remaining credit of all enabled LLM providers per currency (USD and CNY) with totals; a known balance, including an exact `0`, is shown with two decimals (`0.00`), and only an unknown balance is shown as `-`.

CloudCost also tracks AI token/credit balances for enabled AI-token providers (currently Qoder) in credits, not USD/CNY. When a provider reports `isQuotaExceeded=true` or a normalized `totalUsagePercent >= 100`, CloudCost sends a transition-only `error` notification (`AI token quota exceeded: <provider>`) whose body reports the usage percentage and the balance buckets in credits (never a USD/CNY amount). The first check after startup only establishes the baseline, a silent recovery re-arms the alert, and a failed delivery is retried on the next check. Qoder is intentionally excluded from the currency-based LLM low-credit alerts above.

When an enabled provider's fetch keeps failing, CloudCost sends a `warning` notification once the provider has failed `COST_FETCH_FAILURE_ALERT_THRESHOLD` consecutive fetches (default `3`, `0` disables). The notification is transition-only: it fires when the failure streak first reaches the threshold, stays silent while the streak keeps growing, and is re-armed by a successful fetch (or a restart, which resets the in-memory fetch status). The body states the consecutive failure count, the last error message and the time of the last successful fetch (or `never`).

Optionally, CloudCost can also send a regular Markdown summary of all cost metrics for the month (titled `Cloud cost summary — <Month> <Year>`): per-provider month-to-date totals with a grand total, a month-end projection (daily average and projected month-end, plus the monthly budget usage and projected-vs-budget comparison when a budget is configured), the per-service breakdown for each provider, the remaining LLM account credits, and the AI token balances per provider and bucket (in credits). To make the data trustworthy at a glance, each provider row states how fresh its numbers are (`$X.XX — data as of YYYY-MM-DD HH:mm UTC`, or `no successful fetch yet`) and is annotated with `(last fetch failed)` and/or `(stale)` when the last fetch attempt failed or the data is older than 24 hours; LLM provider rows and AI token provider rows carry the same failure annotations; and a `Configuration issues` section at the top lists every enabled provider that is missing required configuration or has invalid configuration (evaluated with the same rules as the startup report). The summary is sent with `info` severity at the configured cron schedule (evaluated in UTC) and always reports the latest known metrics. A failed summary send is retried once (2 attempts total, bounded) before giving up until the next schedule. When the variable is unset or empty, no summary is sent; an invalid expression logs an error and disables the summary while the service keeps running and fetching costs.

| Variable                      | Description                                                         | Default |
| ----------------------------- | ------------------------------------------------------------------- | ------- |
| `NOTIFICATIONS_API`           | Notifications API endpoint                                          |         |
| `NOTIFICATIONS_TOKEN`         | Notifications API token                                             |         |
| `COST_NOTIFICATION_THRESHOLD` | Cost threshold in USD that triggers a notification (`0` to disable) | `10`    |
| `COST_LLM_BALANCE_ALERT_USD` | LLM low-credit alert threshold in USD per enabled LLM provider (default and fallback currency); warning below the threshold, error when the credit is empty; transition-only per provider and currency (`0` disables) | `5`     |
| `COST_LLM_BALANCE_ALERT_CNY` | LLM low-credit alert threshold in CNY per enabled LLM provider; evaluated in native CNY units (no FX conversion); warning below the threshold, error when the credit is empty; transition-only per provider and currency (`0` disables) | `5`     |
| `COST_BUDGET_MONTHLY_USD` | Monthly cloud cost budget in USD; notifies per crossed 50/75/100% level and once when the projected month-end exceeds it; transition-only (`0` disables) | `0` (disabled) |
| `COST_FETCH_FAILURE_ALERT_THRESHOLD` | Consecutive failed fetches per enabled provider before a `warning` notification; transition-only (`0` disables) | `3` |
| `COST_NOTIFICATION_SUMMARY_SCHEDULE` | Cron expression (UTC) for the regular cost summary notification in Markdown; empty disables | (disabled) |

## OpenTelemetry

CloudCost emits traces, metrics, and logs via the OpenTelemetry HTTP protocol. Any OTel-compatible collector can be used. [OTel Light](https://github.com/devopsplaybook-io/otel-light) is a lightweight all-in-one OTel service well suited for small environments and home labs — it exposes the standard HTTP ingestion endpoints and includes a built-in UI to visualize the cost metrics.

Example configuration pointing to a local OTel Light instance:

```bash
OPENTELEMETRY_COLLECTOR_HTTP_TRACES=http://otel-light:8080/v1/traces
OPENTELEMETRY_COLLECTOR_HTTP_METRICS=http://otel-light:8080/v1/metrics
OPENTELEMETRY_COLLECTOR_HTTP_LOGS=http://otel-light:8080/v1/logs
```

| Variable                                                  | Description                                 | Default |
| --------------------------------------------------------- | ------------------------------------------- | ------- |
| `OPENTELEMETRY_COLLECTOR_HTTP_TRACES`                     | OTel collector URL for traces               |         |
| `OPENTELEMETRY_COLLECTOR_HTTP_METRICS`                    | OTel collector URL for metrics              |         |
| `OPENTELEMETRY_COLLECTOR_HTTP_LOGS`                       | OTel collector URL for logs                 |         |
| `OPENTELEMETRY_COLLECTOR_EXPORT_LOGS_INTERVAL_SECONDS`    | Log export interval in seconds              | `600`   |
| `OPENTELEMETRY_COLLECTOR_EXPORT_METRICS_INTERVAL_SECONDS` | Metrics export interval in seconds          | `600`   |
| `OPENTELEMETRY_COLLECTOR_AWS`                             | Enable AWS OTel collector                   | `false` |
| `OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER`              | Authorization header for the OTel collector |         |
| `OTEL_BY_CLOUD`                                           | Emit per-cloud service metrics (`cloud.cost.service.month-to-date.<cloud>`) instead of the generic `cloud.cost.service.month-to-date` gauge | `true`  |

# Metrics

| Metric name                        | Description                                                                                              | Labels             |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------ |
| `cloud.cost.month-to-date`         | Month-to-date total cost per cloud (and total)                                                           | `cloud`            |
| `cloud.cost.service.month-to-date` | Month-to-date cost broken down by service (emitted when `OTEL_BY_CLOUD=false`)                           | `cloud`, `service` |
| `cloud.cost.service.month-to-date.<cloud>` | Per-cloud month-to-date cost broken down by service (emitted when `OTEL_BY_CLOUD=true`, e.g. `cloud.cost.service.month-to-date.aws`, `cloud.cost.service.month-to-date.github`) | `cloud`, `service` |
| `ai.balance.usd`                   | Remaining LLM account credit in USD, one data point per LLM provider (DeepSeek, Moonshot AI, Z.AI, Jev) plus `total` | `provider`         |
| `ai.balance.cny`                   | Remaining LLM account credit in CNY, one data point per LLM provider plus `total`                        | `provider`         |
| `ai.balance.ai-tokens`             | Remaining AI tokens/credits by provider and bucket (currently Qoder: `plan`, `addon`, `dedicated`)     | `provider`, `bucket` |

The consolidated LLM credit metrics are reported per currency. Each gauge carries one data point per enabled LLM provider whose balance in that currency is known, plus a `total` data point summing them. A zero balance is reported as `0` so a depleted account stays visible; before the first successful fetch (and after a failed fetch, where the last known balance is kept) the balance is reported from the latest known data. A currency where no provider reports a value emits no data point at all. The `provider` label takes the values `deepseek`, `moonshotai`, `zai`, `jev`, and `total`.

`ai.balance.ai-tokens` is the provider-extensible metric for non-currency AI tokens/credits (it replaces the previous unused `ai.balance.token` gauge, which never emitted a data point). Each enabled provider reports one data point per known bucket, including a known `0`, and unknown buckets emit nothing; there is no `total` data point because the `dedicated` bucket holds provider-specific expiring credits (for Qoder, Bot-only packages) kept separate from the usable `plan + addon` balance. The `provider` label is `qoder` today and `bucket` takes the values `plan`, `addon`, `dedicated`. Qoder reports credits and is not included in `ai.balance.usd` or `ai.balance.cny`.

The `cloud` label takes the values `aws`, `azure`, `alibabacloud`, `googlecloud`, `cloudflare`, `github`, and `total` (for the combined total across all enabled cost providers).

GitHub is included in the `cloud.cost.month-to-date` provider and overall totals and notification summaries. GitHub's published Copilot endpoints report usage and AI-credit consumption, not a remaining raw-token balance; accordingly, no remaining-token balance is reported for GitHub unless a future API provides a verified quantity.

Which gauges exist is decided at startup: the per-cloud service gauges (`cloud.cost.service.month-to-date.<cloud>`), the per-currency LLM credit gauges (`ai.balance.<currency>`) and `ai.balance.ai-tokens` are only registered for the providers and currencies enabled at startup. Value updates are always live, but a hot configuration change that enables an additional provider or currency requires a restart before its provider-specific gauge series appears; the consolidated metrics adapt on the next export cycle.

Migration note: earlier versions emitted both the generic `cloud.cost.service.month-to-date` gauge and the per-cloud `cloud.cost.service.month-to-date.<cloud>` gauges at the same time. They are now mutually exclusive so each value is exported once: with `OTEL_BY_CLOUD=true` (the default) only the per-cloud gauges are emitted; with `OTEL_BY_CLOUD=false` only the generic gauge is emitted. Dashboards or alerts querying the generic name must set `OTEL_BY_CLOUD=false` or switch to the per-cloud names.

`cloud.cost.month-to-date` (including its `total` point) is only observed for a cloud after its first successful fetch; before that a cloud emits no data point and the `total` point is omitted until at least one enabled cloud has succeeded. After a later failed fetch the last-known values stay observed.
