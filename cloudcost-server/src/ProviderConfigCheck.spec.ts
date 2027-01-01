import { Config } from "./Config";
import { OTelLogger } from "./OTelContext";
import {
  GetProviderConfigIssues,
  ValidateProviderConfigs,
} from "./ProviderConfigCheck";

jest.mock("./OTelContext", () => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  return {
    OTelLogger: () => ({ createModuleLogger: () => logger }),
  };
});

describe("ProviderConfigCheck", () => {
  const mockLogger = OTelLogger().createModuleLogger("test") as unknown as {
    info: jest.Mock;
    warn: jest.Mock;
    error: jest.Mock;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    for (const key of [
      "AZURE_TENANT_ID",
      "AZURE_CLIENT_ID",
      "AZURE_CLIENT_SECRET",
      "AZURE_SUBSCRIPTION_ID",
      "AZURE_COST_SCOPE",
      "ALIBABACLOUD_ACCESS_KEY_ID",
      "ALIBABACLOUD_SECRET_KEY",
      "GOOGLECLOUD_BILLING_PROJECT_ID",
      "GOOGLECLOUD_BILLING_DATASET",
      "GOOGLECLOUD_BILLING_TABLE",
      "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_ACCOUNT_ID",
      "GITHUB_TOKEN",
      "GITHUB_ACCOUNT",
      "GITHUB_ACCOUNT_TYPE",
      "DEEPSEEK_API_KEY",
      "MOONSHOTAI_API_KEY",
      "ZAI_API_KEY",
      "JEV_API_KEY",
      "QODER_PERSONAL_ACCESS_TOKEN",
      "QODER_API_BASE",
      "QODER_MACHINE_ID",
    ]) {
      delete process.env[key];
    }
  });

  it("warns about every enabled provider with missing configuration", () => {
    const config = new Config();
    config.COST_ENABLED_GITHUB = true;
    config.COST_ENABLED_CLOUDFLARE = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Provider GitHub is enabled but missing configuration: GITHUB_TOKEN, GITHUB_ACCOUNT",
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Provider Cloudflare is enabled but missing configuration: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID",
    );
  });

  it("does not warn about a fully configured enabled provider", () => {
    process.env.GITHUB_TOKEN = "test-token";
    const config = new Config();
    config.COST_ENABLED_GITHUB = true;
    config.GITHUB_ACCOUNT = "example-org";

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).not.toHaveBeenCalled();
    expect(mockLogger.info).toHaveBeenCalledWith(
      "All enabled providers have their required configuration",
    );
  });

  it("ignores disabled providers", () => {
    ValidateProviderConfigs(new Config());

    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it("accepts AZURE_COST_SCOPE as an alternative to the subscription id", () => {
    process.env.AZURE_TENANT_ID = "tenant";
    process.env.AZURE_CLIENT_ID = "client";
    process.env.AZURE_CLIENT_SECRET = "secret";
    process.env.AZURE_COST_SCOPE = "providers/Microsoft.Billing/billingAccounts/1";
    const config = new Config();
    config.COST_ENABLED_AZURE = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it("reports the subscription id alternative when neither Azure scope value is set", () => {
    process.env.AZURE_TENANT_ID = "tenant";
    process.env.AZURE_CLIENT_ID = "client";
    process.env.AZURE_CLIENT_SECRET = "secret";
    const config = new Config();
    config.COST_ENABLED_AZURE = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Provider Azure is enabled but missing configuration: AZURE_SUBSCRIPTION_ID or AZURE_COST_SCOPE",
    );
  });

  it("warns when Jev is enabled without an API key", () => {
    const config = new Config();
    config.COST_ENABLED_JEV = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Provider Jev is enabled but missing configuration: JEV_API_KEY",
    );
  });

  it("does not warn about Jev when its API key is set", () => {
    process.env.JEV_API_KEY = "sk-or-v1-test";
    const config = new Config();
    config.COST_ENABLED_JEV = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it("warns about an invalid GitHub account type without hiding a missing token", () => {
    process.env.GITHUB_ACCOUNT_TYPE = "enterprise";
    const config = new Config();
    config.COST_ENABLED_GITHUB = true;
    config.GITHUB_ACCOUNT = "example-org";

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Provider GitHub is enabled but missing configuration: GITHUB_TOKEN",
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Provider GitHub is enabled but has invalid configuration: GITHUB_ACCOUNT_TYPE must be one of organization, user (got 'enterprise')",
    );
  });

  it("warns about a Jev key that is not an OpenRouter key", () => {
    process.env.JEV_API_KEY = "apikey_123";
    const config = new Config();
    config.COST_ENABLED_JEV = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Provider Jev is enabled but has invalid configuration: JEV_API_KEY must be an OpenRouter key (sk-or-v1-...) to read a remaining credit",
    );
  });

  it("warns about an invalid Google Cloud billing identifier", () => {
    process.env.GOOGLECLOUD_BILLING_PROJECT_ID = "billing-project";
    process.env.GOOGLECLOUD_BILLING_DATASET = "billing_dataset";
    process.env.GOOGLECLOUD_BILLING_TABLE = "usage`; DROP TABLE x; --";
    const config = new Config();
    config.COST_ENABLED_GOOGLECLOUD = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Provider GoogleCloud is enabled but has invalid configuration: GOOGLECLOUD_BILLING_TABLE may only contain letters, digits, underscores and dashes (got 'usage`; DROP TABLE x; --')",
    );
  });

  it("does not warn about valid Google Cloud billing identifiers", () => {
    process.env.GOOGLECLOUD_BILLING_PROJECT_ID = "billing-project";
    process.env.GOOGLECLOUD_BILLING_DATASET = "billing_dataset";
    process.env.GOOGLECLOUD_BILLING_TABLE = "usage-table";
    const config = new Config();
    config.COST_ENABLED_GOOGLECLOUD = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it("warns when Qoder is enabled without a personal access token", () => {
    const config = new Config();
    config.COST_ENABLED_QODER = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Provider Qoder is enabled but missing configuration: QODER_PERSONAL_ACCESS_TOKEN",
    );
  });

  it("does not warn about Qoder when its token is set", () => {
    process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-test";
    const config = new Config();
    config.COST_ENABLED_QODER = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  it("warns about an invalid Qoder API base URL", () => {
    process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-test";
    process.env.QODER_API_BASE = "ftp://qoder.example";
    const config = new Config();
    config.COST_ENABLED_QODER = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Provider Qoder is enabled but has invalid configuration: QODER_API_BASE must be a valid https URL (got 'ftp://qoder.example')",
    );
  });

  it("rejects a non-HTTPS Qoder API base URL", () => {
    process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-test";
    process.env.QODER_API_BASE = "http://qoder.example.test";
    const config = new Config();
    config.COST_ENABLED_QODER = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).toHaveBeenCalledWith(
      "Provider Qoder is enabled but has invalid configuration: QODER_API_BASE must be a valid https URL (got 'http://qoder.example.test')",
    );
  });

  it("accepts a valid Qoder API base URL", () => {
    process.env.QODER_PERSONAL_ACCESS_TOKEN = "pt-test";
    process.env.QODER_API_BASE = "https://openapi.qoder.sh";
    const config = new Config();
    config.COST_ENABLED_QODER = true;

    ValidateProviderConfigs(config);

    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  describe("GetProviderConfigIssues", () => {
    it("returns every enabled provider with missing configuration", () => {
      const config = new Config();
      config.COST_ENABLED_GITHUB = true;
      config.COST_ENABLED_CLOUDFLARE = true;
      config.COST_ENABLED_JEV = true;
      process.env.JEV_API_KEY = "sk-or-v1-test";

      expect(GetProviderConfigIssues(config)).toEqual([
        {
          label: "Cloudflare",
          missing: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
          invalid: [],
        },
        {
          label: "GitHub",
          missing: ["GITHUB_TOKEN", "GITHUB_ACCOUNT"],
          invalid: [],
        },
      ]);
    });

    it("returns invalid entries for a bad GitHub account type and Jev key", () => {
      process.env.GITHUB_TOKEN = "test-token";
      process.env.GITHUB_ACCOUNT_TYPE = "team";
      process.env.JEV_API_KEY = "apikey_123";
      const config = new Config();
      config.COST_ENABLED_GITHUB = true;
      config.GITHUB_ACCOUNT = "example-org";
      config.COST_ENABLED_JEV = true;

      expect(GetProviderConfigIssues(config)).toEqual([
        {
          label: "GitHub",
          missing: [],
          invalid: [
            "GITHUB_ACCOUNT_TYPE must be one of organization, user (got 'team')",
          ],
        },
        {
          label: "Jev",
          missing: [],
          invalid: [
            "JEV_API_KEY must be an OpenRouter key (sk-or-v1-...) to read a remaining credit",
          ],
        },
      ]);
    });

    it("returns invalid entries for a malformed Google Cloud billing identifier", () => {
      process.env.GOOGLECLOUD_BILLING_PROJECT_ID = "billing-project";
      process.env.GOOGLECLOUD_BILLING_DATASET = "billing_dataset";
      process.env.GOOGLECLOUD_BILLING_TABLE = "usage table";
      const config = new Config();
      config.COST_ENABLED_GOOGLECLOUD = true;

      expect(GetProviderConfigIssues(config)).toEqual([
        {
          label: "GoogleCloud",
          missing: [],
          invalid: [
            "GOOGLECLOUD_BILLING_TABLE may only contain letters, digits, underscores and dashes (got 'usage table')",
          ],
        },
      ]);
    });

    it("returns an empty list when no enabled provider is misconfigured", () => {
      process.env.GITHUB_TOKEN = "test-token";
      process.env.JEV_API_KEY = "sk-or-v1-test";
      const config = new Config();
      config.COST_ENABLED_GITHUB = true;
      config.GITHUB_ACCOUNT = "example-org";
      config.COST_ENABLED_JEV = true;

      expect(GetProviderConfigIssues(config)).toEqual([]);
    });
  });
});
