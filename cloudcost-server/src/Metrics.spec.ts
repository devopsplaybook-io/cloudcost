import { StandardMeter } from "@devopsplaybook.io/otel-utils";
import { Config } from "./Config";
import {
  cost,
  jevBalances,
  qoderTokenBalances,
  zaiBalances,
} from "./CloudDefinitions";
import {
  RecordFetchFailure,
  RecordFetchSuccess,
  ResetFetchStatuses,
} from "./FetchStatus";
import { MetricsInit } from "./Metrics";
import { OTelMeter } from "./OTelContext";

type GaugeCallback = (result: {
  observe: (value: number, attributes?: Record<string, string>) => void;
}) => void;

jest.mock("./OTelContext", () => ({
  OTelLogger: () => ({
    createModuleLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
  }),
  OTelMeter: jest.fn(),
  OTelTracer: () => ({ startSpan: jest.fn() }),
}));

describe("Metrics", () => {
  const callbacks = new Map<string, GaugeCallback>();
  const createObservableGauge = jest.fn(
    (name: string, callback: GaugeCallback) => {
      callbacks.set(name, callback);
    },
  );
  const meter = { createObservableGauge } as unknown as StandardMeter;

  beforeEach(() => {
    callbacks.clear();
    createObservableGauge.mockClear();
    jest.mocked(OTelMeter).mockReturnValue(meter);
    ResetFetchStatuses();
    cost.github = { total: 0, services: {} };
    qoderTokenBalances.plan = undefined;
    qoderTokenBalances.addon = undefined;
    qoderTokenBalances.dedicated = undefined;
    jevBalances.USD = 0;
    zaiBalances.USD = 0;
  });

  function collect(name: string): { value: number; attributes?: Record<string, string> }[] {
    const points: { value: number; attributes?: Record<string, string> }[] = [];
    callbacks.get(name)?.({
      observe: (value, attributes) => points.push({ value, attributes }),
    });
    return points;
  }

  it("includes GitHub in total and per-cloud cost gauges when enabled", () => {
    const config = new Config();
    config.COST_ENABLED_GITHUB = true;
    config.OTEL_BY_CLOUD = true;
    cost.github = {
      total: 12.34,
      services: { "Copilot / Premium requests": 12.34 },
    };
    RecordFetchSuccess("github", new Date());

    MetricsInit(config);

    expect(collect("cloud.cost.month-to-date")).toContainEqual({
      value: 12.34,
      attributes: { cloud: "github" },
    });
    expect(collect("cloud.cost.month-to-date")).toContainEqual({
      value: 12.34,
      attributes: { cloud: "total" },
    });
    expect(callbacks.has("cloud.cost.service.month-to-date")).toBe(false);
    expect(collect("cloud.cost.service.month-to-date.github")).toContainEqual({
      value: 12.34,
      attributes: {
        cloud: "github",
        service: "Copilot / Premium requests",
      },
    });
  });

  it("omits an enabled cloud and the total until it has a successful fetch", () => {
    const config = new Config();
    config.COST_ENABLED_GITHUB = true;
    cost.github = {
      total: 12.34,
      services: { "Copilot / Premium requests": 12.34 },
    };

    MetricsInit(config);

    expect(collect("cloud.cost.month-to-date")).toEqual([]);
  });

  it("keeps observing the last known cost after a later failed fetch", () => {
    const config = new Config();
    config.COST_ENABLED_GITHUB = true;
    cost.github = {
      total: 12.34,
      services: { "Copilot / Premium requests": 12.34 },
    };
    RecordFetchSuccess("github", new Date());
    RecordFetchFailure("github", new Date(), "timeout");

    MetricsInit(config);

    expect(collect("cloud.cost.month-to-date")).toEqual([
      { value: 12.34, attributes: { cloud: "github" } },
      { value: 12.34, attributes: { cloud: "total" } },
    ]);
  });

  it("observes only successfully fetched clouds in the total", () => {
    const config = new Config();
    config.COST_ENABLED_GITHUB = true;
    config.COST_ENABLED_AWS = true;
    cost.github = { total: 12.34, services: {} };
    cost.aws = { total: 5.5, services: {} };
    RecordFetchSuccess("github", new Date());

    MetricsInit(config);

    expect(collect("cloud.cost.month-to-date")).toEqual([
      { value: 12.34, attributes: { cloud: "github" } },
      { value: 12.34, attributes: { cloud: "total" } },
    ]);
  });

  it("emits only the generic service gauge when OTEL_BY_CLOUD is false", () => {
    const config = new Config();
    config.COST_ENABLED_GITHUB = true;
    config.OTEL_BY_CLOUD = false;
    cost.github = {
      total: 12.34,
      services: { "Copilot / Premium requests": 12.34 },
    };

    MetricsInit(config);

    expect(callbacks.has("cloud.cost.service.month-to-date")).toBe(true);
    expect(callbacks.has("cloud.cost.service.month-to-date.github")).toBe(false);
    expect(collect("cloud.cost.service.month-to-date")).toEqual([
      {
        value: 12.34,
        attributes: {
          cloud: "github",
          service: "Copilot / Premium requests",
        },
      },
    ]);
  });

  it("registers an extensible AI-token gauge without inventing a balance", () => {
    const config = new Config();
    config.COST_ENABLED_QODER = true;

    MetricsInit(config);

    expect(createObservableGauge).toHaveBeenCalledWith(
      "ai.balance.ai-tokens",
      expect.any(Function),
      "Remaining AI tokens/credits by provider and bucket",
    );
    expect(collect("ai.balance.ai-tokens")).toEqual([]);

    qoderTokenBalances.plan = 0;
    qoderTokenBalances.addon = 143;
    expect(collect("ai.balance.ai-tokens")).toEqual([
      { value: 0, attributes: { provider: "qoder", bucket: "plan" } },
      { value: 143, attributes: { provider: "qoder", bucket: "addon" } },
    ]);
  });

  it("reports zero and omits unknown AI-token buckets without a total point", () => {
    const config = new Config();
    config.COST_ENABLED_QODER = true;
    qoderTokenBalances.plan = 0;
    qoderTokenBalances.addon = undefined;
    qoderTokenBalances.dedicated = 1000;

    MetricsInit(config);

    const points = collect("ai.balance.ai-tokens");
    expect(points).toEqual([
      { value: 0, attributes: { provider: "qoder", bucket: "plan" } },
      { value: 1000, attributes: { provider: "qoder", bucket: "dedicated" } },
    ]);
    expect(
      points.some((point) => point.attributes?.provider === "total"),
    ).toBe(false);
  });

  it("does not register the AI-token gauge or a currency gauge for Qoder when disabled", () => {
    MetricsInit(new Config());

    expect(callbacks.has("ai.balance.ai-tokens")).toBe(false);
  });

  it("does not register the AI-token gauge for a disabled Qoder config", () => {
    const config = new Config();
    config.COST_ENABLED_QODER = false;
    qoderTokenBalances.addon = 143;

    MetricsInit(config);

    expect(callbacks.has("ai.balance.ai-tokens")).toBe(false);
  });

  it("registers no USD or CNY gauge for Qoder", () => {
    const config = new Config();
    config.COST_ENABLED_QODER = true;
    qoderTokenBalances.addon = 143;

    MetricsInit(config);

    expect(callbacks.has("ai.balance.usd")).toBe(false);
    expect(callbacks.has("ai.balance.cny")).toBe(false);
  });

  it("does not register GitHub-specific gauges when disabled", () => {
    MetricsInit(new Config());

    expect(callbacks.has("cloud.cost.service.month-to-date.github")).toBe(
      false,
    );
  });

  it("reports Jev credit in the USD gauge and sums it into the total", () => {
    const config = new Config();
    config.COST_ENABLED_JEV = true;
    config.COST_ENABLED_ZAI = true;
    jevBalances.USD = 5;
    zaiBalances.USD = 2;

    MetricsInit(config);

    const points = collect("ai.balance.usd");
    expect(points).toContainEqual({ value: 5, attributes: { provider: "jev" } });
    expect(points).toContainEqual({ value: 2, attributes: { provider: "zai" } });
    expect(points).toContainEqual({ value: 7, attributes: { provider: "total" } });
  });

  it("reports a zero balance so a depleted provider stays visible", () => {
    const config = new Config();
    config.COST_ENABLED_JEV = true;
    config.COST_ENABLED_ZAI = true;
    jevBalances.USD = 0;
    zaiBalances.USD = 2;

    MetricsInit(config);

    const points = collect("ai.balance.usd");
    expect(points).toContainEqual({ value: 0, attributes: { provider: "jev" } });
    expect(points).toContainEqual({ value: 2, attributes: { provider: "zai" } });
    expect(points).toContainEqual({ value: 2, attributes: { provider: "total" } });
  });

  it("does not report a provider whose balance is not known yet", () => {
    const config = new Config();
    config.COST_ENABLED_JEV = true;
    config.COST_ENABLED_ZAI = true;
    jevBalances.USD = undefined;
    zaiBalances.USD = 2;

    MetricsInit(config);

    const points = collect("ai.balance.usd");
    expect(points).toContainEqual({ value: 2, attributes: { provider: "zai" } });
    expect(points).not.toContainEqual(
      expect.objectContaining({ attributes: { provider: "jev" } }),
    );
    expect(points).toContainEqual({ value: 2, attributes: { provider: "total" } });
  });

  it("reports only the total when every known balance is zero", () => {
    const config = new Config();
    config.COST_ENABLED_JEV = true;
    config.COST_ENABLED_ZAI = true;
    jevBalances.USD = 0;
    zaiBalances.USD = 0;

    MetricsInit(config);

    const points = collect("ai.balance.usd");
    expect(points).toContainEqual({ value: 0, attributes: { provider: "jev" } });
    expect(points).toContainEqual({ value: 0, attributes: { provider: "zai" } });
    expect(points).toContainEqual({ value: 0, attributes: { provider: "total" } });
  });

  it("does not register the USD credit gauge when no USD provider is enabled", () => {
    MetricsInit(new Config());

    expect(callbacks.has("ai.balance.usd")).toBe(false);
  });
});
