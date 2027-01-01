import { Span } from "@opentelemetry/sdk-trace";
import { BigQuery } from "@google-cloud/bigquery";
import { GoogleCloudGetMonthCurrent } from "./GoogleCloudCost";

jest.mock("@google-cloud/bigquery", () => ({ BigQuery: jest.fn() }));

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
function mockSpan(): { end: jest.Mock; setStatus: jest.Mock } {
  return (
    jest.requireMock("../OTelContext") as unknown as {
      mockSpan: { end: jest.Mock; setStatus: jest.Mock };
    }
  ).mockSpan;
}


describe("GoogleCloudCost", () => {
  const queryMock = jest.fn();
  const fakeSpan = {} as unknown as Span;

  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .mocked(BigQuery)
      .mockImplementation(() => ({ query: queryMock }) as unknown as BigQuery);
    process.env.GOOGLECLOUD_BILLING_PROJECT_ID = "billing-project";
    process.env.GOOGLECLOUD_BILLING_DATASET = "billing_dataset";
    process.env.GOOGLECLOUD_BILLING_TABLE = "usage-table";
  });

  it("should throw when the billing configuration is missing and mark the span as errored", async () => {
    delete process.env.GOOGLECLOUD_BILLING_TABLE;

    await expect(GoogleCloudGetMonthCurrent(fakeSpan)).rejects.toThrow(
      "Missing Google Cloud billing configuration: GOOGLECLOUD_BILLING_TABLE",
    );
    expect(queryMock).not.toHaveBeenCalled();
    expect(mockSpan().setStatus).toHaveBeenCalledWith({
      code: 2,
      message:
        "Missing Google Cloud billing configuration: GOOGLECLOUD_BILLING_TABLE",
    });
    expect(mockSpan().end).toHaveBeenCalledTimes(1);
    expect(mockSpan().setStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mockSpan().end.mock.invocationCallOrder[0],
    );
  });

  it("should name every missing billing variable", async () => {
    delete process.env.GOOGLECLOUD_BILLING_PROJECT_ID;
    delete process.env.GOOGLECLOUD_BILLING_DATASET;
    delete process.env.GOOGLECLOUD_BILLING_TABLE;

    await expect(GoogleCloudGetMonthCurrent(fakeSpan)).rejects.toThrow(
      "Missing Google Cloud billing configuration: GOOGLECLOUD_BILLING_PROJECT_ID, GOOGLECLOUD_BILLING_DATASET, GOOGLECLOUD_BILLING_TABLE",
    );
    expect(queryMock).not.toHaveBeenCalled();
    expect(mockSpan().setStatus).toHaveBeenCalledWith({
      code: 2,
      message:
        "Missing Google Cloud billing configuration: GOOGLECLOUD_BILLING_PROJECT_ID, GOOGLECLOUD_BILLING_DATASET, GOOGLECLOUD_BILLING_TABLE",
    });
    expect(mockSpan().end).toHaveBeenCalledTimes(1);
    expect(mockSpan().setStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mockSpan().end.mock.invocationCallOrder[0],
    );
  });

  it("should reject an invalid table identifier before querying", async () => {
    process.env.GOOGLECLOUD_BILLING_TABLE = "usage`; DROP TABLE x; --";

    await expect(GoogleCloudGetMonthCurrent(fakeSpan)).rejects.toThrow(
      "Invalid Google Cloud billing configuration",
    );
    expect(queryMock).not.toHaveBeenCalled();
    expect(mockSpan().setStatus).toHaveBeenCalledWith({
      code: 2,
      message:
        "Invalid Google Cloud billing configuration: GOOGLECLOUD_BILLING_PROJECT_ID, GOOGLECLOUD_BILLING_DATASET and GOOGLECLOUD_BILLING_TABLE may only contain letters, digits, underscores and dashes",
    });
    expect(mockSpan().end).toHaveBeenCalledTimes(1);
    expect(mockSpan().setStatus.mock.invocationCallOrder[0]).toBeLessThan(
      mockSpan().end.mock.invocationCallOrder[0],
    );
  });

  it("should aggregate the billing rows with bounded query options", async () => {
    queryMock.mockResolvedValueOnce([
      [
        { service_name: "Compute Engine", total_cost: "10.5" },
        { service_name: "Cloud Storage", total_cost: "2.25" },
        { service_name: "Compute Engine", total_cost: "1" },
      ],
    ]);

    await expect(GoogleCloudGetMonthCurrent(fakeSpan)).resolves.toEqual({
      total: 13.75,
      services: { "Compute Engine": 11.5, "Cloud Storage": 2.25 },
    });
    expect(queryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        params: expect.objectContaining({
          invoiceMonth: expect.stringMatching(/^\d{6}$/),
        }),
        maximumBytesBilled: "1000000000",
        jobTimeoutMs: 300000,
      }),
    );
  });

  it("should tolerate rows without cost", async () => {
    queryMock.mockResolvedValueOnce([[]]);

    await expect(GoogleCloudGetMonthCurrent(fakeSpan)).resolves.toEqual({
      total: 0,
      services: {},
    });
  });

  it("should omit services whose rounded cost is zero while keeping the total", async () => {
    queryMock.mockResolvedValueOnce([
      [
        { service_name: "Compute Engine", total_cost: "5" },
        { service_name: "Compute Engine", total_cost: "-5" },
        { service_name: "Tiny", total_cost: "0.001" },
        { service_name: "Cloud Storage", total_cost: "2.25" },
      ],
    ]);

    await expect(GoogleCloudGetMonthCurrent(fakeSpan)).resolves.toEqual({
      total: 2.25,
      services: { "Cloud Storage": 2.25 },
    });
  });

  it("should reject a null total_cost", async () => {
    queryMock.mockResolvedValueOnce([
      [{ service_name: "Compute Engine", total_cost: null }],
    ]);

    await expect(GoogleCloudGetMonthCurrent(fakeSpan)).rejects.toThrow(
      "Invalid Google Cloud total_cost: expected a finite number",
    );
  });

  it("should reject a non-numeric total_cost", async () => {
    queryMock.mockResolvedValueOnce([
      [{ service_name: "Compute Engine", total_cost: "not-a-number" }],
    ]);

    await expect(GoogleCloudGetMonthCurrent(fakeSpan)).rejects.toThrow(
      "Invalid Google Cloud total_cost: expected a finite number",
    );
  });

  it("should re-throw query errors", async () => {
    queryMock.mockRejectedValueOnce(new Error("Access Denied"));

    await expect(GoogleCloudGetMonthCurrent(fakeSpan)).rejects.toThrow(
      "Access Denied",
    );
  });

  it("should query the current UTC invoice month even when the host timezone is ahead of UTC", async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = "Asia/Shanghai";
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-10-31T16:30:00Z"));
    try {
      queryMock.mockResolvedValueOnce([[]]);

      await GoogleCloudGetMonthCurrent(fakeSpan);

      expect(queryMock).toHaveBeenCalledWith(
        expect.objectContaining({
          params: { invoiceMonth: "202610" },
        }),
      );
    } finally {
      jest.useRealTimers();
      if (previousTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = previousTz;
      }
    }
  });
});
