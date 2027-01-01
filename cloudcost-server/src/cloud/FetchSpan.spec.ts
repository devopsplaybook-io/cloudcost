import { Span } from "@opentelemetry/sdk-trace";
import { WithFetchSpan } from "./FetchSpan";

jest.mock("../OTelContext", () => {
  const span = { end: jest.fn(), setStatus: jest.fn() };
  const startSpan = jest.fn(() => span);
  return {
    mockSpan: span,
    mockStartSpan: startSpan,
    OTelTracer: () => ({ startSpan }),
  };
});

function mockSpan(): { end: jest.Mock; setStatus: jest.Mock } {
  return (
    jest.requireMock("../OTelContext") as unknown as {
      mockSpan: { end: jest.Mock; setStatus: jest.Mock };
    }
  ).mockSpan;
}

function mockStartSpan(): jest.Mock {
  return (
    jest.requireMock("../OTelContext") as unknown as {
      mockStartSpan: jest.Mock;
    }
  ).mockStartSpan;
}

describe("WithFetchSpan", () => {
  const parentSpan = {} as unknown as Span;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("should start the span with the exact name and parent, return the result and end once without error status", async () => {
    const result = await WithFetchSpan("FetchName", parentSpan, async (span) => {
      expect(span).toBe(mockSpan());
      return { value: 42 };
    });

    expect(result).toEqual({ value: 42 });
    expect(mockStartSpan()).toHaveBeenCalledWith("FetchName", parentSpan);
    expect(mockSpan().setStatus).not.toHaveBeenCalled();
    expect(mockSpan().end).toHaveBeenCalledTimes(1);
  });

  it("should set the thrown error status, end once and rethrow", async () => {
    await expect(
      WithFetchSpan("FetchName", parentSpan, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(mockSpan().setStatus).toHaveBeenCalledWith({
      code: 2,
      message: "boom",
    });
    expect(mockSpan().end).toHaveBeenCalledTimes(1);
    expect(mockSpan().setStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mockSpan().end.mock.invocationCallOrder[0],
    );
  });

  it("should set error status from errorOf, end once and return the result", async () => {
    const result = await WithFetchSpan(
      "FetchName",
      parentSpan,
      async () => ({ balances: [], error: "provider failed" }),
      { errorOf: (r) => r.error },
    );

    expect(result).toEqual({ balances: [], error: "provider failed" });
    expect(mockSpan().setStatus).toHaveBeenCalledWith({
      code: 2,
      message: "provider failed",
    });
    expect(mockSpan().end).toHaveBeenCalledTimes(1);
    expect(mockSpan().setStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mockSpan().end.mock.invocationCallOrder[0],
    );
  });

  it("should not set error status when errorOf returns undefined", async () => {
    const result = await WithFetchSpan(
      "FetchName",
      parentSpan,
      async () => ({ balances: [{ value: 1 }] }),
      { errorOf: (r) => (r as { error?: string }).error },
    );

    expect(result).toEqual({ balances: [{ value: 1 }] });
    expect(mockSpan().setStatus).not.toHaveBeenCalled();
    expect(mockSpan().end).toHaveBeenCalledTimes(1);
  });
});
