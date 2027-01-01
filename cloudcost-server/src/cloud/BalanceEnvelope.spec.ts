import { BalanceErrorResult, ValidateEnvelope } from "./BalanceEnvelope";

describe("ValidateEnvelope", () => {
  it("should return ok when the envelope is valid", () => {
    const describeError = jest.fn(() => "invalid");

    const result = ValidateEnvelope(
      { success: true, code: 200 },
      (data) => data.success === true && data.code === 200,
      describeError,
    );

    expect(result).toEqual({ ok: true });
    expect(describeError).not.toHaveBeenCalled();
  });

  it("should return the message from describeError when the envelope is invalid", () => {
    const data = { success: false, msg: "bad key" };
    const describeError = jest.fn(
      (d: { success: boolean; msg: string }) => `invalid: ${d.msg}`,
    );

    const result = ValidateEnvelope(
      data,
      (d) => d.success === true,
      describeError,
    );

    expect(result).toEqual({ ok: false, error: "invalid: bad key" });
    expect(describeError).toHaveBeenCalledWith(data);
  });
});

describe("BalanceErrorResult", () => {
  it("should return the exact typed non-fatal error shape", () => {
    expect(BalanceErrorResult<string>("provider error")).toEqual({
      balances: [],
      error: "provider error",
    });
  });
});
