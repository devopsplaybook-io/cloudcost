import { Span } from "@opentelemetry/sdk-trace";
import axios from "axios";
import { COST_HTTP_TIMEOUT_MS } from "./CostBreakdownInterface";
import { DeepSeekGetBalance } from "./DeepSeekCost";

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

describe("DeepSeekCost", () => {
  const mockedAxios = jest.mocked(axios);
  const fakeSpan = {} as unknown as Span;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.DEEPSEEK_API_KEY;
  });

  it("should throw when DEEPSEEK_API_KEY is missing and mark the span as errored", async () => {
    await expect(DeepSeekGetBalance(fakeSpan)).rejects.toThrow(
      "Missing DEEPSEEK_API_KEY",
    );
    expect(mockedAxios.get).not.toHaveBeenCalled();
    expect(mockSpan().setStatus).toHaveBeenCalledWith({
      code: 2,
      message: "Missing DEEPSEEK_API_KEY",
    });
    expect(mockSpan().end).toHaveBeenCalledTimes(1);
    expect(mockSpan().setStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mockSpan().end.mock.invocationCallOrder[0],
    );
  });

  it("should return the balances with a request timeout", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-test";
    mockedAxios.get.mockResolvedValueOnce({
      data: {
        balance_infos: [
          { currency: "CNY", total_balance: "1.5" },
          { currency: "USD", total_balance: "2.345" },
        ],
      },
    });

    await expect(DeepSeekGetBalance(fakeSpan)).resolves.toEqual([
      { currency: "CNY", total_balance: 1.5 },
      { currency: "USD", total_balance: 2.35 },
    ]);
    expect(mockedAxios.get).toHaveBeenCalledWith(
      "https://api.deepseek.com/user/balance",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer sk-test",
        }),
        timeout: COST_HTTP_TIMEOUT_MS,
      }),
    );
  });

  it("should reject a payload whose balance_infos is not an array", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-test";
    mockedAxios.get.mockResolvedValueOnce({ data: { balance_infos: null } });

    await expect(DeepSeekGetBalance(fakeSpan)).rejects.toThrow(
      "DeepSeek balance API returned an invalid payload: balance_infos must be an array",
    );
  });

  it("should reject a payload missing balance_infos", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-test";
    mockedAxios.get.mockResolvedValueOnce({ data: {} });

    await expect(DeepSeekGetBalance(fakeSpan)).rejects.toThrow(
      "DeepSeek balance API returned an invalid payload: balance_infos must be an array",
    );
  });

  it("should skip a non-finite balance and warn", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-test";
    mockedAxios.get.mockResolvedValueOnce({
      data: {
        balance_infos: [
          { currency: "CNY", total_balance: "not-a-number" },
          { currency: "USD", total_balance: "2.345" },
        ],
      },
    });

    await expect(DeepSeekGetBalance(fakeSpan)).resolves.toEqual([
      { currency: "USD", total_balance: 2.35 },
    ]);
    expect(mockLogger().warn).toHaveBeenCalledWith(
      expect.stringContaining("DeepSeek balance in CNY"),
      expect.anything(),
    );
  });

  it("should skip a null balance and warn", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-test";
    mockedAxios.get.mockResolvedValueOnce({
      data: { balance_infos: [{ currency: "USD", total_balance: null }] },
    });

    await expect(DeepSeekGetBalance(fakeSpan)).resolves.toEqual([]);
    expect(mockLogger().warn).toHaveBeenCalledWith(
      expect.stringContaining("DeepSeek balance in USD"),
      expect.anything(),
    );
  });

  it("should re-throw API errors", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-test";
    mockedAxios.get.mockRejectedValueOnce(new Error("429 Too Many Requests"));

    await expect(DeepSeekGetBalance(fakeSpan)).rejects.toThrow(
      "429 Too Many Requests",
    );
  });
});
