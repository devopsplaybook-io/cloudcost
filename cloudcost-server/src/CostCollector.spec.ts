import { SpanStatusCode } from "@opentelemetry/api";
import {
  CLOUDS,
  cost,
  deepseekBalances,
  jevBalances,
  moonshotAIBalances,
  qoderQuotaUsage,
  qoderTokenBalances,
  zaiBalances,
} from "./CloudDefinitions";
import { Config } from "./Config";
import { CostCollectorFetch, CostCollectorInit } from "./CostCollector";
import {
  GetProviderFetchStatus,
  ResetFetchStatuses,
} from "./FetchStatus";
import { AlibabaCloudGetMonthCurrent } from "./cloud/AlibabaCloudCost";
import { AWSGetMonthCurrent } from "./cloud/AWSCost";
import { AzureGetMonthCurrent } from "./cloud/AzureCost";
import { CloudflareGetMonthCurrent } from "./cloud/CloudflareCost";
import { DeepSeekGetBalance } from "./cloud/DeepSeekCost";
import { GitHubGetMonthCurrent } from "./cloud/GitHubCost";
import { GoogleCloudGetMonthCurrent } from "./cloud/GoogleCloudCost";
import { JevGetBalance } from "./cloud/JevCost";
import { MoonshotAIGetBalance } from "./cloud/MoonshotAICost";
import { QoderGetBalance } from "./cloud/QoderCost";
import { ZAIGetBalance } from "./cloud/ZAICost";
import { OTelTracer } from "./OTelContext";

jest.mock("./cloud/AlibabaCloudCost", () => ({
  AlibabaCloudGetMonthCurrent: jest.fn(),
}));
jest.mock("./cloud/AWSCost", () => ({ AWSGetMonthCurrent: jest.fn() }));
jest.mock("./cloud/AzureCost", () => ({ AzureGetMonthCurrent: jest.fn() }));
jest.mock("./cloud/CloudflareCost", () => ({
  CloudflareGetMonthCurrent: jest.fn(),
}));
jest.mock("./cloud/DeepSeekCost", () => ({ DeepSeekGetBalance: jest.fn() }));
jest.mock("./cloud/GitHubCost", () => ({ GitHubGetMonthCurrent: jest.fn() }));
jest.mock("./cloud/GoogleCloudCost", () => ({
  GoogleCloudGetMonthCurrent: jest.fn(),
}));
jest.mock("./cloud/MoonshotAICost", () => ({ MoonshotAIGetBalance: jest.fn() }));
jest.mock("./cloud/ZAICost", () => ({ ZAIGetBalance: jest.fn() }));
jest.mock("./cloud/JevCost", () => ({ JevGetBalance: jest.fn() }));
jest.mock("./cloud/QoderCost", () => ({ QoderGetBalance: jest.fn() }));

jest.mock("./OTelContext", () => {
  const span = {
    addEvent: jest.fn(),
    setAttribute: jest.fn(),
    setStatus: jest.fn(),
    end: jest.fn(),
  };
  const moduleLogger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  };
  return {
    mockLogger: moduleLogger,
    OTelLogger: () => ({ createModuleLogger: () => moduleLogger }),
    OTelTracer: () => ({ startSpan: () => span }),
  };
});

function mockLogger(): {
  info: jest.Mock;
  warn: jest.Mock;
  error: jest.Mock;
  debug: jest.Mock;
} {
  return (
    jest.requireMock("./OTelContext") as unknown as {
      mockLogger: {
        info: jest.Mock;
        warn: jest.Mock;
        error: jest.Mock;
        debug: jest.Mock;
      };
    }
  ).mockLogger;
}

describe("CostCollector", () => {
  const span = OTelTracer().startSpan("test") as unknown as {
    addEvent: jest.Mock;
    setAttribute: jest.Mock;
    setStatus: jest.Mock;
    end: jest.Mock;
  };
  const fetchers = {
    aws: jest.mocked(AWSGetMonthCurrent),
    azure: jest.mocked(AzureGetMonthCurrent),
    alibabacloud: jest.mocked(AlibabaCloudGetMonthCurrent),
    googlecloud: jest.mocked(GoogleCloudGetMonthCurrent),
    cloudflare: jest.mocked(CloudflareGetMonthCurrent),
    github: jest.mocked(GitHubGetMonthCurrent),
  };
  const llmFetchers = {
    deepseek: jest.mocked(DeepSeekGetBalance),
    moonshotai: jest.mocked(MoonshotAIGetBalance),
    zai: jest.mocked(ZAIGetBalance),
    jev: jest.mocked(JevGetBalance),
  };
  const qoderFetcher = jest.mocked(QoderGetBalance);

  beforeEach(() => {
    jest.clearAllMocks();
    ResetFetchStatuses();
    for (const cloud of CLOUDS) {
      cost[cloud.key] = { total: 0, services: {} };
    }
    deepseekBalances.CNY = undefined;
    deepseekBalances.USD = undefined;
    moonshotAIBalances.USD = undefined;
    zaiBalances.USD = undefined;
    jevBalances.USD = undefined;
    qoderTokenBalances.plan = undefined;
    qoderTokenBalances.addon = undefined;
    qoderTokenBalances.dedicated = undefined;
    delete qoderQuotaUsage.totalUsagePercent;
    delete qoderQuotaUsage.isQuotaExceeded;
    for (const fetcher of Object.values(fetchers)) {
      fetcher.mockResolvedValue({ total: 0, services: {} });
    }
    llmFetchers.deepseek.mockResolvedValue([]);
    llmFetchers.moonshotai.mockResolvedValue([]);
    llmFetchers.zai.mockResolvedValue({ balances: [] });
    llmFetchers.jev.mockResolvedValue({ balances: [] });
    qoderFetcher.mockResolvedValue({ balances: [] });
  });

  it("should fetch enabled providers in parallel", async () => {
    const config = new Config();
    config.COST_ENABLED_AWS = true;
    config.COST_ENABLED_AZURE = true;
    CostCollectorInit(config);
    // The AWS fetch resolves only once the Azure fetch has started: a serial
    // loop would deadlock (and fail the test through its timeout).
    let resolveAws: (value: { total: number; services: Record<string, number> }) => void;
    fetchers.aws.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveAws = resolve;
        }),
    );
    fetchers.azure.mockImplementation(async () => {
      resolveAws({ total: 10.5, services: { "Amazon S3": 10.5 } });
      return { total: 2.25, services: {} };
    });

    await CostCollectorFetch();

    expect(fetchers.aws).toHaveBeenCalledTimes(1);
    expect(fetchers.azure).toHaveBeenCalledTimes(1);
    expect(fetchers.alibabacloud).not.toHaveBeenCalled();
    expect(cost.aws).toEqual({ total: 10.5, services: { "Amazon S3": 10.5 } });
    expect(cost.azure).toEqual({ total: 2.25, services: {} });
    expect(span.end).toHaveBeenCalled();
  });

  it("should mark the cycle span OK and record the provider outcomes", async () => {
    const config = new Config();
    config.COST_ENABLED_AWS = true;
    config.COST_ENABLED_DEEPSEEK = true;
    CostCollectorInit(config);

    await CostCollectorFetch();

    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setAttribute).toHaveBeenCalledWith("providers.enabled", 2);
    expect(span.setAttribute).toHaveBeenCalledWith("providers.succeeded", 2);
    expect(span.setAttribute).toHaveBeenCalledWith("providers.failed", 0);
    expect(span.setAttribute).not.toHaveBeenCalledWith(
      "providers.failed.names",
      expect.anything(),
    );
    expect(span.end).toHaveBeenCalled();
  });

  it("should contain a provider failure without overwriting its last cost", async () => {
    const config = new Config();
    config.COST_ENABLED_AWS = true;
    config.COST_ENABLED_AZURE = true;
    CostCollectorInit(config);
    fetchers.aws.mockResolvedValue({ total: 10, services: {} });
    fetchers.azure.mockRejectedValue(new Error("429 Too Many Requests"));
    cost.azure = { total: 5, services: { "Virtual Machines": 5 } };

    await CostCollectorFetch();

    expect(cost.aws).toEqual({ total: 10, services: {} });
    expect(cost.azure).toEqual({ total: 5, services: { "Virtual Machines": 5 } });
    // The failing provider stays on its child span; the cycle span is OK.
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setStatus).not.toHaveBeenCalledWith(
      expect.objectContaining({ code: SpanStatusCode.ERROR }),
    );
    expect(span.setAttribute).toHaveBeenCalledWith("providers.enabled", 2);
    expect(span.setAttribute).toHaveBeenCalledWith("providers.succeeded", 1);
    expect(span.setAttribute).toHaveBeenCalledWith("providers.failed", 1);
    expect(span.setAttribute).toHaveBeenCalledWith(
      "providers.failed.names",
      "azure",
    );
    expect(fetchers.azure).toHaveBeenCalledWith(span, config);
    expect(GetProviderFetchStatus("aws")).toMatchObject({
      lastAttemptSuccess: true,
      consecutiveFailures: 0,
    });
    expect(GetProviderFetchStatus("azure")).toMatchObject({
      lastAttemptSuccess: false,
      lastError: "429 Too Many Requests",
      consecutiveFailures: 1,
    });
  });

  it("resets the fetch failure count after a successful fetch", async () => {
    const config = new Config();
    config.COST_ENABLED_AZURE = true;
    CostCollectorInit(config);
    fetchers.azure.mockRejectedValueOnce(new Error("429 Too Many Requests"));

    await CostCollectorFetch();
    expect(GetProviderFetchStatus("azure")?.consecutiveFailures).toBe(1);

    await CostCollectorFetch();

    expect(GetProviderFetchStatus("azure")).toMatchObject({
      lastAttemptSuccess: true,
      consecutiveFailures: 0,
      lastError: undefined,
    });
  });

  it("should record LLM balances and contain fetch failures", async () => {
    const config = new Config();
    config.COST_ENABLED_DEEPSEEK = true;
    config.COST_ENABLED_MOONSHOTAI = true;
    config.COST_ENABLED_JEV = true;
    CostCollectorInit(config);
    llmFetchers.deepseek.mockResolvedValue([
      { currency: "USD", total_balance: 5.5 },
    ]);
    llmFetchers.moonshotai.mockRejectedValue(new Error("timeout"));
    llmFetchers.jev.mockResolvedValue({
      balances: [{ currency: "USD", available_balance: 4.25 }],
    });

    await CostCollectorFetch();

    expect(deepseekBalances.USD).toBe(5.5);
    expect(jevBalances.USD).toBe(4.25);
    expect(llmFetchers.zai).not.toHaveBeenCalled();
  });

  it("should contain a Jev failure without breaking the other fetches", async () => {
    const config = new Config();
    config.COST_ENABLED_DEEPSEEK = true;
    config.COST_ENABLED_JEV = true;
    CostCollectorInit(config);
    llmFetchers.deepseek.mockResolvedValue([
      { currency: "USD", total_balance: 5.5 },
    ]);
    llmFetchers.jev.mockRejectedValue(new Error("401 Unauthorized"));

    await CostCollectorFetch();

    expect(deepseekBalances.USD).toBe(5.5);
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setStatus).not.toHaveBeenCalledWith(
      expect.objectContaining({ code: SpanStatusCode.ERROR }),
    );
    expect(span.setAttribute).toHaveBeenCalledWith("providers.enabled", 2);
    expect(span.setAttribute).toHaveBeenCalledWith("providers.succeeded", 1);
    expect(span.setAttribute).toHaveBeenCalledWith("providers.failed", 1);
    expect(span.setAttribute).toHaveBeenCalledWith(
      "providers.failed.names",
      "jev",
    );
    expect(llmFetchers.jev).toHaveBeenCalledWith(span);
    expect(GetProviderFetchStatus("deepseek")).toMatchObject({
      lastAttemptSuccess: true,
      consecutiveFailures: 0,
    });
    expect(GetProviderFetchStatus("jev")).toMatchObject({
      lastAttemptSuccess: false,
      lastError: "401 Unauthorized",
      consecutiveFailures: 1,
    });
  });

  it("should clear known currencies that a successful fetch no longer reports", async () => {
    const config = new Config();
    config.COST_ENABLED_DEEPSEEK = true;
    CostCollectorInit(config);
    deepseekBalances.CNY = 3;
    deepseekBalances.USD = 5;
    llmFetchers.deepseek.mockResolvedValue([
      { currency: "USD", total_balance: 4 },
    ]);

    await CostCollectorFetch();

    expect(deepseekBalances.USD).toBe(4);
    expect(deepseekBalances.CNY).toBeUndefined();
  });

  it("should clear a stale balance when a successful fetch returns no value", async () => {
    const config = new Config();
    config.COST_ENABLED_ZAI = true;
    CostCollectorInit(config);
    zaiBalances.USD = 9.5;
    llmFetchers.zai.mockResolvedValue({ balances: [] });

    await CostCollectorFetch();

    expect(zaiBalances.USD).toBeUndefined();
    expect(GetProviderFetchStatus("zai")?.lastAttemptSuccess).toBe(true);
  });

  it("should record a Jev business error as a failed fetch and keep the last balance", async () => {
    const config = new Config();
    config.COST_ENABLED_JEV = true;
    CostCollectorInit(config);
    jevBalances.USD = 4.25;
    llmFetchers.jev.mockResolvedValue({
      balances: [],
      error:
        "JEV_API_KEY is not an OpenRouter key (expected sk-or-v1-...); the Jev credit cannot be fetched with this key",
    });

    for (let i = 0; i < 3; i++) {
      await CostCollectorFetch();
    }

    expect(jevBalances.USD).toBe(4.25);
    expect(GetProviderFetchStatus("jev")).toMatchObject({
      lastAttemptSuccess: false,
      lastError: expect.stringContaining(
        "JEV_API_KEY is not an OpenRouter key",
      ),
      consecutiveFailures: 3,
    });
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setStatus).not.toHaveBeenCalledWith(
      expect.objectContaining({ code: SpanStatusCode.ERROR }),
    );
    expect(span.setAttribute).toHaveBeenCalledWith(
      "providers.failed.names",
      "jev",
    );
  });

  it("should record a Z.AI business error as a failed fetch and keep the last balance", async () => {
    const config = new Config();
    config.COST_ENABLED_ZAI = true;
    CostCollectorInit(config);
    zaiBalances.USD = 3.5;
    llmFetchers.zai.mockResolvedValue({
      balances: [],
      error:
        "Z.AI account API returned success=false: Authentication Failed",
    });

    await CostCollectorFetch();

    expect(zaiBalances.USD).toBe(3.5);
    expect(GetProviderFetchStatus("zai")).toMatchObject({
      lastAttemptSuccess: false,
      lastError:
        "Z.AI account API returned success=false: Authentication Failed",
      consecutiveFailures: 1,
    });
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setStatus).not.toHaveBeenCalledWith(
      expect.objectContaining({ code: SpanStatusCode.ERROR }),
    );
    expect(span.setAttribute).toHaveBeenCalledWith(
      "providers.failed.names",
      "zai",
    );
  });

  it("should keep the last known balance when the fetch fails", async () => {
    const config = new Config();
    config.COST_ENABLED_JEV = true;
    CostCollectorInit(config);
    jevBalances.USD = 4.25;
    llmFetchers.jev.mockRejectedValue(new Error("timeout"));

    await CostCollectorFetch();

    expect(jevBalances.USD).toBe(4.25);
    expect(GetProviderFetchStatus("jev")?.lastAttemptSuccess).toBe(false);
  });

  it("should keep the last known DeepSeek balance when a malformed payload is rejected", async () => {
    const config = new Config();
    config.COST_ENABLED_DEEPSEEK = true;
    CostCollectorInit(config);
    deepseekBalances.CNY = 3;
    deepseekBalances.USD = 5;
    llmFetchers.deepseek.mockRejectedValue(
      new Error(
        "DeepSeek balance API returned an invalid payload: balance_infos must be an array",
      ),
    );

    await CostCollectorFetch();

    expect(deepseekBalances.CNY).toBe(3);
    expect(deepseekBalances.USD).toBe(5);
    expect(GetProviderFetchStatus("deepseek")).toMatchObject({
      lastAttemptSuccess: false,
      lastError:
        "DeepSeek balance API returned an invalid payload: balance_infos must be an array",
      consecutiveFailures: 1,
    });
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setAttribute).toHaveBeenCalledWith(
      "providers.failed.names",
      "deepseek",
    );
  });

  it("should bound the span event and log per-service costs at debug level", async () => {
    const config = new Config();
    config.COST_ENABLED_AWS = true;
    CostCollectorInit(config);
    fetchers.aws.mockResolvedValue({
      total: 12.5,
      services: { "Amazon S3": 10, "Amazon EC2": 2.5 },
    });

    await CostCollectorFetch();

    expect(span.addEvent).toHaveBeenCalledTimes(1);
    expect(span.addEvent).toHaveBeenCalledWith(
      "AWS cost: $12.5 (2 services)",
    );
    expect(mockLogger().info).toHaveBeenCalledWith(
      "Current month AWS cost: $12.5",
      span,
    );
    expect(mockLogger().debug).toHaveBeenCalledWith(
      "AWS - Amazon S3: $10",
      span,
    );
    expect(mockLogger().debug).toHaveBeenCalledWith(
      "AWS - Amazon EC2: $2.5",
      span,
    );
    const perServiceInfo = mockLogger().info.mock.calls.filter((call) =>
      ["Amazon S3", "Amazon EC2"].some((service) =>
        String(call[0]).includes(service),
      ),
    );
    expect(perServiceInfo).toEqual([]);
  });

  it("should not call disabled providers", async () => {
    CostCollectorInit(new Config());

    await CostCollectorFetch();

    for (const fetcher of Object.values(fetchers)) {
      expect(fetcher).not.toHaveBeenCalled();
    }
    for (const fetcher of Object.values(llmFetchers)) {
      expect(fetcher).not.toHaveBeenCalled();
    }
    expect(qoderFetcher).not.toHaveBeenCalled();
  });

  it("should record Qoder buckets and usage metadata, resetting stale buckets", async () => {
    const config = new Config();
    config.COST_ENABLED_QODER = true;
    CostCollectorInit(config);
    qoderTokenBalances.plan = 5;
    qoderTokenBalances.addon = 6;
    qoderTokenBalances.dedicated = 7;
    qoderFetcher.mockResolvedValue({
      balances: [
        { provider: "qoder", bucket: "plan", remaining: 0 },
        { provider: "qoder", bucket: "addon", remaining: 143 },
      ],
      usage: { totalUsagePercent: 88, isQuotaExceeded: false },
    });

    await CostCollectorFetch();

    expect(qoderTokenBalances).toEqual({
      plan: 0,
      addon: 143,
      dedicated: undefined,
    });
    expect(qoderQuotaUsage).toEqual({
      totalUsagePercent: 88,
      isQuotaExceeded: false,
    });
    expect(GetProviderFetchStatus("qoder")).toMatchObject({
      lastAttemptSuccess: true,
      consecutiveFailures: 0,
    });
  });

  it("should record a Qoder business error as a failed fetch and keep the last state", async () => {
    const config = new Config();
    config.COST_ENABLED_QODER = true;
    CostCollectorInit(config);
    qoderTokenBalances.plan = 0;
    qoderTokenBalances.addon = 143;
    qoderQuotaUsage.totalUsagePercent = 88;
    qoderQuotaUsage.isQuotaExceeded = false;
    qoderFetcher.mockResolvedValue({
      balances: [],
      error: "Qoder token exchange failed: HTTP 401",
    });

    await CostCollectorFetch();

    expect(qoderTokenBalances).toEqual({
      plan: 0,
      addon: 143,
      dedicated: undefined,
    });
    expect(qoderQuotaUsage).toEqual({
      totalUsagePercent: 88,
      isQuotaExceeded: false,
    });
    expect(GetProviderFetchStatus("qoder")).toMatchObject({
      lastAttemptSuccess: false,
      lastError: "Qoder token exchange failed: HTTP 401",
      consecutiveFailures: 1,
    });
    expect(span.setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(span.setAttribute).toHaveBeenCalledWith(
      "providers.failed.names",
      "qoder",
    );
  });

  it("should keep the last Qoder state when the fetch throws", async () => {
    const config = new Config();
    config.COST_ENABLED_QODER = true;
    CostCollectorInit(config);
    qoderTokenBalances.addon = 143;
    qoderFetcher.mockRejectedValue(new Error("timeout"));

    await CostCollectorFetch();

    expect(qoderTokenBalances.addon).toBe(143);
    expect(GetProviderFetchStatus("qoder")).toMatchObject({
      lastAttemptSuccess: false,
      lastError: "timeout",
      consecutiveFailures: 1,
    });
  });
});
