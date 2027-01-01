import { Span } from "@opentelemetry/sdk-trace";
import axios from "axios";
import { COST_HTTP_TIMEOUT_MS } from "./CostBreakdownInterface";
import {
  QODER_DEFAULT_API_BASE,
  QoderClearTokenCache,
  QoderGetBalance,
} from "./QoderCost";

jest.mock("axios");

jest.mock("../OTelContext", () => {
  const moduleLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const span = { end: jest.fn(), setStatus: jest.fn() };
  return {
    mockLogger: moduleLogger,
    mockSpan: span,
    OTelLogger: () => ({ createModuleLogger: () => moduleLogger }),
    OTelTracer: () => ({ startSpan: () => span }),
  };
});

function mockLogger(): { info: jest.Mock; warn: jest.Mock; error: jest.Mock } {
  return (
    jest.requireMock("../OTelContext") as unknown as {
      mockLogger: { info: jest.Mock; warn: jest.Mock; error: jest.Mock };
    }
  ).mockLogger;
}

function mockSpan(): { end: jest.Mock; setStatus: jest.Mock } {
  return (
    jest.requireMock("../OTelContext") as unknown as {
      mockSpan: { end: jest.Mock; setStatus: jest.Mock };
    }
  ).mockSpan;
}

function httpError(status: number, headers?: Record<string, string>): Error {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    response: { status, headers },
  });
}

function usageData(overrides: Record<string, unknown> = {}) {
  return {
    usageType: "credits",
    totalUsagePercentage: 0.88,
    isQuotaExceeded: false,
    userQuota: { total: 6000, used: 6000, remaining: 0, unit: "credits" },
    addOnQuota: { total: 2400, used: 2257, remaining: 143, unit: "credits" },
    dedicatedResourcePackages: [
      {
        id: "pkg-1",
        name: "Qoder Bot Exclusive Credits",
        remaining: 1000,
        unit: "credits",
      },
    ],
    ...overrides,
  };
}

function mockExchange(data: Record<string, unknown> = {}) {
  return { data: { token: "jt-secret-1", expires_in: 86400000, ...data } };
}

describe("QoderCost", () => {
  const mockedAxios = jest.mocked(axios);
  const fakeSpan = {} as unknown as Span;

  beforeEach(() => {
    jest.clearAllMocks();
    QoderClearTokenCache();
    delete process.env.QODER_PERSONAL_ACCESS_TOKEN;
    delete process.env.QODER_MACHINE_ID;
    delete process.env.QODER_API_BASE;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe("QoderGetBalance", () => {
    it("should throw when QODER_PERSONAL_ACCESS_TOKEN is missing and mark the span as errored", async () => {
      await expect(QoderGetBalance(fakeSpan)).rejects.toThrow(
        "Missing QODER_PERSONAL_ACCESS_TOKEN",
      );
      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(mockedAxios.get).not.toHaveBeenCalled();
      expect(mockSpan().setStatus).toHaveBeenCalledWith({
        code: 2,
        message: "Missing QODER_PERSONAL_ACCESS_TOKEN",
      });
      expect(mockSpan().end).toHaveBeenCalledTimes(1);
      expect(mockSpan().setStatus.mock.invocationCallOrder[0]).toBeLessThan(
        mockSpan().end.mock.invocationCallOrder[0],
      );
    });

    it("should exchange the PAT and parse plan, addon and dedicated buckets", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      mockedAxios.get.mockResolvedValueOnce({ data: usageData() });

      const result = await QoderGetBalance(fakeSpan);

      expect(result.balances).toEqual([
        { provider: "qoder", bucket: "plan", remaining: 0 },
        { provider: "qoder", bucket: "addon", remaining: 143 },
        { provider: "qoder", bucket: "dedicated", remaining: 1000 },
      ]);
      expect(result.usage).toEqual({
        totalUsagePercent: 88,
        isQuotaExceeded: false,
      });
      expect(result.error).toBeUndefined();
      expect(mockedAxios.post).toHaveBeenCalledWith(
        `${QODER_DEFAULT_API_BASE}/api/v1/jobToken/exchange`,
        { personal_token: "pt-secret" },
        expect.objectContaining({
          headers: expect.objectContaining({ Accept: "application/json" }),
          timeout: COST_HTTP_TIMEOUT_MS,
        }),
      );
      expect(mockedAxios.get).toHaveBeenCalledWith(
        `${QODER_DEFAULT_API_BASE}/api/v2/quota/usage`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer jt-secret-1",
            Accept: "application/json",
          }),
          timeout: COST_HTTP_TIMEOUT_MS,
        }),
      );
    });

    it("should round remaining values to two decimals and sum dedicated packages", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      mockedAxios.get.mockResolvedValueOnce({
        data: usageData({
          userQuota: { remaining: 12.3456 },
          addOnQuota: { remaining: 0 },
          dedicatedResourcePackages: [
            { remaining: 10.111 },
            { remaining: 0.116 },
          ],
        }),
      });

      const result = await QoderGetBalance(fakeSpan);

      expect(result.balances).toEqual([
        { provider: "qoder", bucket: "plan", remaining: 12.35 },
        { provider: "qoder", bucket: "addon", remaining: 0 },
        { provider: "qoder", bucket: "dedicated", remaining: 10.23 },
      ]);
    });

    it("should send QODER_MACHINE_ID when set and omit it otherwise", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      process.env.QODER_MACHINE_ID = "machine-123";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      mockedAxios.get.mockResolvedValueOnce({ data: usageData() });

      await QoderGetBalance(fakeSpan);

      expect(mockedAxios.post).toHaveBeenCalledWith(
        expect.any(String),
        { personal_token: "pt-secret", machine_id: "machine-123" },
        expect.anything(),
      );

      QoderClearTokenCache();
      process.env.QODER_MACHINE_ID = "";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      mockedAxios.get.mockResolvedValueOnce({ data: usageData() });

      await QoderGetBalance(fakeSpan);

      expect(mockedAxios.post).toHaveBeenLastCalledWith(
        expect.any(String),
        { personal_token: "pt-secret" },
        expect.anything(),
      );
    });

    it("should use QODER_API_BASE and strip a trailing slash", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      process.env.QODER_API_BASE = "https://qoder.example.test/";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      mockedAxios.get.mockResolvedValueOnce({ data: usageData() });

      await QoderGetBalance(fakeSpan);

      expect(mockedAxios.post).toHaveBeenCalledWith(
        "https://qoder.example.test/api/v1/jobToken/exchange",
        expect.anything(),
        expect.anything(),
      );
      expect(mockedAxios.get).toHaveBeenCalledWith(
        "https://qoder.example.test/api/v2/quota/usage",
        expect.anything(),
      );
    });

    it("should reject a non-HTTPS QODER_API_BASE before sending credentials", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      process.env.QODER_API_BASE = "http://qoder.example.test";

      await expect(QoderGetBalance(fakeSpan)).rejects.toThrow(
        "QODER_API_BASE must be a valid https URL (got 'http://qoder.example.test')",
      );
      expect(mockedAxios.post).not.toHaveBeenCalled();
      expect(mockedAxios.get).not.toHaveBeenCalled();
      expect(mockSpan().setStatus).toHaveBeenCalledWith({
        code: 2,
        message:
          "QODER_API_BASE must be a valid https URL (got 'http://qoder.example.test')",
      });
      expect(mockSpan().end).toHaveBeenCalledTimes(1);
    });

    it("should reuse the cached job token across calls", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValue(mockExchange());
      mockedAxios.get.mockResolvedValue({ data: usageData() });

      await QoderGetBalance(fakeSpan);
      await QoderGetBalance(fakeSpan);

      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
      expect(mockedAxios.get).toHaveBeenCalledTimes(2);
    });

    it("should refresh the cached token shortly before its expiry", async () => {
      jest.useFakeTimers().setSystemTime(new Date("2026-12-16T10:00:00Z"));
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      const expiresAt = new Date("2026-12-16T10:10:00Z").toISOString();
      mockedAxios.post.mockResolvedValue(mockExchange({ expires_at: expiresAt }));
      mockedAxios.get.mockResolvedValue({ data: usageData() });

      await QoderGetBalance(fakeSpan);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);

      // 4 minutes elapsed: within 5 minutes of the expiry, still cached.
      jest.setSystemTime(new Date("2026-12-16T10:04:00Z"));
      await QoderGetBalance(fakeSpan);
      expect(mockedAxios.post).toHaveBeenCalledTimes(1);

      // 6 minutes elapsed: inside the 5-minute refresh window, re-exchanged.
      jest.setSystemTime(new Date("2026-12-16T10:06:00Z"));
      await QoderGetBalance(fakeSpan);
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });

    it("should derive the expiry from expires_at in epoch milliseconds", async () => {
      jest.useFakeTimers().setSystemTime(new Date("2026-12-16T10:00:00Z"));
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValue(
        mockExchange({ expires_at: Date.now() + 10 * 60 * 1000 }),
      );
      mockedAxios.get.mockResolvedValue({ data: usageData() });

      await QoderGetBalance(fakeSpan);
      await QoderGetBalance(fakeSpan);

      expect(mockedAxios.post).toHaveBeenCalledTimes(1);
    });

    it("should not cache a token when no valid expiry is returned", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValue({ data: { token: "jt-secret-1" } });
      mockedAxios.get.mockResolvedValue({ data: usageData() });

      await QoderGetBalance(fakeSpan);
      await QoderGetBalance(fakeSpan);

      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
    });

    it("should return a typed error result when the token exchange returns HTTP 401", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockRejectedValueOnce(httpError(401));

      const result = await QoderGetBalance(fakeSpan);

      expect(result.balances).toEqual([]);
      expect(result.error).toBe("Qoder token exchange failed: HTTP 401");
      expect(mockedAxios.get).not.toHaveBeenCalled();
      expect(mockLogger().warn).toHaveBeenCalledWith(
        "Qoder token exchange failed: HTTP 401",
        expect.anything(),
      );
    });

    it("should return a typed error result when the token exchange has no token", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValueOnce({ data: { token: "" } });

      const result = await QoderGetBalance(fakeSpan);

      expect(result.balances).toEqual([]);
      expect(result.error).toBe(
        "Qoder token exchange failed: invalid response payload",
      );
    });

    it("should re-throw network errors from the token exchange", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));

      await expect(QoderGetBalance(fakeSpan)).rejects.toThrow(
        "connect ECONNREFUSED",
      );
    });

    it("should re-exchange once and retry the usage request on HTTP 401", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post
        .mockResolvedValueOnce(mockExchange({ token: "jt-secret-1" }))
        .mockResolvedValueOnce(mockExchange({ token: "jt-secret-2" }));
      mockedAxios.get
        .mockRejectedValueOnce(httpError(401))
        .mockResolvedValueOnce({ data: usageData() });

      const result = await QoderGetBalance(fakeSpan);

      expect(result.error).toBeUndefined();
      expect(result.balances).toContainEqual({
        provider: "qoder",
        bucket: "plan",
        remaining: 0,
      });
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
      expect(mockedAxios.get).toHaveBeenCalledTimes(2);
      expect(mockedAxios.get).toHaveBeenLastCalledWith(
        `${QODER_DEFAULT_API_BASE}/api/v2/quota/usage`,
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer jt-secret-2",
          }),
        }),
      );
    });

    it("should return a typed error result when the usage request stays unauthorized after refresh", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValue(mockExchange());
      mockedAxios.get.mockRejectedValue(httpError(401));

      const result = await QoderGetBalance(fakeSpan);

      expect(result.balances).toEqual([]);
      expect(result.error).toBe(
        "Qoder usage API unauthorized after token refresh",
      );
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
      expect(mockedAxios.get).toHaveBeenCalledTimes(2);
    });

    it("should retry the usage request on a retryable 5xx response", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      mockedAxios.get
        .mockRejectedValueOnce(httpError(503, { "retry-after": "0" }))
        .mockResolvedValueOnce({ data: usageData() });

      const result = await QoderGetBalance(fakeSpan);

      expect(result.error).toBeUndefined();
      expect(mockedAxios.get).toHaveBeenCalledTimes(2);
    });

    it("should retry the token exchange on a retryable 5xx response", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post
        .mockRejectedValueOnce(httpError(503, { "retry-after": "0" }))
        .mockResolvedValueOnce(mockExchange());
      mockedAxios.get.mockResolvedValueOnce({ data: usageData() });

      const result = await QoderGetBalance(fakeSpan);

      expect(result.error).toBeUndefined();
      expect(result.balances).toContainEqual({
        provider: "qoder",
        bucket: "plan",
        remaining: 0,
      });
      expect(mockedAxios.post).toHaveBeenCalledTimes(2);
      expect(mockedAxios.get).toHaveBeenCalledTimes(1);
    });

    it("should omit a missing dedicated package list and warn", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      const data = usageData();
      delete (data as Record<string, unknown>).dedicatedResourcePackages;
      mockedAxios.get.mockResolvedValueOnce({ data });

      const result = await QoderGetBalance(fakeSpan);

      expect(result.balances).toEqual([
        { provider: "qoder", bucket: "plan", remaining: 0 },
        { provider: "qoder", bucket: "addon", remaining: 143 },
      ]);
      expect(result.error).toBeUndefined();
      expect(mockLogger().warn).toHaveBeenCalledWith(
        expect.stringContaining("dedicated"),
        expect.anything(),
      );
    });

    it("should report a zero dedicated bucket for an empty package list", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      mockedAxios.get.mockResolvedValueOnce({
        data: usageData({ dedicatedResourcePackages: [] }),
      });

      const result = await QoderGetBalance(fakeSpan);

      expect(result.balances).toContainEqual({
        provider: "qoder",
        bucket: "dedicated",
        remaining: 0,
      });
    });

    it("should skip invalid dedicated package entries and keep valid ones", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      mockedAxios.get.mockResolvedValueOnce({
        data: usageData({
          dedicatedResourcePackages: [
            { remaining: "not-a-number" },
            { remaining: 250 },
            { remaining: null },
          ],
        }),
      });

      const result = await QoderGetBalance(fakeSpan);

      expect(result.balances).toContainEqual({
        provider: "qoder",
        bucket: "dedicated",
        remaining: 250,
      });
      expect(
        mockLogger().warn.mock.calls.filter((call) =>
          String(call[0]).includes("skipping it"),
        ),
      ).toHaveLength(2);
    });

    it("should omit the dedicated bucket when every package entry is invalid", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      mockedAxios.get.mockResolvedValueOnce({
        data: usageData({
          dedicatedResourcePackages: [{ remaining: "bad" }],
        }),
      });

      const result = await QoderGetBalance(fakeSpan);

      expect(
        result.balances.some((b) => b.bucket === "dedicated"),
      ).toBe(false);
    });

    it("should omit missing or non-finite quotas instead of reporting zero", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      mockedAxios.get.mockResolvedValueOnce({
        data: {
          userQuota: { remaining: null },
          addOnQuota: {},
          dedicatedResourcePackages: [],
        },
      });

      const result = await QoderGetBalance(fakeSpan);

      expect(result.balances).toEqual([
        { provider: "qoder", bucket: "dedicated", remaining: 0 },
      ]);
      expect(result.error).toBeUndefined();
      expect(result.usage).toBeUndefined();
      expect(mockLogger().warn).toHaveBeenCalledWith(
        expect.stringContaining("plan quota is missing"),
        expect.anything(),
      );
      expect(mockLogger().warn).toHaveBeenCalledWith(
        expect.stringContaining("add-on quota is missing"),
        expect.anything(),
      );
    });

    it("should ignore a non-boolean isQuotaExceeded and normalize percentages above 1", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-secret";
      mockedAxios.post.mockResolvedValueOnce(mockExchange());
      mockedAxios.get.mockResolvedValueOnce({
        data: usageData({
          totalUsagePercentage: 105,
          isQuotaExceeded: "true",
        }),
      });

      const result = await QoderGetBalance(fakeSpan);

      expect(result.usage).toEqual({ totalUsagePercent: 105 });
    });

    it("should never log the PAT or job token", async () => {
      process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-very-secret";
      mockedAxios.post.mockResolvedValueOnce(
        mockExchange({ token: "jt-very-secret" }),
      );
      mockedAxios.get.mockRejectedValueOnce(httpError(401));
      mockedAxios.post.mockRejectedValueOnce(httpError(401));

      const result = await QoderGetBalance(fakeSpan);

      expect(result.error).toBe("Qoder token exchange failed: HTTP 401");
      const logged = JSON.stringify([
        ...mockLogger().info.mock.calls,
        ...mockLogger().warn.mock.calls,
        ...mockLogger().error.mock.calls,
      ]);
      expect(logged).not.toContain("pt-very-secret");
      expect(logged).not.toContain("jt-very-secret");
    });
  });
});
